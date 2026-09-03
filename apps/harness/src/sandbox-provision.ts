import { createHash } from 'node:crypto';
import { ZodError } from 'zod';
import { PlanePmAdapter } from '@harness/adapters';
import type { Actor } from '@harness/contracts';
import { appendEvent, id, type Audit, type Database, type DbRow } from '@harness/db';
import { requireRule } from '@harness/domain';
import { audit } from './core.js';
import { awaitCommandSettled } from './leader/command.js';
import { hireMember } from './members/lifecycle.js';
import { linkByPlaneProjectId } from './pm-links.js';
import { materializeConversationAttachmentsToProject, type ConversationAttachmentRecord } from './conversation-attachments.js';
import type { HarnessService } from './gateway.js';

/**
 * Shared `sandbox_v1` project provisioning.
 *
 * Both entry points funnel through {@link provisionSandboxProject} so a Superagent conversation and a
 * manually created Plane project get the identical bootstrap: an active team with a Leader plus at least
 * three blank-slate Workers, a `sandbox_v1` project gated by `request_approval`, a `rev-1` VFS holding
 * `PROJECT_BRIEF.md` + `team-assets/`, materialized conversation attachments, and a structured wake
 * message that puts the Leader to work immediately.
 */
export type TeamChoice = 'reuse' | 'create' | 'fork_member';

export interface TeamSelection {
  teamId: string;
  teamName: string;
  autoCreated: boolean;
  leaderMemberId: string;
}

const DEFAULT_TEAM_NAME = '默认协作交付团队';
const FRESH_TEAM_NAME = '协作交付团队';

async function leaderOfTeam(db: Database, tenant: string, teamId: string): Promise<string> {
  const row = (await db.query('SELECT leader_id FROM teams WHERE tenant_id=$1 AND id=$2', [tenant, teamId])).rows[0];
  return String(row?.leader_id ?? '');
}

/**
 * Selects an idle/least-loaded active team for a new project, or initializes a default team with
 * 1 Leader + 3 Blank-Slate Workers when none exists. `teamChoice: 'create'` always forks a brand-new
 * team so a user who asked for a fresh crew never lands on an existing one.
 */
export async function selectOrInitializeTeamForProject(
  service: HarnessService,
  a: Audit,
  preferredTeamId?: string | null,
  options: { teamChoice?: TeamChoice | null; proposedTeamName?: string | null } = {},
): Promise<TeamSelection> {
  if (options.teamChoice === 'create') {
    const teamName = options.proposedTeamName?.trim() || FRESH_TEAM_NAME;
    const created = await service.repo.createTeam(a, teamName);
    await ensureMinimumWorkers(service.db, a, created.teamId, 3);
    return { teamId: created.teamId, teamName, autoCreated: true, leaderMemberId: created.leaderId };
  }

  if (preferredTeamId) {
    const found = (await service.db.query("SELECT id, name, leader_id FROM teams WHERE tenant_id=$1 AND id=$2 AND lifecycle='active'", [a.tenant, preferredTeamId])).rows[0];
    requireRule(found, 'team_not_found');
    await ensureMinimumWorkers(service.db, a, String(found.id), 3);
    return {
      teamId: String(found.id),
      teamName: String(found.name),
      autoCreated: false,
      leaderMemberId: String(found.leader_id ?? ''),
    };
  }

  const candidates = (
    await service.db.query(
      `SELECT t.id, t.name, t.leader_id,
              (SELECT count(*)::int FROM project_projections p WHERE p.tenant_id=t.tenant_id AND p.team_id=t.id AND p.data->>'lifecycle'='active') AS active_projects,
              (SELECT count(*)::int FROM bindings b JOIN members m ON m.tenant_id=b.tenant_id AND m.id=b.member_id WHERE m.tenant_id=t.tenant_id AND m.team_id=t.id AND b.state<>'released') AS open_bindings
       FROM teams t
       WHERE t.tenant_id=$1 AND t.lifecycle='active'
       ORDER BY active_projects ASC, open_bindings ASC, t.created_at ASC
       LIMIT 1`,
      [a.tenant],
    )
  ).rows[0];

  if (candidates) {
    const tid = String(candidates.id);
    await ensureMinimumWorkers(service.db, a, tid, 3);
    return {
      teamId: tid,
      teamName: String(candidates.name),
      autoCreated: false,
      leaderMemberId: String(candidates.leader_id ?? ''),
    };
  }

  const created = await service.repo.createTeam(a, DEFAULT_TEAM_NAME);
  await ensureMinimumWorkers(service.db, a, created.teamId, 3);
  return { teamId: created.teamId, teamName: DEFAULT_TEAM_NAME, autoCreated: true, leaderMemberId: created.leaderId };
}

