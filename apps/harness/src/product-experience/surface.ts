/**
 * Product-experience read models (UI/UX lineage overhaul).
 *
 * These surfaces turn Harness control-loop facts into human-facing projections for:
 *  - Team directory + non-blank specialist gallery
 *  - Worker employee homepage (profile / lineage / portfolio / ledger)
 *  - Work-item owner + critical activity timeline (assign / reassign / review / skill)
 *  - Project deliverables hub (grouped, previewable)
 *  - Live multi-view swimlanes (lifecycle / worker roster / DAG waves)
 *
 * All endpoints are read-only. Authorization stays in the public/BFF layer.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import type { ProjectProjection, WorkItemProjection } from '@harness/contracts';
import { DomainError, requireRule } from '@harness/domain';
import { PersonaStore, type Audit, type Database, type DbRow } from '@harness/db';
import { isReservedSystemWorkitem } from '../leader/activation.js';
import { planAwaitsConfirmation } from '../plan-gate.js';
import { DownloadTickets, type VerifiedObjectRef } from '../assets/surface.js';
import { classifyDeliverableTier, type DeliverableArtifactTier } from '../stream-hub.js';

const string = z.string().min(1).max(300);
const iso = (value: unknown): string => new Date(typeof value === 'number' ? value : String(value)).toISOString();

function replyError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ZodError) {
    return reply.code(400).send({ error: 'invalid_request', issues: error.issues.map(i => ({ path: i.path, message: i.message })) });
  }
  if (error instanceof DomainError) {
    const code = /not_found/.test(error.code) ? 404 : /forbidden/.test(error.code) ? 403 : 409;
    return reply.code(code).send({ error: error.code, message: error.message });
  }
  throw error;
}

type PersonaCaller = (request: FastifyRequest) => Audit;

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function depIds(item: WorkItemProjection): string[] {
  return (item.dependencies ?? []).map(d => (typeof d === 'string' ? d : String((d as { workitem_id?: string }).workitem_id ?? ''))).filter(Boolean);
}

function businessWorkitems(data: ProjectProjection | null | undefined): WorkItemProjection[] {
  return (data?.workitems ?? []).filter(w => !isReservedSystemWorkitem(w.id) && w.state !== 'cancelled' && w.state !== 'superseded');
}

function topoWaves(items: WorkItemProjection[]): { wave: number; workitem_ids: string[] }[] {
  const byId = new Map(items.map(w => [w.id, w]));
  const indeg = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const w of items) {
    const deps = depIds(w).filter(id => byId.has(id));
    indeg.set(w.id, deps.length);
    for (const d of deps) {
      const list = children.get(d) ?? [];
      list.push(w.id);
      children.set(d, list);
    }
  }
  const waves: { wave: number; workitem_ids: string[] }[] = [];
  let frontier = [...indeg.entries()].filter(([, n]) => n === 0).map(([id]) => id).sort();
  let wave = 1;
  const seen = new Set<string>();
  while (frontier.length) {
    waves.push({ wave, workitem_ids: frontier });
    for (const id of frontier) seen.add(id);
    const next: string[] = [];
    for (const id of frontier) {
      for (const child of children.get(id) ?? []) {
        const left = (indeg.get(child) ?? 1) - 1;
        indeg.set(child, left);
        if (left === 0 && !seen.has(child)) next.push(child);
      }
    }
    frontier = next.sort();
    wave += 1;
    if (wave > items.length + 2) break;
  }
  const leftovers = items.map(w => w.id).filter(id => !seen.has(id));
  if (leftovers.length) waves.push({ wave, workitem_ids: leftovers });
  return waves;
}

function laneForWorkitem(item: WorkItemProjection, activeAttempt: boolean, pendingConfirm: boolean): string {
  if (item.accepted || item.state === 'done') return 'accepted';
  if (item.state === 'paused') return 'recovering';
  if (item.state === 'awaiting_leader_review') return 'leader_review';
  if (item.state === 'blocked' || item.state === 'failed') return 'recovering';
  if (activeAttempt || item.state === 'in_progress') return 'executing';
  if (pendingConfirm) return 'awaiting_plan';
  if (item.state === 'ready') return 'ready';
  if (item.state === 'proposed') return 'waiting_deps';
  return 'waiting_deps';
}

export { classifyDeliverableTier, type DeliverableArtifactTier };

async function loadVerifiedAssets(db: Database, tenant: string, projectId: string): Promise<
  {
    asset_id: string;
    intent_id: string;
    name: string;
    bytes: number;
    sha256: string;
    verified: boolean;
    verified_at: string | null;
    workitem_id: string | null;
    version: number;
    content_type: string | null;
    created_at: string;
    transfer_id: string;
    artifact_tier: DeliverableArtifactTier;
  }[]
> {
  const rows = (
    await db.query(
      `SELECT DISTINCT ON (COALESCE(i.asset_id, i.id))
              COALESCE(i.asset_id, i.id) AS asset_id,
              i.id AS intent_id,
              i.declared_name AS name,
              COALESCE(t.byte_length, i.declared_bytes) AS bytes,
              COALESCE(t.digest, i.declared_sha256) AS sha256,
              t.state, t.verified_at, i.workitem_id, t.version,
              COALESCE(t.content_type, i.content_type) AS content_type,
              t.created_at, t.id AS transfer_id
       FROM asset_intents i
       JOIN asset_transfers t ON t.tenant_id=i.tenant_id AND t.intent_id=i.id
       WHERE i.tenant_id=$1 AND i.project_id=$2
         AND t.state IN ('verified', 'registration_pending', 'registered')
       ORDER BY COALESCE(i.asset_id, i.id), t.version DESC`,
      [tenant, projectId],
    )
  ).rows;
  return rows.map(r => {
    const name = String(r.name);
    const workitemId = (r.workitem_id as string | null) ?? null;
    const intentId = String(r.intent_id ?? '');
    return {
      asset_id: String(r.asset_id),
      intent_id: intentId,
      name,
      bytes: Number(r.bytes ?? 0),
      sha256: String(r.sha256 ?? ''),
      verified: true,
      verified_at: r.verified_at ? iso(r.verified_at) : null,
      workitem_id: workitemId,
      version: Number(r.version ?? 1),
      content_type: (r.content_type as string | null) ?? null,
      created_at: iso(r.created_at),
      transfer_id: String(r.transfer_id),
      artifact_tier: classifyDeliverableTier({ name, workitem_id: workitemId, intent_id: intentId }),
    };
  });
}

export function registerProductExperienceSurfaces(
  app: FastifyInstance,
  db: Database,
  resolve: PersonaCaller,
  options: {
    tickets?: DownloadTickets;
    readObject?: (ref: VerifiedObjectRef) => Promise<Uint8Array>;
  } = {},
): void {
  const personas = new PersonaStore(db);
  const tickets = options.tickets ?? new DownloadTickets();
  const readObject = options.readObject;

  app.get('/internal/teams/directory', async (request, reply) => {
    try {
      const principal = resolve(request);
      const teams = (
        await db.query(
          `SELECT t.id, t.name, t.leader_id, t.lifecycle, t.created_at,
                  (SELECT count(*)::int FROM members m WHERE m.tenant_id=t.tenant_id AND m.team_id=t.id AND m.lifecycle='active') AS member_count,
                  (SELECT count(*)::int FROM members m WHERE m.tenant_id=t.tenant_id AND m.team_id=t.id AND m.role='member' AND m.lifecycle='active') AS worker_count,
                  (SELECT count(*)::int FROM bindings b JOIN members m ON m.tenant_id=b.tenant_id AND m.id=b.member_id
                    WHERE m.tenant_id=t.tenant_id AND m.team_id=t.id AND b.state<>'released') AS occupied_count,
                  (SELECT count(*)::int FROM project_projections p WHERE p.tenant_id=t.tenant_id AND p.team_id=t.id AND p.data->>'lifecycle'='active') AS active_projects
           FROM teams t
           WHERE t.tenant_id=$1
           ORDER BY CASE WHEN t.lifecycle='active' THEN 0 ELSE 1 END ASC, t.created_at ASC`,
          [principal.tenant],
        )
      ).rows;

      const teamCards = [];
      const specialists: Record<string, unknown>[] = [];
      let activeTeamCount = 0;
      let archivedTeamCount = 0;
      let blankSlates = 0;
      let skillTotal = 0;
      let deliverableTotal = 0;

      const perTeamResults = await Promise.all(
        teams.map(async team => {
          const teamId = String(team.id);
          const [roster, playbook, recentDreams, projectsRes, assetsRes] = await Promise.all([
            personas.listTeamPersonas(principal.tenant, teamId),
            personas.getTeamPlaybook(principal.tenant, teamId),
            personas.listTeamDreamLedger(principal.tenant, teamId, 10),
            db.query(
              `SELECT id, plane_project_id, data->>'name' AS name, data->>'lifecycle' AS lifecycle,
                      data->>'delivery_report_page_id' AS delivery_page_id
               FROM project_projections
               WHERE tenant_id=$1 AND team_id=$2
               ORDER BY observed_at DESC
               LIMIT 8`,
              [principal.tenant, teamId],
            ),
            db.query(
              `SELECT DISTINCT ON (COALESCE(i.asset_id, i.id))
                      COALESCE(i.asset_id, i.id) AS asset_id, i.declared_name AS name, i.project_id, i.workitem_id,
                      COALESCE(t.byte_length, i.declared_bytes) AS bytes, COALESCE(t.digest, i.declared_sha256) AS sha256,
                      t.verified_at, t.created_at
               FROM asset_intents i
               JOIN asset_transfers t ON t.tenant_id=i.tenant_id AND t.intent_id=i.id
               JOIN project_projections p ON p.tenant_id=i.tenant_id AND p.id=i.project_id
               WHERE i.tenant_id=$1 AND p.team_id=$2 AND t.state IN ('verified','registration_pending','registered')
               ORDER BY COALESCE(i.asset_id, i.id), t.version DESC`,
              [principal.tenant, teamId],
            ),
          ]);
          return { team, teamId, roster, playbook, recentDreams, projectsRows: projectsRes.rows, assets: assetsRes.rows };
        }),
      );

      for (const { team, teamId, roster, playbook, recentDreams, projectsRows, assets } of perTeamResults) {
        const isTeamActive = String(team.lifecycle) === 'active';
        if (isTeamActive) activeTeamCount += 1;
        else archivedTeamCount += 1;
        const activeRoster = roster.filter(p => p.lifecycle === 'active');
        const blank = activeRoster.filter(p => p.role === 'member' && p.is_blank_slate).length;
        const specialized = activeRoster.filter(p => p.role === 'member' && !p.is_blank_slate);
        const retiredForkCount = roster.filter(p => p.role === 'member' && p.lifecycle === 'retired').length;
        if (isTeamActive) {
          blankSlates += blank;
          skillTotal += activeRoster.reduce((n, p) => n + p.skills.filter(s => s.status === 'active').length, 0);
        }

        const projects = projectsRows.map(r => ({
          project_id: String(r.id),
          plane_project_id: (r.plane_project_id as string | null) ?? null,
          name: String(r.name ?? r.id),
          lifecycle: String(r.lifecycle ?? 'active'),
          delivery_page_id: (r.delivery_page_id as string | null) ?? null,
        }));

        deliverableTotal += assets.length;

        const recentAssets = assets
          .slice()
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
          .slice(0, 6)
          .map(r => ({
            asset_id: String(r.asset_id),
            name: String(r.name),
            project_id: String(r.project_id),
            workitem_id: (r.workitem_id as string | null) ?? null,
            bytes: Number(r.bytes ?? 0),
            sha256: String(r.sha256 ?? ''),
            verified_at: r.verified_at ? iso(r.verified_at) : null,
          }));

        const leader = activeRoster.find(p => p.role === 'leader') ?? roster.find(p => p.role === 'leader') ?? null;
        const specialtyTags = [...new Set(activeRoster.flatMap(p => [...p.specialty_tags]))].slice(0, 12);

        teamCards.push({
          team_id: teamId,
          name: String(team.name),
          lifecycle: String(team.lifecycle),
          leader: leader
            ? {
                member_id: leader.member_id,
                display_name: leader.display_name,
                bio: leader.bio,
                specialty_tags: leader.specialty_tags,
              }
            : team.leader_id
              ? { member_id: String(team.leader_id), display_name: String(team.leader_id), bio: '', specialty_tags: [] }
              : null,
          member_count: Number(team.member_count ?? 0),
          worker_count: Number(team.worker_count ?? 0),
          blank_slate_count: blank,
          specialist_count: specialized.length,
          retired_fork_count: retiredForkCount,
          occupied_count: Number(team.occupied_count ?? 0),
          active_projects: Number(team.active_projects ?? 0),
          specialty_tags: specialtyTags,
          team_playbook: {
            playbook_md: playbook.playbook_md,
            playbook_chars: playbook.playbook_chars,
            playbook_limit: playbook.playbook_limit,
            shared_asset_paths: playbook.shared_asset_paths,
            projects_since_last_dream: playbook.projects_since_last_dream,
            last_dream_at: playbook.last_dream_at,
          },
          recent_dreams: recentDreams,
          projects,
          recent_deliverables: recentAssets,
          created_at: iso(team.created_at),
        });

        // Archived teams and their members are excluded from the active specialist talent pool!
        if (isTeamActive) {
          for (const p of specialized) {
            specialists.push({
              member_id: p.member_id,
              team_id: teamId,
              team_name: String(team.name),
              display_name: p.display_name,
              roster_tier: p.roster_tier,
              bio: p.bio,
              specialty_tags: p.specialty_tags,
              skill_count: p.skills.filter(s => s.status === 'active').length,
              top_skills: p.skills
                .filter(s => s.status === 'active')
                .slice(0, 4)
                .map(s => ({ slug: s.slug, name: s.name, description: s.description, use_count: s.use_count })),
              parent_member_id: null as string | null,
              occupied: false,
              occupancy: null as null | Record<string, unknown>,
              last_activity_at: p.updated_at,
            });
          }
        }
      }

      // Enrich specialists with occupancy + parent lineage
      if (specialists.length) {
        const ids = specialists.map(s => String(s.member_id));
        const memberRows = (
          await db.query(
            `SELECT m.id, m.parent_member_id, m.team_id,
                    b.id AS occupancy_binding_id, b.project_id AS occupancy_project_id, b.workitem_id AS occupancy_workitem_id,
                    b.state AS occupancy_state, b.generation AS occupancy_generation,
                    (SELECT max(a.created_at) FROM attempts a JOIN bindings bb ON bb.tenant_id=a.tenant_id AND bb.id=a.binding_id AND bb.generation=a.binding_generation
                      WHERE bb.tenant_id=m.tenant_id AND bb.member_id=m.id) AS last_attempt_at
             FROM members m
             LEFT JOIN LATERAL (
               SELECT id, project_id, workitem_id, state, generation FROM bindings
               WHERE tenant_id=m.tenant_id AND member_id=m.id AND state<>'released'
               ORDER BY created_at DESC LIMIT 1
             ) b ON TRUE
             WHERE m.tenant_id=$1 AND m.id = ANY($2::text[])`,
            [principal.tenant, ids],
          )
        ).rows;
        const byId = new Map(memberRows.map(r => [String(r.id), r]));
        for (const s of specialists) {
          const row = byId.get(String(s.member_id));
          if (!row) continue;
          s.parent_member_id = (row.parent_member_id as string | null) ?? null;
          s.occupied = Boolean(row.occupancy_binding_id);
          s.occupancy = row.occupancy_binding_id
            ? {
                binding_id: String(row.occupancy_binding_id),
                project_id: String(row.occupancy_project_id),
                workitem_id: String(row.occupancy_workitem_id),
                state: String(row.occupancy_state),
                generation: Number(row.occupancy_generation),
              }
            : null;
          if (row.last_attempt_at) s.last_activity_at = iso(row.last_attempt_at);
        }
      }

      return {
        summary: {
          team_count: activeTeamCount,
          archived_team_count: archivedTeamCount,
          specialist_count: specialists.length,
          blank_slate_count: blankSlates,
          skill_count: skillTotal,
          deliverable_count: deliverableTotal,
        },
        teams: teamCards,
        specialists,
      };
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.get('/internal/members/:memberId/profile', async (request, reply) => {
    try {
      const principal = resolve(request);
      const { memberId } = z.object({ memberId: string }).parse(request.params);
      const member = (
        await db.query(
          `SELECT m.*, b.id AS occupancy_binding_id, b.project_id AS occupancy_project_id, b.workitem_id AS occupancy_workitem_id,
                  b.state AS occupancy_state, b.generation AS occupancy_generation
           FROM members m
           LEFT JOIN LATERAL (
             SELECT id, project_id, workitem_id, state, generation FROM bindings
             WHERE tenant_id=m.tenant_id AND member_id=m.id AND state<>'released'
             ORDER BY created_at DESC LIMIT 1
           ) b ON TRUE
           WHERE m.tenant_id=$1 AND m.id=$2`,
          [principal.tenant, memberId],
        )
      ).rows[0];
      requireRule(member, 'member_not_found');
      const parentId = (member.parent_member_id as string | null) ?? null;
      const [persona, teamRow, ledger, childrenRows, bindingHistoryRows, assetRows] = await Promise.all([
        personas.getPersona(principal.tenant, memberId),
        db.query('SELECT id, name, leader_id FROM teams WHERE tenant_id=$1 AND id=$2', [principal.tenant, member.team_id]),
        personas.listSkillLedger(principal.tenant, memberId, 40),
        db.query('SELECT id FROM members WHERE tenant_id=$1 AND parent_member_id=$2 ORDER BY created_at', [principal.tenant, memberId]),
        db.query(
          `SELECT b.id, b.project_id, b.workitem_id, b.state, b.generation, b.created_at, b.role,
                  p.plane_project_id, p.data->>'name' AS project_name,
                  (SELECT a.phase FROM attempts a WHERE a.tenant_id=b.tenant_id AND a.binding_id=b.id AND a.binding_generation=b.generation ORDER BY a.epoch DESC LIMIT 1) AS latest_phase
           FROM bindings b
           LEFT JOIN project_projections p ON p.tenant_id=b.tenant_id AND p.id=b.project_id
           WHERE b.tenant_id=$1 AND b.member_id=$2
           ORDER BY b.created_at DESC
           LIMIT 40`,
          [principal.tenant, memberId],
        ),
        db.query(
          `SELECT DISTINCT ON (COALESCE(i.asset_id, i.id))
                  COALESCE(i.asset_id, i.id) AS asset_id, i.declared_name AS name, i.project_id, i.workitem_id,
                  COALESCE(t.byte_length, i.declared_bytes) AS bytes, COALESCE(t.digest, i.declared_sha256) AS sha256,
                  t.verified_at, t.created_at, p.plane_project_id, p.data->>'name' AS project_name
           FROM asset_intents i
           JOIN asset_transfers t ON t.tenant_id=i.tenant_id AND t.intent_id=i.id
           JOIN project_projections p ON p.tenant_id=i.tenant_id AND p.id=i.project_id
           JOIN bindings b ON b.tenant_id=i.tenant_id AND b.project_id=i.project_id AND b.workitem_id=i.workitem_id AND b.member_id=$2
           WHERE i.tenant_id=$1 AND t.state IN ('verified','registration_pending','registered')
           ORDER BY COALESCE(i.asset_id, i.id), t.version DESC`,
          [principal.tenant, memberId],
        ),
      ]);
      const team = teamRow.rows[0];

      const lineageIds = [
        ...(parentId ? [parentId] : []),
        ...childrenRows.rows.map(r => String(r.id)),
      ];
      const lineagePersonas = await personas.getPersonasByIds(principal.tenant, lineageIds);

      let parent: { member_id: string; display_name: string; role: string; is_blank_slate: boolean } | null = null;
      if (parentId) {
        const pp = lineagePersonas.get(parentId);
        parent = pp
          ? { member_id: pp.member_id, display_name: pp.display_name, role: pp.role, is_blank_slate: pp.is_blank_slate }
          : { member_id: parentId, display_name: parentId, role: 'member', is_blank_slate: false };
      }
      const children = childrenRows.rows.map(row => {
        const cid = String(row.id);
        const cp = lineagePersonas.get(cid);
        return cp
          ? {
              member_id: cp.member_id,
              display_name: cp.display_name,
              role: cp.role,
              lifecycle: cp.lifecycle,
              roster_tier: cp.roster_tier,
              is_blank_slate: cp.is_blank_slate,
            }
          : { member_id: cid, display_name: cid, role: 'member', lifecycle: 'active', roster_tier: 'ephemeral_fork', is_blank_slate: false };
      });

      const bindingHistory = bindingHistoryRows.rows.map(r => ({
        binding_id: String(r.id),
        project_id: String(r.project_id),
        plane_project_id: (r.plane_project_id as string | null) ?? null,
        project_name: String(r.project_name ?? r.project_id),
        workitem_id: String(r.workitem_id),
        state: String(r.state),
        generation: Number(r.generation),
        role: String(r.role),
        latest_phase: (r.latest_phase as string | null) ?? null,
        created_at: iso(r.created_at),
      }));

      const assets = assetRows.rows.map(r => ({
        asset_id: String(r.asset_id),
        name: String(r.name),
        project_id: String(r.project_id),
        plane_project_id: (r.plane_project_id as string | null) ?? null,
        project_name: String(r.project_name ?? r.project_id),
        workitem_id: (r.workitem_id as string | null) ?? null,
        bytes: Number(r.bytes ?? 0),
        sha256: String(r.sha256 ?? ''),
        verified_at: r.verified_at ? iso(r.verified_at) : null,
        created_at: iso(r.created_at),
      }));

      const acceptedCount = bindingHistory.filter(b => b.latest_phase === 'succeeded' && b.state === 'released').length;
      const projectsTouched = new Set(bindingHistory.map(b => b.project_id)).size;

      return {
        member: {
          id: String(member.id),
          team_id: String(member.team_id),
          role: String(member.role),
          lifecycle: String(member.lifecycle),
          parent_member_id: parentId,
          hired_at: iso(member.created_at),
          lifecycle_reason: (member.lifecycle_reason as string | null) ?? null,
          occupied: Boolean(member.occupancy_binding_id),
          occupancy: member.occupancy_binding_id
            ? {
                binding_id: String(member.occupancy_binding_id),
                project_id: String(member.occupancy_project_id),
                workitem_id: String(member.occupancy_workitem_id),
                state: String(member.occupancy_state),
                generation: Number(member.occupancy_generation),
              }
            : null,
        },
        team: team
          ? { id: String(team.id), name: String(team.name), leader_id: (team.leader_id as string | null) ?? null }
          : { id: String(member.team_id), name: String(member.team_id), leader_id: null },
        persona,
        lineage: { parent, children },
        stats: {
          skill_count: persona.skills.filter(s => s.status === 'active').length,
          deliverable_count: assets.length,
          projects_touched: projectsTouched,
          accepted_attempts: acceptedCount,
          memory_chars: persona.memory_chars,
        },
        work_history: bindingHistory,
        deliverables: assets.slice(0, 30),
        skill_ledger: ledger,
      };
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.get('/internal/projects/:projectId/workitems-board', async (request, reply) => {
    try {
      const principal = resolve(request);
      const { projectId } = z.object({ projectId: string }).parse(request.params);
      const proj = (await db.query('SELECT team_id, plane_project_id, data FROM project_projections WHERE tenant_id=$1 AND id=$2', [principal.tenant, projectId])).rows[0];
      requireRule(proj, 'project_not_found');
      const data = proj.data as ProjectProjection;
      const items = businessWorkitems(data);
      const pendingConfirm = planAwaitsConfirmation(data) && items.length > 0;

      const [historyRes, attemptsRes, assets] = await Promise.all([
        db.query(
          `SELECT workitem_id, member_id, id AS binding_id, generation, state, created_at
           FROM bindings
           WHERE tenant_id=$1 AND project_id=$2
           ORDER BY workitem_id, created_at ASC, generation ASC`,
          [principal.tenant, projectId],
        ),
        db.query(
          `SELECT a.id, a.phase, a.writable, a.created_at, b.workitem_id, b.member_id, b.role,
                  m.data->>'role_intent' AS manifest_role_intent,
                  m.data->'persona_snapshot'->>'display_name' AS snap_display_name,
                  m.data->'persona_snapshot'->'skills_catalog' AS snap_skills_catalog
           FROM attempts a
           JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
           LEFT JOIN context_manifests m ON m.tenant_id=a.tenant_id AND m.id=a.context_manifest_ref
           WHERE a.tenant_id=$1 AND b.project_id=$2
           ORDER BY a.created_at DESC, a.id DESC`,
          [principal.tenant, projectId],
        ),
        loadVerifiedAssets(db, principal.tenant, projectId),
      ]);

      const historyByWork = new Map<string, DbRow[]>();
      const bindingByWork = new Map<string, DbRow>();
      for (const row of historyRes.rows) {
        const wid = String(row.workitem_id);
        const list = historyByWork.get(wid) ?? [];
        list.push(row);
        historyByWork.set(wid, list);
        // Since historyRes is ordered by (generation ASC, created_at ASC), the last seen row per workitem is latest.
        bindingByWork.set(wid, row);
      }

      const activeByWork = new Map<string, DbRow>();
      const latestMemberAttemptByWork = new Map<string, DbRow>();
      for (const row of attemptsRes.rows) {
        const rawWid = String(row.workitem_id);
        const cleanWid =
          rawWid.startsWith('__reflect__:') || rawWid.startsWith('__fail_reflect__:')
            ? rawWid.split(':')[1] ?? rawWid
            : rawWid;
        if (
          !isReservedSystemWorkitem(rawWid) &&
          !activeByWork.has(rawWid) &&
          (row.writable || ['created', 'running', 'waiting_external', 'recovering'].includes(String(row.phase)))
        ) {
          activeByWork.set(rawWid, row);
        }
        if (row.role === 'member' && !latestMemberAttemptByWork.has(cleanWid)) {
          latestMemberAttemptByWork.set(cleanWid, row);
        }
      }

      const assetCountByWork = new Map<string, number>();
      const primaryCountByWork = new Map<string, number>();
      for (const asset of assets) {
        if (!asset.workitem_id) continue;
        assetCountByWork.set(asset.workitem_id, (assetCountByWork.get(asset.workitem_id) ?? 0) + 1);
        if (asset.artifact_tier === 'primary' || asset.artifact_tier === 'report') {
          primaryCountByWork.set(asset.workitem_id, (primaryCountByWork.get(asset.workitem_id) ?? 0) + 1);
        }
      }

      const memberIds = new Set<string>();
      for (const row of historyRes.rows) memberIds.add(String(row.member_id));
      for (const row of latestMemberAttemptByWork.values()) memberIds.add(String(row.member_id));
      for (const item of items) if (item.meta?.preferred_member_id) memberIds.add(String(item.meta.preferred_member_id));
      const personaMap = await personas.getPersonasByIds(principal.tenant, [...memberIds]);

      const workitems = items.map(item => {
        const current = bindingByWork.get(item.id);
        const preferred = item.meta?.preferred_member_id ? String(item.meta.preferred_member_id) : null;
        const ownerId = current ? String(current.member_id) : preferred;
        const ownerPersona = ownerId ? personaMap.get(ownerId) : undefined;
        const hist = (historyByWork.get(item.id) ?? []).map(r => ({
          member_id: String(r.member_id),
          generation: Number(r.generation),
          state: String(r.state),
          created_at: iso(r.created_at),
          display_name: personaMap.get(String(r.member_id))?.display_name ?? String(r.member_id),
          is_blank_slate: personaMap.get(String(r.member_id))?.is_blank_slate ?? false,
        }));
        const active = activeByWork.get(item.id);
        const sessionRow = latestMemberAttemptByWork.get(item.id);
        const sessionMemberId = sessionRow ? String(sessionRow.member_id) : null;
        const sessionPersona = sessionMemberId ? personaMap.get(sessionMemberId) : undefined;
        const rawWid = sessionRow ? String(sessionRow.workitem_id) : '';
        const sessionRoleIntent = sessionRow
          ? (typeof sessionRow.manifest_role_intent === 'string' && sessionRow.manifest_role_intent
              ? sessionRow.manifest_role_intent
              : rawWid.startsWith('__reflect__:')
                ? 'worker_reflection'
                : rawWid.startsWith('__fail_reflect__:')
                  ? 'worker_failure_reflection'
                  : 'workitem_execution')
          : null;
        const snapSkills = Array.isArray(sessionRow?.snap_skills_catalog)
          ? (sessionRow!.snap_skills_catalog as Record<string, unknown>[]).map(s => ({
              slug: String(s.slug ?? ''),
              name: String(s.name ?? s.slug ?? ''),
              description: String(s.description ?? ''),
              category: String(s.category ?? 'general'),
            }))
          : null;

        return {
          workitem_id: item.id,
          title: item.title,
          state: item.state,
          revision: item.revision,
          accepted: Boolean(item.accepted),
          dependencies: depIds(item),
          assignment_mode: item.meta?.assignment_mode ?? null,
          preferred_member_id: preferred,
          owner: ownerId
            ? {
                member_id: ownerId,
                display_name: ownerPersona?.display_name ?? ownerId,
                role: ownerPersona?.role ?? 'member',
                is_blank_slate: ownerPersona?.is_blank_slate ?? false,
                specialty_tags: ownerPersona?.specialty_tags ?? [],
                bio: ownerPersona?.bio ?? '',
                binding_state: current ? String(current.state) : null,
                generation: current ? Number(current.generation) : null,
              }
            : null,
          owners_history: hist,
          lane: laneForWorkitem(item, Boolean(active), pendingConfirm),
          active_attempt: active
            ? {
                attempt_id: String(active.id),
                phase: String(active.phase),
                writable: Boolean(active.writable),
                member_id: String(active.member_id),
                started_at: iso(active.created_at),
              }
            : null,
          live_session: sessionRow
            ? {
                attempt_id: String(sessionRow.id),
                phase: String(sessionRow.phase),
                writable: Boolean(sessionRow.writable),
                role_intent: sessionRoleIntent!,
                display_name:
                  (typeof sessionRow.snap_display_name === 'string' && sessionRow.snap_display_name) ||
                  sessionPersona?.display_name ||
                  `Worker · ${sessionMemberId!.slice(0, 8)}`,
                loaded_skills:
                  snapSkills ??
                  sessionPersona?.skills
                    .filter(s => s.status === 'active')
                    .map(s => ({ slug: s.slug, name: s.name, description: s.description, category: s.category })) ??
                  [],
              }
            : null,
          deliverable_count: primaryCountByWork.get(item.id) || assetCountByWork.get(item.id) || 0,
          total_artifact_count: assetCountByWork.get(item.id) ?? 0,
          retry_count: Number(item.meta?.retry_count ?? 0),
          max_retries: Number(item.meta?.max_retries ?? 0),
        };
      });

      const waves = topoWaves(items).map(w => ({
        wave: w.wave,
        workitem_ids: w.workitem_ids,
        items: w.workitem_ids.map(id => workitems.find(x => x.workitem_id === id)).filter(Boolean),
      }));

      const laneOrder = ['awaiting_plan', 'waiting_deps', 'ready', 'executing', 'leader_review', 'recovering', 'accepted'] as const;
      const lanes = laneOrder.map(lane => ({
        lane,
        items: workitems.filter(w => w.lane === lane),
      }));

      const workerLanesMap = new Map<string, typeof workitems>();
      const unassigned: typeof workitems = [];
      for (const w of workitems) {
        if (!w.owner) {
          unassigned.push(w);
          continue;
        }
        const list = workerLanesMap.get(w.owner.member_id) ?? [];
        list.push(w);
        workerLanesMap.set(w.owner.member_id, list);
      }
      const worker_lanes = [
        ...[...workerLanesMap.entries()].map(([memberId, list]) => {
          const p = personaMap.get(memberId);
          return {
            member_id: memberId,
            display_name: p?.display_name ?? memberId,
            role: p?.role ?? 'member',
            is_blank_slate: p?.is_blank_slate ?? false,
            specialty_tags: p?.specialty_tags ?? [],
            items: list,
          };
        }),
        ...(unassigned.length
          ? [
              {
                member_id: '__unassigned__',
                display_name: '待分配',
                role: 'member' as const,
                is_blank_slate: true,
                specialty_tags: [] as string[],
                items: unassigned,
              },
            ]
          : []),
      ];

      return {
        project_id: projectId,
        plane_project_id: (proj.plane_project_id as string | null) ?? null,
        team_id: String(proj.team_id),
        name: data.name,
        lifecycle: data.lifecycle,
        workspace_mode: data.workspace_mode ?? null,
        plan_revision: Number(data.plan_revision ?? 0),
        plan_confirmed_revision: Number(data.plan_confirmed_revision ?? 0),
        awaiting_plan_confirmation: pendingConfirm,
        delivery_report_page_id: data.delivery_report_page_id ?? null,
        workitems,
        lanes,
        worker_lanes,
        waves,
        summary: {
          total: workitems.length,
          accepted: workitems.filter(w => w.accepted).length,
          executing: workitems.filter(w => w.lane === 'executing').length,
          recovering: workitems.filter(w => w.lane === 'recovering').length,
          deliverables: assets.length,
        },
      };
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.get('/internal/projects/:projectId/workitems/:workitemId/activities', async (request, reply) => {
    try {
      const principal = resolve(request);
      const { projectId, workitemId } = z.object({ projectId: string, workitemId: string }).parse(request.params);
      const proj = (await db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [principal.tenant, projectId])).rows[0];
      requireRule(proj, 'project_not_found');
      const data = proj.data as ProjectProjection;
      const item = (data.workitems ?? []).find(w => w.id === workitemId);
      requireRule(item, 'workitem_not_found');

      const activities: {
        id: string;
        kind: string;
        at: string;
        title: string;
        summary: string;
        actor_member_id: string | null;
        from_member_id: string | null;
        to_member_id: string | null;
        payload: Record<string, unknown>;
      }[] = [];

      activities.push({
        id: `plan:${workitemId}`,
        kind: 'plan_created',
        at: iso(data.plan_revision ? Date.now() : Date.now()),
        title: '纳入项目计划',
        summary: `工作项「${item!.title}」进入计划${depIds(item!).length ? `，前置依赖 ${depIds(item!).join('、')}` : '，可首波并行'}。`,
        actor_member_id: null,
        from_member_id: null,
        to_member_id: item!.meta?.preferred_member_id ? String(item!.meta.preferred_member_id) : null,
        payload: {
          assignment_mode: item!.meta?.assignment_mode ?? null,
          preferred_member_id: item!.meta?.preferred_member_id ?? null,
          dependencies: depIds(item!),
        },
      });

      // Override plan_created timestamp with plan.recorded / plan.confirmed when available
      const planEvt = (
        await db.query(
          `SELECT kind, data, created_at FROM project_events
           WHERE tenant_id=$1 AND project_id=$2 AND kind IN ('plan.recorded','plan.confirmed')
           ORDER BY seq ASC LIMIT 2`,
          [principal.tenant, projectId],
        )
      ).rows;
      if (planEvt[0]) activities[0]!.at = iso(planEvt[0].created_at);

      const bindingRows = (
        await db.query(
          `SELECT id, member_id, generation, state, created_at FROM bindings
           WHERE tenant_id=$1 AND project_id=$2 AND workitem_id=$3
           ORDER BY created_at ASC, generation ASC`,
          [principal.tenant, projectId, workitemId],
        )
      ).rows;

      for (let i = 0; i < bindingRows.length; i++) {
        const row = bindingRows[i]!;
        const prev = i > 0 ? bindingRows[i - 1]! : null;
        if (!prev) {
          activities.push({
            id: `assign:${row.id}`,
            kind: 'worker_assigned',
            at: iso(row.created_at),
            title: '派单给 Worker',
            summary: `指派给成员 ${String(row.member_id).slice(0, 8)} 执行（binding gen ${row.generation}）。`,
            actor_member_id: null,
            from_member_id: null,
            to_member_id: String(row.member_id),
            payload: { binding_id: String(row.id), generation: Number(row.generation) },
          });
        } else if (String(prev.member_id) !== String(row.member_id)) {
          activities.push({
            id: `reassign:${row.id}`,
            kind: 'worker_reassigned',
            at: iso(row.created_at),
            title: '换人接手',
            summary: `从 ${String(prev.member_id).slice(0, 8)} 交接给 ${String(row.member_id).slice(0, 8)}。`,
            actor_member_id: null,
            from_member_id: String(prev.member_id),
            to_member_id: String(row.member_id),
            payload: { binding_id: String(row.id), generation: Number(row.generation), previous_generation: Number(prev.generation) },
          });
        } else if (Number(row.generation) > Number(prev.generation)) {
          activities.push({
            id: `retry:${row.id}`,
            kind: 'worker_retried',
            at: iso(row.created_at),
            title: '同人重试',
            summary: `同一 Worker 以第 ${row.generation} 代绑定重新执行。`,
            actor_member_id: String(row.member_id),
            from_member_id: String(row.member_id),
            to_member_id: String(row.member_id),
            payload: { binding_id: String(row.id), generation: Number(row.generation) },
          });
        }
      }

      const eventRows = (
        await db.query(
          `SELECT seq, kind, data, created_at FROM project_events
           WHERE tenant_id=$1 AND project_id=$2
             AND (
               data->>'workitem_id'=$3 OR data->>'work_item_id'=$3
               OR data->>'workitem_id' LIKE $4 OR data->>'work_item_id' LIKE $4
             )
             AND kind IN (
               'leader_review','deliverable.submitted','worker_reflection_completed','worker_failure_reflection_completed',
               'leader_failure_recovery_applied','skill.managed','execution_lease_reclaimed','AssignmentCreated',
               'ready_set_dispatched','project_delivery_published'
             )
           ORDER BY seq ASC
           LIMIT 200`,
          [principal.tenant, projectId, workitemId, `%${workitemId}%`],
        )
      ).rows;

      for (const row of eventRows) {
        const dataObj = asObject(row.data);
        const kind = String(row.kind);
        if (kind === 'leader_review') {
          const decision = String(dataObj.decision ?? '');
          activities.push({
            id: `review:${row.seq}`,
            kind: 'leader_reviewed',
            at: iso(row.created_at),
            title: decision === 'accept' ? 'Leader 验收通过' : decision === 'rework' ? 'Leader 打回返工' : 'Leader 要求补充',
            summary: String(dataObj.reason ?? ''),
            actor_member_id: null,
            from_member_id: null,
            to_member_id: null,
            payload: {
              decision,
              required_changes: dataObj.required_changes ?? [],
              committed_assets: dataObj.committed_assets ?? [],
              attempt_id: dataObj.attempt_id ?? null,
            },
          });
        } else if (kind === 'deliverable.submitted') {
          activities.push({
            id: `deliv:${row.seq}`,
            kind: 'deliverable_submitted',
            at: iso(row.created_at),
            title: '提交沙箱交付物',
            summary: String(dataObj.summary ?? 'Worker 已提交交付文件'),
            actor_member_id: typeof dataObj.member_id === 'string' ? dataObj.member_id : null,
            from_member_id: null,
            to_member_id: null,
            payload: { files: dataObj.files ?? [], attempt_id: dataObj.attempt_id ?? null },
          });
        } else if (kind === 'worker_reflection_completed' || kind === 'skill.managed') {
          activities.push({
            id: `skill:${row.seq}`,
            kind: 'skill_evolved',
            at: iso(row.created_at),
            title: 'Hermes 技能自进化',
            summary:
              kind === 'skill.managed'
                ? `技能 ${String(dataObj.slug ?? '')} ${String(dataObj.action ?? 'updated')}`
                : '交付后完成技能提炼与画像更新',
            actor_member_id: typeof dataObj.member_id === 'string' ? dataObj.member_id : null,
            from_member_id: null,
            to_member_id: null,
            payload: dataObj,
          });
        } else if (kind === 'worker_failure_reflection_completed') {
          const report = asObject(dataObj.report);
          activities.push({
            id: `fail:${row.seq}`,
            kind: 'failure_reflected',
            at: iso(row.created_at),
            title: '失败复盘完成',
            summary: String(report.root_cause ?? 'Worker 已提交失败诊断'),
            actor_member_id: typeof dataObj.member_id === 'string' ? dataObj.member_id : null,
            from_member_id: null,
            to_member_id: null,
            payload: { report, source_attempt_id: dataObj.source_attempt_id ?? null },
          });
        } else if (kind === 'leader_failure_recovery_applied') {
          const decisions = Array.isArray(dataObj.decisions) ? dataObj.decisions : [];
          const mine = decisions.find(d => asObject(d).workitem_id === workitemId);
          if (mine) {
            const d = asObject(mine);
            activities.push({
              id: `recovery:${row.seq}`,
              kind: 'worker_reassigned',
              at: iso(row.created_at),
              title: d.action === 'reassign_worker' ? 'Leader 裁决换人接手' : d.action === 'retry_same_worker' ? 'Leader 裁决同人重试' : 'Leader 暂停等待人工',
              summary: String(d.reason ?? ''),
              actor_member_id: null,
              from_member_id: null,
              to_member_id: typeof d.preferred_member_id === 'string' ? d.preferred_member_id : null,
              payload: d,
            });
          }
        } else if (kind === 'execution_lease_reclaimed') {
          activities.push({
            id: `lease:${row.seq}`,
            kind: 'lease_reclaimed',
            at: iso(row.created_at),
            title: '执行租约回收',
            summary: `原因：${String(dataObj.reason ?? 'lease_expired')}`,
            actor_member_id: null,
            from_member_id: null,
            to_member_id: null,
            payload: dataObj,
          });
        }
      }

      // Enrich member display names in a single batch query
      const ids = new Set<string>();
      for (const a of activities) {
        if (a.actor_member_id) ids.add(a.actor_member_id);
        if (a.from_member_id) ids.add(a.from_member_id);
        if (a.to_member_id) ids.add(a.to_member_id);
      }
      const fetchedPersonas = await personas.getPersonasByIds(principal.tenant, [...ids]);
      const nameMap = new Map<string, { display_name: string; is_blank_slate: boolean; role: string }>();
      for (const mid of ids) {
        const p = fetchedPersonas.get(mid);
        nameMap.set(
          mid,
          p
            ? { display_name: p.display_name, is_blank_slate: p.is_blank_slate, role: p.role }
            : { display_name: mid, is_blank_slate: false, role: 'member' },
        );
      }

      activities.sort((a, b) => a.at.localeCompare(b.at));
      return {
        project_id: projectId,
        workitem_id: workitemId,
        title: item!.title,
        items: activities.map(a => ({
          ...a,
          actor: a.actor_member_id ? nameMap.get(a.actor_member_id) ?? null : null,
          from_member: a.from_member_id ? nameMap.get(a.from_member_id) ?? null : null,
          to_member: a.to_member_id ? nameMap.get(a.to_member_id) ?? null : null,
        })),
      };
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.get('/internal/projects/:projectId/deliverables', async (request, reply) => {
    try {
      const principal = resolve(request);
      const { projectId } = z.object({ projectId: string }).parse(request.params);
      const proj = (await db.query('SELECT team_id, plane_project_id, data FROM project_projections WHERE tenant_id=$1 AND id=$2', [principal.tenant, projectId])).rows[0];
      requireRule(proj, 'project_not_found');
      const data = proj.data as ProjectProjection;
      const items = businessWorkitems(data);

      const [assets, bindingsRes, evolvedRes] = await Promise.all([
        loadVerifiedAssets(db, principal.tenant, projectId),
        db.query(
          `SELECT DISTINCT ON (workitem_id) workitem_id, member_id
           FROM bindings WHERE tenant_id=$1 AND project_id=$2
           ORDER BY workitem_id, (state <> 'released') DESC, created_at DESC, generation DESC`,
          [principal.tenant, projectId],
        ),
        db.query(
          "SELECT member_id, slug, name, description, category FROM member_skills WHERE tenant_id=$1 AND source_project_id=$2 AND status='active' ORDER BY updated_at DESC LIMIT 40",
          [principal.tenant, projectId],
        ),
      ]);

      const ownerByWork = new Map(bindingsRes.rows.map(r => [String(r.workitem_id), String(r.member_id)]));
      const personaCache = await personas.getPersonasByIds(principal.tenant, [...new Set(ownerByWork.values())]);
      const personaOf = async (mid: string) => personaCache.get(mid) ?? null;

      const tierOrder: Record<DeliverableArtifactTier, number> = { report: 0, primary: 1, input: 2, supporting: 3 };
      const sortByTier = <T extends { artifact_tier: DeliverableArtifactTier; name: string }>(list: readonly T[]): T[] =>
        [...list].sort((a, b) => tierOrder[a.artifact_tier] - tierOrder[b.artifact_tier] || a.name.localeCompare(b.name));

      const reportAsset = assets.find(a => a.artifact_tier === 'report') ?? null;
      const evolved = evolvedRes.rows.map(r => ({
        member_id: String(r.member_id),
        slug: String(r.slug),
        name: String(r.name),
        description: String(r.description),
        category: String(r.category),
      }));

      const groups = [];
      if (reportAsset) {
        groups.push({
          key: 'project_report',
          title: '项目总交付报告',
          workitem_id: null as string | null,
          owner: null as null | Record<string, unknown>,
          primary_count: 1,
          supporting_count: 0,
          assets: [reportAsset],
        });
      }
      for (const item of items) {
        const related = sortByTier(assets.filter(a => a.workitem_id === item.id));
        if (!related.length) continue;
        const ownerId = ownerByWork.get(item.id) ?? null;
        const ownerPersona = ownerId ? await personaOf(ownerId) : null;
        const primaryCount = related.filter(a => a.artifact_tier === 'primary' || a.artifact_tier === 'report').length;
        const supportingCount = related.filter(a => a.artifact_tier === 'supporting').length;
        groups.push({
          key: `workitem:${item.id}`,
          title: item.title,
          workitem_id: item.id,
          owner: ownerId
            ? {
                member_id: ownerId,
                display_name: ownerPersona?.display_name ?? ownerId,
                is_blank_slate: ownerPersona?.is_blank_slate ?? false,
                specialty_tags: ownerPersona?.specialty_tags ?? [],
              }
            : null,
          primary_count: primaryCount,
          supporting_count: supportingCount,
          assets: related,
        });
      }
      const inputAssets = sortByTier(assets.filter(a => a !== reportAsset && a.artifact_tier === 'input'));
      const ungrouped = sortByTier(assets.filter(a => a !== reportAsset && a.artifact_tier !== 'input' && !items.some(i => i.id === a.workitem_id)));
      if (ungrouped.length) {
        groups.push({
          key: 'other',
          title: '其他已校验成果',
          workitem_id: null,
          owner: null,
          primary_count: ungrouped.filter(a => a.artifact_tier === 'primary').length,
          supporting_count: ungrouped.filter(a => a.artifact_tier === 'supporting').length,
          assets: ungrouped,
        });
      }
      if (inputAssets.length) {
        groups.push({
          key: 'inputs',
          title: '项目初始参考附件',
          workitem_id: null,
          owner: null,
          primary_count: 0,
          supporting_count: 0,
          assets: inputAssets,
        });
      }

      const contributors = [];
      for (const mid of new Set(ownerByWork.values())) {
        const p = await personaOf(mid);
        if (!p) continue;
        contributors.push({
          member_id: mid,
          display_name: p.display_name,
          is_blank_slate: p.is_blank_slate,
          specialty_tags: p.specialty_tags,
          role: p.role,
        });
      }

      const primaryTotal = assets.filter(a => a.artifact_tier === 'report' || a.artifact_tier === 'primary').length;
      const supportingTotal = assets.filter(a => a.artifact_tier === 'supporting').length;
      const inputTotal = assets.filter(a => a.artifact_tier === 'input').length;

      return {
        project_id: projectId,
        plane_project_id: (proj.plane_project_id as string | null) ?? null,
        name: data.name,
        lifecycle: data.lifecycle,
        delivery_report_page_id: data.delivery_report_page_id ?? null,
        description: data.description ?? '',
        summary: {
          deliverable_count: assets.length,
          primary_deliverable_count: primaryTotal,
          supporting_artifact_count: supportingTotal,
          input_attachment_count: inputTotal,
          accepted_workitems: items.filter(i => i.accepted).length,
          total_workitems: items.length,
          evolved_skill_count: evolved.length,
        },
        contributors,
        evolved_skills: evolved,
        groups,
        assets: sortByTier(assets),
      };
    } catch (error) {
      return replyError(reply, error);
    }
  });

  app.get('/internal/projects/:projectId/assets/:assetId/preview', async (request, reply) => {
    try {
      const principal = resolve(request);
      const { projectId, assetId } = z.object({ projectId: string, assetId: string }).parse(request.params);
      const q = z.object({ version: z.coerce.number().int().min(1).optional() }).parse(request.query ?? {});
      requireRule(readObject, 'download_unavailable');

      const row = (
        await db.query(
          `SELECT t.id AS transfer_id, t.version, t.state, t.object_ref, t.digest, t.byte_length,
                  COALESCE(t.content_type, i.content_type) AS content_type, i.declared_name AS name
           FROM asset_intents i
           JOIN asset_transfers t ON t.tenant_id=i.tenant_id AND t.intent_id=i.id
           WHERE i.tenant_id=$1 AND i.project_id=$2 AND COALESCE(i.asset_id,i.id)=$3
             AND ($4::int IS NULL OR t.version=$4::int)
           ORDER BY t.version DESC
           LIMIT 5`,
          [principal.tenant, projectId, assetId, q.version ?? null],
        )
      ).rows;
      requireRule(row.length, 'asset_not_found');
      const verified = row.find(r => ['verified', 'registration_pending', 'registered'].includes(String(r.state)) && r.object_ref);
      requireRule(verified, 'asset_not_verified');
      const ref = verified!.object_ref as VerifiedObjectRef;
      const bytes = await readObject(ref);
      const name = String(verified!.name ?? assetId);
      const contentType = String(verified!.content_type ?? 'application/octet-stream');
      const textLike =
        contentType.startsWith('text/') ||
        contentType.includes('json') ||
        contentType.includes('markdown') ||
        contentType.includes('csv') ||
        /\.(md|txt|csv|json|py|ts|tsx|js|jsx|yaml|yml|toml|sql|html|css|xml|log)$/i.test(name);

      if (!textLike || bytes.byteLength > 512 * 1024) {
        return {
          asset_id: assetId,
          version: Number(verified!.version),
          name,
          content_type: contentType,
          bytes: bytes.byteLength,
          sha256: String(verified!.digest ?? ''),
          previewable: false,
          reason: textLike ? 'file_too_large' : 'binary_not_previewable',
          text: null,
        };
      }

      const text = Buffer.from(bytes).toString('utf8');
      return {
        asset_id: assetId,
        version: Number(verified!.version),
        name,
        content_type: contentType,
        bytes: bytes.byteLength,
        sha256: String(verified!.digest ?? ''),
        previewable: true,
        reason: null,
        text,
      };
    } catch (error) {
      return replyError(reply, error);
    }
  });

  // Keep tickets reference reachable for tests that inject a shared registry.
  void tickets;
}