/** Keeps every project teamable: at least `minWorkers` active blank-slate workers are hired idempotently. */
export async function ensureMinimumWorkers(db: Database, a: Audit, teamId: string, minWorkers: number): Promise<void> {
  const existing = Number(
    (await db.query("SELECT count(*)::int AS n FROM members WHERE tenant_id=$1 AND team_id=$2 AND role='member' AND lifecycle='active'", [a.tenant, teamId])).rows[0]?.n ?? 0,
  );
  for (let idx = existing + 1; idx <= minWorkers; idx++) {
    await hireMember(db, a, {
      teamId,
      requestId: `seed-blank-worker:${teamId}:${idx}`,
      displayName: `Worker ${idx}`,
    });
  }
}

export async function loadTeamSharedAssetsForVfs(db: Database, tenant: string, teamId: string): Promise<{ name: string; bytes: Uint8Array }[]> {
  const row = (await db.query('SELECT shared_assets FROM team_playbooks WHERE tenant_id=$1 AND team_id=$2', [tenant, teamId])).rows[0];
  const raw = (row?.shared_assets && typeof row.shared_assets === 'object' ? row.shared_assets : {}) as Record<string, unknown>;
  return Object.entries(raw)
    .filter(([, v]) => typeof v === 'string')
    .map(([k, v]) => ({ name: k, bytes: Buffer.from(String(v), 'utf8') }));
}

function handoffPayloadRejected(error: unknown): boolean {
  return error instanceof ZodError && JSON.stringify(error.issues ?? []).includes('handoff_id');
}

/**
 * The handoff tag has to travel with the Leader wake message: `onLeaderAttemptSettled` resolves the
 * return flow from `mailbox.payload->>'handoff_id'`, so dropping it silently would cross-talk two
 * conversations on one team. The tag is also stamped onto the recorded mailbox entry, which is the row
 * the return flow reads, so the contract shape cannot lose it.
 */
async function stampHandoffIdOnMailbox(db: Database, tenant: string, projectId: string, commandId: string, handoffId: string): Promise<void> {
  await db.query(
    `UPDATE mailbox SET payload = payload || $4::jsonb
     WHERE tenant_id=$1 AND project_id=$2 AND source='command' AND source_message_id=$3`,
    [tenant, projectId, commandId, JSON.stringify({ handoff_id: handoffId })],
  );
}

/** Submits a Leader-visible user message, tagging it with the active handoff when there is one. */
export async function submitLeaderMessageCommand(
  service: HarnessService,
  actor: Actor,
  projectId: string,
  text: string,
  idempotencyKey: string,
  handoffId?: string | null,
): Promise<DbRow> {
  const payload: Record<string, unknown> = { text, ...(handoffId ? { handoff_id: handoffId } : {}) };
  let command: DbRow;
  try {
    command = await service.submit(actor, projectId, { kind: 'Message', payload }, idempotencyKey);
  } catch (error) {
    if (!handoffId || !handoffPayloadRejected(error)) throw error;
    // A schema that still rejects extra Message fields must not swallow the handoff tag entirely.
    command = await service.submit(actor, projectId, { kind: 'Message', payload: { text } }, idempotencyKey);
  }
  if (handoffId) await stampHandoffIdOnMailbox(service.db, actor.tenant, projectId, String(command.id), handoffId);
  return command;
}

export interface ProvisionSandboxProjectInput {
  project_id?: string;
  name: string;
  description?: string | undefined;
  constraints?: readonly string[] | undefined;
  preferred_team_id?: string | null | undefined;
  team_choice?: TeamChoice | null | undefined;
  proposed_team_name?: string | null | undefined;
  external_plane_project_id?: string | null | undefined;
  external_plane_identifier?: string | null | undefined;
  auto_start_planning?: boolean | undefined;
  handoff_id?: string | null | undefined;
  attachments?: readonly ConversationAttachmentRecord[] | undefined;
  decision_id?: string | null | undefined;
}

export interface ProvisionSandboxProjectResult {
  project_id: string;
  plane_project_id: string | null;
  team_id: string;
  team_name: string;
  leader_member_id: string;
  auto_created_team: boolean;
  idempotent_replay: boolean;
  awaiting_context: boolean;
  materialized_attachments: { attachment_id: string; name: string; vfs_path: string; asset_id: string }[];
}

function derivedProjectId(input: ProvisionSandboxProjectInput, tenant: string, idempotencyKey: string): string {
  if (input.project_id) return input.project_id;
  const planeProjectId = input.external_plane_project_id;
  if (planeProjectId) return `plane-${planeProjectId}`;
  return `sandbox-${createHash('sha256').update(`${tenant}:${idempotencyKey}`).digest('hex').slice(0, 24)}`;
}

/** `PROJECT_BRIEF.md` is the VFS brief; user constraints become their own section of the description. */
function briefDescription(description: string | undefined, constraints: readonly string[] | undefined): string | undefined {
  const cleanDescription = description?.trim() ?? '';
  const bullets = (constraints ?? []).map(constraint => String(constraint).trim()).filter(Boolean);
  if (bullets.length === 0) return description;
  return [cleanDescription, ['## 关键约束', '', ...bullets.map(constraint => `- ${constraint}`)].join('\n')]
    .filter(Boolean)
    .join('\n\n');
}

function wakeTextOf(input: {
  name: string;
  description?: string | undefined;
  constraints?: readonly string[] | undefined;
  attachments: readonly { name: string }[];
}): string {
  const description = input.description?.trim() ?? '';
  const attachmentNames = input.attachments.map(file => file.name);
  return [
    '项目上下文与附件已就绪，请纵览 PROJECT_BRIEF.md、inputs/ 附件与团队成员画像并规划工作项。',
    `项目名称：${input.name.trim()}`,
    description ? `项目描述：${description}` : '',
    input.constraints?.length ? `关键约束：\n${input.constraints.map(constraint => `- ${constraint}`).join('\n')}` : '',
    attachmentNames.length ? `初始附件（${attachmentNames.length} 个）：${attachmentNames.join('、')}` : '初始附件：（无）',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Provisions one `sandbox_v1` project. `external_plane_project_id` binds a Plane project that already
 * exists (manual intake); without it the project is created first and its Plane mirror is flushed
 * immediately so `plane_project_id` is queryable right away.
 */
export async function provisionSandboxProject(
  service: HarnessService,
  actor: Actor,
  input: ProvisionSandboxProjectInput,
  idempotencyKey: string,
): Promise<ProvisionSandboxProjectResult> {
  const a = audit(actor);
  const externalPlaneProjectId = input.external_plane_project_id ?? null;

  // 1. A Plane project that is already linked replays cleanly instead of creating a second Harness project.
  if (externalPlaneProjectId) {
    const existingLink = await linkByPlaneProjectId(service.db, a.tenant, externalPlaneProjectId);
    if (existingLink) {
      const proj = (await service.db.query('SELECT team_id FROM project_projections WHERE tenant_id=$1 AND id=$2', [a.tenant, existingLink.project_id])).rows[0];
      const team = proj
        ? (await service.db.query('SELECT name, leader_id FROM teams WHERE tenant_id=$1 AND id=$2', [a.tenant, String(proj.team_id)])).rows[0]
        : null;
      return {
        project_id: existingLink.project_id,
        plane_project_id: existingLink.plane_project_id,
        team_id: String(proj?.team_id ?? ''),
        team_name: String(team?.name ?? ''),
        leader_member_id: String(team?.leader_id ?? ''),
        auto_created_team: false,
        idempotent_replay: true,
        awaiting_context: false,
        materialized_attachments: [],
      };
    }
  }

  // 2. Resolve (or create) the team, always backfilled to 3 blank-slate Workers.
  const team = await selectOrInitializeTeamForProject(service, a, input.preferred_team_id ?? null, {
    teamChoice: input.team_choice ?? null,
    proposedTeamName: input.proposed_team_name ?? null,
  });
  const projectId = derivedProjectId(input, a.tenant, idempotencyKey);
  const fullScopeActor: Actor = { ...actor, projects: ['*'], canApprove: true, canCreateProjects: true };
  const projectName = input.name.trim();

  // 3. Ensure the global policy row exists for a brand-new tenant before any project policy is written.
  const globalPol = (await service.db.query("SELECT version, fresh FROM policy_projections WHERE tenant_id=$1 AND scope='*'", [a.tenant])).rows[0];
  if (!globalPol || !globalPol.fresh) {
    await service.setPolicy(fullScopeActor, '*', null, Number(globalPol?.version ?? 1), `intake-global-policy:${a.tenant}`).catch(() => {});
  }

  // 4. Create the project in `sandbox_v1` mode; the PM mirror is optional and never blocks the wake.
  const runtimeFallback = service.defaultRuntime ?? { model: { provider: 'fixture', id: 'fixture-model' } };
  const commandKey = externalPlaneProjectId
    ? `plane-intake:${externalPlaneProjectId}:${idempotencyKey}`
    : `sandbox-provision:${projectId}:${idempotencyKey}`;
  const cmd = await service.submit(
    fullScopeActor,
    projectId,
    {
      kind: 'CreateProject',
      payload: {
        user_choice: 'new',
        team_id: team.teamId,
        name: projectName,
        ...(input.description !== undefined ? { description: input.description } : {}),
        workspace_mode: 'sandbox_v1',
        ...(externalPlaneProjectId ? { external_plane_project_id: externalPlaneProjectId } : {}),
        ...(input.external_plane_identifier ? { external_plane_identifier: input.external_plane_identifier } : {}),
        runtime: runtimeFallback,
      },
    },
    commandKey,
  );
  const status = await awaitCommandSettled(service, a.tenant, String(cmd.id), 'intake-dispatcher');
  requireRule(status === 'confirmed', 'plane_project_intake_failed');

  if (externalPlaneProjectId) {
    // Fixture PMs do not echo a native ref: stamp the pair so `plane_project_id` is queryable immediately.
    await service.db.query(
      'UPDATE project_projections SET plane_project_id=COALESCE(plane_project_id, $3) WHERE tenant_id=$1 AND id=$2',
      [a.tenant, projectId, externalPlaneProjectId],
    );
  }

  // 5. Plan Confirmation Gate: the Leader plans freely, then waits for an explicit user approval.
  const projPol = (await service.db.query('SELECT version, mode FROM policy_projections WHERE tenant_id=$1 AND scope=$2', [a.tenant, projectId])).rows[0];
  if (projPol?.mode !== 'request_approval') {
    await service.setPolicy(fullScopeActor, projectId, 'request_approval', Number(projPol?.version ?? 0), `intake-policy:${projectId}`);
  }

  // 6. Initialize the VFS baseline (`PROJECT_BRIEF.md`, `inputs/`, `deliverables/`, `team-assets/`).
  const teamAssets = await loadTeamSharedAssetsForVfs(service.db, a.tenant, team.teamId);
  const vfsDescription = briefDescription(input.description, input.constraints);
  await service.vfs.ensureProjectInitialized({
    tenantId: a.tenant,
    projectId,
    projectName,
    ...(vfsDescription !== undefined ? { description: vfsDescription } : {}),
    ...(teamAssets.length ? { teamAssets } : {}),
  });

  // 7. Import this request window's staged conversation attachments into `inputs/` as verified assets.
  const attached = input.attachments ?? [];
  const materialized = attached.length
    ? (
        await materializeConversationAttachmentsToProject(service, actor, projectId, attached, {
          decisionId: input.decision_id ?? null,
        })
      ).materialized
    : [];

  // 8. Bounded PM flush: surface the new Plane project at once, degrading to background sync on 429.
  let planeProjectId = externalPlaneProjectId;
  if (service.pm instanceof PlanePmAdapter && !externalPlaneProjectId) {
    await service.pm.flush(10, { targetProjectId: projectId, perProjectCap: 10 }).catch(() => {});
    const view = await service.pm.viewStatus(a.tenant, projectId).catch(() => null);
    if (view?.plane_project_id) {
      planeProjectId = view.plane_project_id;
      await service.db.query('UPDATE project_projections SET plane_project_id=$3 WHERE tenant_id=$1 AND id=$2', [a.tenant, projectId, view.plane_project_id]);
    }
  }

  const autoStart = input.auto_start_planning !== false;
  if (!autoStart) {
    // Hold Leader planning until the UI finishes uploading attachments and calls `/context-ready`.
    await service.db.query("UPDATE mailbox SET state='resolved' WHERE tenant_id=$1 AND project_id=$2", [a.tenant, projectId]);
  } else {
    // 9. Structured wake: the Leader receives the brief, description and imported attachment names only.
    const wakeText = wakeTextOf({
      name: projectName,
      description: input.description,
      constraints: input.constraints,
      attachments: materialized,
    });
    const msgCmd = await submitLeaderMessageCommand(
      service,
      fullScopeActor,
      projectId,
      wakeText,
      `sandbox-provision-wake:${projectId}:${idempotencyKey}`,
      input.handoff_id ?? null,
    );
    await awaitCommandSettled(service, a.tenant, String(msgCmd.id), 'sandbox-provision');
    await service.db.transaction(c =>
      appendEvent(c, a, projectId, 'project_context_ready', {
        command_id: String(msgCmd.id),
        team_id: team.teamId,
        team_name: team.teamName,
        attachments: materialized.map(file => file.name),
        ...(input.handoff_id ? { handoff_id: input.handoff_id } : {}),
        ...(input.decision_id ? { decision_id: input.decision_id } : {}),
      }),
    );
    await service.tickLeaderAttempts('superagent-handoff').catch(() => {});
  }

  if (externalPlaneProjectId) {
    await service.db.transaction(c =>
      appendEvent(c, a, projectId, 'plane.project_intaken', {
        plane_project_id: externalPlaneProjectId,
        team_id: team.teamId,
        team_name: team.teamName,
        auto_created_team: team.autoCreated,
        auto_start_planning: autoStart,
      }),
    );
  }

  return {
    project_id: projectId,
    plane_project_id: planeProjectId,
    team_id: team.teamId,
    team_name: team.teamName,
    leader_member_id: team.leaderMemberId,
    auto_created_team: team.autoCreated,
    idempotent_replay: false,
    awaiting_context: !autoStart,
    materialized_attachments: materialized,
  };
}

/** Convenience for callers that only need the Leader of an existing project's team. */
export async function leaderMemberOfProject(db: Database, tenant: string, projectId: string): Promise<string> {
  const row = (await db.query('SELECT team_id FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0];
  if (!row?.team_id) return '';
  return leaderOfTeam(db, tenant, String(row.team_id));
}