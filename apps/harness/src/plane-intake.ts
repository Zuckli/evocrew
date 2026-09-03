import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { PlanePmAdapter } from '@harness/adapters';
import type { Actor, ProjectProjection, WorkItemProjection } from '@harness/contracts';
import { appendEvent, id, lockScope, type Database } from '@harness/db';
import { DomainError, requireRule, validateDag, type Approval } from '@harness/domain';
import { audit } from './core.js';
import { dispatchReadySet } from './dispatch/ready-set.js';
import type { HarnessService } from './gateway.js';
import { isReservedSystemWorkitem } from './leader/activation.js';
import { awaitCommandSettled } from './leader/command.js';
import { businessPlanDigest } from './plan-gate.js';
import type { VerifiedObjectRef } from './assets/surface.js';
import {
  loadTeamSharedAssetsForVfs,
  provisionSandboxProject,
  submitLeaderMessageCommand,
} from './sandbox-provision.js';

// Existing callers (routes, tests) import the team helper from here; the implementation moved to the shared pipeline.
export { selectOrInitializeTeamForProject } from './sandbox-provision.js';

const string = z.string().min(1).max(300);

function stripHtmlTags(html: string): string {
  return html
    .replace(/<hr\s*\/?>[\s\S]*$/i, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .trim();
}

function slugifyTitle(title: string, fallbackIdx: number): string {
  const s = title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return s || `plane-item-${fallbackIdx}`;
}

export interface PlaneProjectIntakeInput {
  plane_project_id: string;
  name: string;
  identifier?: string | undefined;
  description?: string | undefined;
  preferred_team_id?: string | null | undefined;
  auto_start_planning?: boolean | undefined;
}

export interface PlaneProjectIntakeResult {
  project_id: string;
  plane_project_id: string;
  team_id: string;
  team_name: string;
  auto_created_team: boolean;
  idempotent_replay: boolean;
  awaiting_context: boolean;
}

/**
 * Ingests a manually-created Plane project into Harness, binds a team automatically,
 * configures `sandbox_v1` + Plan Confirmation Gate (`request_approval`), and initializes VFS `rev-1`.
 *
 * The actual provisioning lives in `sandbox-provision.ts` so the Superagent handoff path shares it
 * byte-for-byte; this wrapper keeps the Plane intake contract (and its deterministic project id).
 */
export async function intakePlaneProject(
  service: HarnessService,
  actor: Actor,
  input: PlaneProjectIntakeInput,
  idempotencyKey: string,
): Promise<PlaneProjectIntakeResult> {
  const provisioned = await provisionSandboxProject(
    service,
    actor,
    {
      project_id: `plane-${input.plane_project_id}`,
      name: input.name,
      ...(input.description !== undefined ? { description: input.description } : {}),
      preferred_team_id: input.preferred_team_id ?? null,
      ...(input.auto_start_planning !== undefined ? { auto_start_planning: input.auto_start_planning } : {}),
      external_plane_project_id: input.plane_project_id,
      external_plane_identifier: input.identifier ?? null,
    },
    idempotencyKey,
  );
  return {
    project_id: provisioned.project_id,
    plane_project_id: provisioned.plane_project_id ?? input.plane_project_id,
    team_id: provisioned.team_id,
    team_name: provisioned.team_name,
    auto_created_team: provisioned.auto_created_team,
    idempotent_replay: provisioned.idempotent_replay,
    awaiting_context: provisioned.awaiting_context,
  };
}

/**
 * Materializes all verified project attachments + updated project description into VFS `inputs/`,
 * registers any unregistered verified transfers onto the project projection, and wakes Leader planning!
 */
export async function markProjectContextReady(
  service: HarnessService,
  actor: Actor,
  projectId: string,
  input: { description?: string | undefined; note?: string | undefined },
  idempotencyKey: string,
): Promise<{ project_id: string; vfs_revision: number; materialized_files: string[] }> {
  const a = audit(actor);
  const fullActor: Actor = { ...actor, projects: ['*'] };
  const projRow = (await service.db.query('SELECT team_id, data FROM project_projections WHERE tenant_id=$1 AND id=$2', [a.tenant, projectId])).rows[0];
  requireRule(projRow?.data, 'project_not_found');
  const projData = projRow!.data as ProjectProjection;

  const verifiedTransfers = (
    await service.db.query(
      `SELECT COALESCE(i.asset_id, i.id) AS logical_asset_id, i.declared_name AS name,
              t.id AS transfer_id, t.version, t.object_ref, t.digest, t.byte_length
       FROM asset_intents i
       JOIN asset_transfers t ON t.tenant_id=i.tenant_id AND t.intent_id=i.id
       WHERE i.tenant_id=$1 AND i.project_id=$2 AND t.state IN ('verified', 'registration_pending', 'registered')
       ORDER BY t.version ASC, t.created_at ASC`,
      [a.tenant, projectId],
    )
  ).rows;

  const latestByAsset = new Map<string, typeof verifiedTransfers[number]>();
  for (const row of verifiedTransfers) {
    latestByAsset.set(String(row.logical_asset_id), row);
  }

  const attachments: { asset_id: string; name: string; bytes: Uint8Array }[] = [];
  for (const [assetId, row] of latestByAsset.entries()) {
    const ref = row.object_ref as VerifiedObjectRef | null;
    if (!ref?.key) continue;
    const bytes = await service.objects.get({
      key: ref.key,
      digest: String(row.digest ?? ref.digest),
      byte_length: Number(row.byte_length ?? ref.byte_length),
      object_version: String(ref.object_version ?? row.digest ?? ref.digest),
    });
    attachments.push({ asset_id: assetId, name: String(row.name), bytes });

    // Also register into ProjectProjection.assets if still in `verified` state
    const alreadyInProj = (projData.assets ?? []).some(x => x.id === assetId && x.version === `v${Number(row.version ?? 1)}`);
    if (!alreadyInProj) {
      const regCmd = await service
        .submit(
          fullActor,
          projectId,
          {
            kind: 'RegisterAsset',
            payload: {
              asset_id: assetId,
              name: String(row.name),
              version: `v${Number(row.version ?? 1)}`,
              validation: 'V1',
              verified: true,
              object_ref: ref.key,
              asset_transfer_id: String(row.transfer_id),
            },
          },
          `context-register-asset:${projectId}:${assetId}:v${Number(row.version ?? 1)}`,
        )
        .catch(() => null);
      if (regCmd) await awaitCommandSettled(service, a.tenant, String(regCmd.id), 'context-ready').catch(() => {});
    }
  }

  const effectiveDesc = input.description ?? projData.description ?? '';
  const teamAssets = projRow!.team_id ? await loadTeamSharedAssetsForVfs(service.db, a.tenant, String(projRow!.team_id)) : [];
  const mat = await service.vfs.materializeProjectInputs({
    tenantId: a.tenant,
    projectId,
    projectName: projData.name,
    description: effectiveDesc,
    attachments,
    ...(teamAssets.length ? { teamAssets } : {}),
  });

  const wakeText = [
    '项目上下文与附件已就绪，请纵览 PROJECT_BRIEF.md、inputs/ 附件与团队成员画像并规划工作项。',
    effectiveDesc ? `项目描述：${effectiveDesc}` : '',
    attachments.length ? `初始附件（${attachments.length} 个）：${attachments.map(f => f.name).join('、')}` : '初始附件：（无）',
    input.note ? `补充说明：${input.note}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const msgCmd = await service.submit(
    fullActor,
    projectId,
    { kind: 'Message', payload: { text: wakeText } },
    `context-ready:${projectId}:${idempotencyKey}`,
  );
  await awaitCommandSettled(service, a.tenant, String(msgCmd.id), 'context-ready');

  return {
    project_id: projectId,
    vfs_revision: mat.revision,
    materialized_files: attachments.map(f => f.name),
  };
}

export type PlanConfirmedHook = (
  service: HarnessService,
  tenant: string,
  projectId: string,
  result: {
    project_id: string;
    plan_revision: number;
    plan_digest: string;
    workitem_count: number;
    dispatched_count: number;
    reconciled_from_plane: boolean;
  },
) => Promise<void>;

const planConfirmedHooks: PlanConfirmedHook[] = [];

/**
 * Registers a post-confirmation listener (the handoff coordinator closes its active planning/replan
 * handoff here) without importing `handoff.ts`, which would create a module cycle.
 */
export function registerPlanConfirmedHook(hook: PlanConfirmedHook): void {
  if (!planConfirmedHooks.includes(hook)) planConfirmedHooks.push(hook);
}

/**
 * Pulls live Plane Issues + `blocked_by` relations (if `PM_ADAPTER=plane`), reconciles any manual edits
 * made by the user in Plane UI, validates DAG acyclicity, stamps `plan_confirmed_revision`, unlocks
 * execution (`ApprovalRecorded` + `full_access`), and triggers immediate dispatch!
 */
export async function confirmProjectPlan(
  service: HarnessService,
  actor: Actor,
  projectId: string,
  idempotencyKey: string,
): Promise<{
  project_id: string;
  plan_revision: number;
  plan_digest: string;
  workitem_count: number;
  dispatched_count: number;
  reconciled_from_plane: boolean;
}> {
  requireRule(actor.canApprove && actor.role !== 'worker', 'approver_forbidden');
  const a = audit(actor);
  const fullActor: Actor = { ...actor, projects: ['*'], canApprove: true };

  const projRow = (await service.db.query('SELECT data, plane_project_id FROM project_projections WHERE tenant_id=$1 AND id=$2', [a.tenant, projectId])).rows[0];
  requireRule(projRow?.data, 'project_not_found');
  const data = projRow!.data as ProjectProjection;
  const reserved = (data.workitems ?? []).filter(w => isReservedSystemWorkitem(w.id));
  let business = (data.workitems ?? []).filter(w => !isReservedSystemWorkitem(w.id));
  requireRule(business.length > 0, 'plan_empty_cannot_confirm');

  let reconciledFromPlane = false;
  if (service.pm instanceof PlanePmAdapter) {
    await service.pm.flush(200);
    const mappings = await service.pm.projectIssueMappings(a.tenant, projectId);
    const pendingRelWorkIds = await service.pm.pendingRelationWorkitems(a.tenant, projectId);
    const planeProjectId = mappings.planeProjectId ?? (typeof projRow!.plane_project_id === 'string' ? projRow!.plane_project_id : null);
    if (planeProjectId) {
      const [remoteIssues, remoteStates] = await Promise.all([
        service.pm.native.listIssues(planeProjectId),
        service.pm.native.listStates(planeProjectId),
      ]);
      const cancelledStateIds = new Set(
        remoteStates.status === 'confirmed'
          ? remoteStates.value.filter(s => s.group === 'cancelled').map(s => String(s.id))
          : [],
      );
      if (remoteIssues.status === 'confirmed') {
        reconciledFromPlane = true;
        const issueToWork = { ...mappings.issueToWorkitem };
        const mappedWorkIds = new Set(Object.keys(mappings.workitemToIssue));
        const liveRemoteIds = new Set(remoteIssues.value.map(i => i.id));
        const existingByWorkId = new Map(business.map(w => [w.id, w]));

        // Register any unmapped Plane issue:
        // - If `external_source === 'harness'`, recover the binding to its local planned workitem instead of duplicating with `-2`.
        // - Otherwise, register it as a brand-new issue manually added by the user in Plane UI before confirming (ignoring already-cancelled issues)!
        let newIdx = 1;
        for (const remote of remoteIssues.value) {
          if (issueToWork[remote.id]) continue;

          if (remote.external_source === 'harness') {
            const descHtml = typeof remote.description_html === 'string' ? remote.description_html : '';
            const markerMatch = /Harness WorkItem:\s*([^\s·<]+)/u.exec(descHtml);
            const hintedId = markerMatch?.[1]?.trim();
            const unmappedMatch =
              (hintedId && existingByWorkId.has(hintedId) && !Object.values(issueToWork).includes(hintedId)
                ? existingByWorkId.get(hintedId)
                : undefined) ??
              business.find(w => !Object.values(issueToWork).includes(w.id) && w.title === String(remote.name ?? '').trim());
            if (unmappedMatch) {
              issueToWork[remote.id] = unmappedMatch.id;
              await service.pm.bindExternalIssue(a.tenant, projectId, unmappedMatch.id, {
                id: remote.id,
                sequence_id: typeof remote.sequence_id === 'number' ? remote.sequence_id : null,
                ...(typeof remote.updated_at === 'string' ? { updated_at: remote.updated_at } : {}),
                state: typeof remote.state === 'string' ? remote.state : null,
              });
              continue;
            }
            // Never resurrect a harness-owned remote issue whose local workitem was dropped/superseded or belonged to a stale attempt!
            continue;
          }

          if (typeof remote.state === 'string' && cancelledStateIds.has(remote.state)) {
            continue;
          }

          let candidateId = slugifyTitle(String(remote.name ?? ''), newIdx++);
          while (existingByWorkId.has(candidateId) || Object.values(issueToWork).includes(candidateId)) {
            candidateId = `${candidateId}-${newIdx++}`;
          }
          issueToWork[remote.id] = candidateId;
          await service.pm.bindExternalIssue(a.tenant, projectId, candidateId, {
            id: remote.id,
            sequence_id: typeof remote.sequence_id === 'number' ? remote.sequence_id : null,
            ...(typeof remote.updated_at === 'string' ? { updated_at: remote.updated_at } : {}),
            state: typeof remote.state === 'string' ? remote.state : null,
          });
          const strippedDesc = typeof remote.description_html === 'string' ? stripHtmlTags(remote.description_html) : '';
          existingByWorkId.set(candidateId, {
            id: candidateId,
            title: String(remote.name ?? candidateId).trim() || candidateId,
            revision: 1,
            state: 'ready',
            dependencies: [],
            evidence: [],
            accepted: false,
            meta: {
              ...(strippedDesc ? { description: strippedDesc } : {}),
              acceptance_criteria: ['完成该工作项并通过 Leader 验收'],
              assignment_mode: 'auto',
            },
          });
        }

        // Pull `blocked_by` relations & edited titles for all live issues
        const updatedBusiness: WorkItemProjection[] = [];
        const includedWorkIds = new Set<string>();
        for (const remote of remoteIssues.value) {
          const wid = issueToWork[remote.id];
          if (!wid) continue;
          const prior = existingByWorkId.get(wid)!;
          // Terminal (`superseded` / `cancelled`) workitems must never be resurrected when confirming a revised plan!
          if (prior.state === 'superseded' || prior.state === 'cancelled') {
            updatedBusiness.push(prior);
            includedWorkIds.add(wid);
            continue;
          }
          const relRes = await service.pm.native.listIssueRelations(planeProjectId, remote.id);
          const nextDeps =
            relRes.status === 'confirmed'
              ? [...new Set(relRes.value.blocked_by.map(issueId => issueToWork[issueId]).filter((x): x is string => Boolean(x && x !== wid)))]
              : prior.dependencies;
          // If this workitem's `relations` sync task has not landed in Plane yet (`pendingRelWorkIds.has(wid)`),
          // keep its planned `prior.dependencies` instead of treating Plane's empty `blocked_by` as a user deletion!
          const preservedPriorDeps = pendingRelWorkIds.has(wid)
            ? prior.dependencies.filter(dep => dep !== wid && existingByWorkId.has(dep))
            : prior.dependencies.filter(
                dep => !mappedWorkIds.has(dep) && !Object.values(issueToWork).includes(dep) && existingByWorkId.has(dep),
              );
          const mergedDeps = [...new Set([...nextDeps, ...preservedPriorDeps])];
          const nextTitle = String(remote.name ?? prior.title).trim() || prior.title;
          const nextState = prior.accepted
            ? 'done'
            : prior.state === 'paused' || prior.state === 'in_progress' || prior.state === 'awaiting_leader_review'
              ? prior.state
              : mergedDeps.every(dep => existingByWorkId.get(dep)?.accepted)
                ? 'ready'
                : 'proposed';
          updatedBusiness.push({
            ...prior,
            title: nextTitle,
            dependencies: mergedDeps,
            state: nextState,
          });
          includedWorkIds.add(wid);
        }

        // Any previously mapped issue deleted from Plane before execution is marked superseded
        for (const [wid, mapped] of Object.entries(mappings.workitemToIssue)) {
          if (!liveRemoteIds.has(mapped.id) && !includedWorkIds.has(wid)) {
            const old = existingByWorkId.get(wid);
            if (old && !old.accepted) {
              updatedBusiness.push({ ...old, state: 'superseded', revision: old.revision + 1 });
            } else if (old) {
              updatedBusiness.push(old);
            }
            includedWorkIds.add(wid);
          }
        }

        // Preserve any local planned workitem that has never been synced/mapped to Plane yet (lagging mirror, NOT user deletion!)
        for (const w of business) {
          if (!includedWorkIds.has(w.id) && !mappedWorkIds.has(w.id)) {
            updatedBusiness.push(w);
            includedWorkIds.add(w.id);
          }
        }
        business = updatedBusiness;
      }
    }
  }

  // Validate DAG acyclicity on active business items before committing
  const activeBusiness = business.filter(w => w.state !== 'superseded' && w.state !== 'cancelled');
  validateDag(Object.fromEntries(activeBusiness.map(w => [w.id, w.dependencies])));

  // Normalize initial states (`ready` if 0 unaccepted deps, else `proposed`), preserving paused/in-flight/terminal items
  const acceptedIds = new Set(activeBusiness.filter(w => w.accepted).map(w => w.id));
  const normalizedWorkitems: WorkItemProjection[] = [
    ...business.map(w => {
      if (
        w.accepted ||
        w.state === 'superseded' ||
        w.state === 'cancelled' ||
        w.state === 'paused' ||
        w.state === 'in_progress' ||
        w.state === 'awaiting_leader_review'
      ) {
        return w;
      }
      const depsReady = w.dependencies.every(d => acceptedIds.has(d));
      return { ...w, state: depsReady ? 'ready' : 'proposed' };
    }),
    ...reserved,
  ];

  const nextConfirmedRev = Number(data.plan_revision ?? 1) + 1;
  const revCmd = await service.submit(
    fullActor,
    projectId,
    {
      kind: 'RevisePlan',
      payload: {
        workitems: normalizedWorkitems,
        plan_confirmed_revision: nextConfirmedRev,
        // The gate is bound to the shape of the plan, so a later re-plan cannot run unapproved.
        plan_confirmed_digest: businessPlanDigest(normalizedWorkitems),
      },
    },
    `confirm-plan-revise:${projectId}:${data.plan_revision}:${idempotencyKey}`,
  );
  const revStatus = await awaitCommandSettled(service, a.tenant, String(revCmd.id), 'plan-confirm');
  requireRule(revStatus === 'confirmed', 'plan_confirm_revise_failed');

  const updatedProj = (await service.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [a.tenant, projectId])).rows[0]!.data as ProjectProjection;
  const polRow = (await service.db.query('SELECT version FROM policy_projections WHERE tenant_id=$1 AND scope=$2', [a.tenant, projectId])).rows[0];
  const polVersion = Number(polRow?.version ?? 1);

  // Record explicit user approval for audit trail, then switch project policy to `full_access` so downstream DAG transitions execute smoothly!
  const approvalId = `plan-confirm-${createHash('sha256').update(`${projectId}:${updatedProj.plan_digest}`).digest('hex').slice(0, 24)}`;
  const approval: Approval = {
    id: approvalId,
    decision: 'approved',
    actorType: 'user',
    authorizedApprover: true,
    planDigest: updatedProj.plan_digest,
    policyVersion: polVersion,
    expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
    actions: ['execute'],
    targets: ['*'],
  };
  await service.approve(fullActor, projectId, approval, `plan-confirm-approval:${projectId}:${updatedProj.plan_digest}`).catch(() => {});
  const latestPol = (await service.db.query('SELECT version, epoch, barrier FROM policy_projections WHERE tenant_id=$1 AND scope=$2', [a.tenant, projectId])).rows[0];
  await service.setPolicy(
    fullActor,
    projectId,
    'full_access',
    Number(latestPol?.version ?? polVersion),
    `plan-confirm-unlock:${projectId}:${updatedProj.plan_revision}`,
    latestPol?.barrier ? { liftBarrier: true, expectedEpoch: Number(latestPol.epoch ?? 1) } : undefined,
  );

  await service.db.transaction(c =>
    appendEvent(c, a, projectId, 'plan.confirmed', {
      plan_revision: updatedProj.plan_revision,
      plan_digest: updatedProj.plan_digest,
      workitem_count: activeBusiness.length,
      reconciled_from_plane: reconciledFromPlane,
    }),
  );

  // Immediately kick off the first dispatch wave so the user sees Workers start right away!
  const dispatchActor: Actor = { tenant: a.tenant, id: 'ready-dispatch', role: 'operator', projects: [projectId], canApprove: false };
  const dispatched = await dispatchReadySet(service, { tenant: a.tenant, actor: 'ready-dispatch', correlation: id() }, dispatchActor, {
    project_id: projectId,
    owner: 'plan-confirm',
  });

  if (service.pm instanceof PlanePmAdapter) {
    await service.pm.flush(200, { targetProjectId: projectId, perProjectCap: 200 }).catch(() => {});
  }

  const confirmed = {
    project_id: projectId,
    plan_revision: updatedProj.plan_revision,
    plan_digest: updatedProj.plan_digest,
    workitem_count: activeBusiness.length,
    dispatched_count: dispatched.dispatched.length,
    reconciled_from_plane: reconciledFromPlane,
  };
  // Post-confirmation listeners (handoff closure) must never fail the confirmation that already committed.
  for (const hook of [...planConfirmedHooks]) {
    await hook(service, a.tenant, projectId, confirmed).catch(err => console.error('plan confirmed hook failed:', err));
  }
  return confirmed;
}

/**
 * Re-locks the Plan Confirmation Gate (`request_approval`) and sends user feedback to Leader to produce a revised plan.
 */
export async function requestProjectReplan(
  service: HarnessService,
  actor: Actor,
  projectId: string,
  feedback: string,
  idempotencyKey: string,
): Promise<{ project_id: string; command_id: string }> {
  const a = audit(actor);
  const fullActor: Actor = { ...actor, projects: ['*'], canApprove: true };
  const projRow = (await service.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [a.tenant, projectId])).rows[0];
  requireRule(projRow?.data, 'project_not_found');
  const data = projRow!.data as ProjectProjection;

  // Reset `plan_confirmed_revision = 0` and re-gate policy at `request_approval`
  if (Number(data.plan_confirmed_revision ?? 0) > 0) {
    const revCmd = await service.submit(
      fullActor,
      projectId,
      { kind: 'RevisePlan', payload: { workitems: data.workitems, plan_confirmed_revision: 0, plan_confirmed_digest: '' } },
      `replan-reset-gate:${projectId}:${idempotencyKey}`,
    );
    await awaitCommandSettled(service, a.tenant, String(revCmd.id), 'replan');
  }
  const polRow = (await service.db.query('SELECT version, mode FROM policy_projections WHERE tenant_id=$1 AND scope=$2', [a.tenant, projectId])).rows[0];
  if (polRow && polRow.mode !== 'request_approval') {
    await service.setPolicy(fullActor, projectId, 'request_approval', Number(polRow.version), `replan-policy:${projectId}:${idempotencyKey}`);
  }

  const msgCmd = await service.submit(
    fullActor,
    projectId,
    { kind: 'Message', payload: { text: `【用户规划调整要求】\n${feedback.trim()}` } },
    `replan-msg:${projectId}:${idempotencyKey}`,
  );
  await awaitCommandSettled(service, a.tenant, String(msgCmd.id), 'replan');
  await service.db.transaction(c =>
    appendEvent(c, a, projectId, 'leader_user_message', {
      command_id: String(msgCmd.id),
      text: feedback.trim(),
      intent: 'replan',
    }),
  );
  return { project_id: projectId, command_id: String(msgCmd.id) };
}

export interface LeaderDialoguePlanItem {
  id: string;
  title: string;
  depends_on: string[];
  acceptance_criteria: string[];
  preferred_member_id?: string | null;
  assignment_mode?: string | null;
}

export interface LeaderDialoguePlanSummary {
  plan_revision: number;
  workitem_count: number;
  rationale: string;
  changed: boolean;
  workitems: LeaderDialoguePlanItem[];
}

export interface LeaderDialogueTurn {
  id: string;
  role: 'user' | 'leader' | 'system';
  text: string;
  mode?: string | null;
  questions?: string[];
  suggested_defaults?: string | null;
  workitem_count?: number | null;
  plan_revision?: number | null;
  plan?: LeaderDialoguePlanSummary | null;
  recovery_decisions?: { workitem_id: string; action: string; reason: string }[];
  delivery?: { title: string; summary: string } | null;
  attempt_id?: string | null;
  at: string;
}

export async function listProjectLeaderMessages(
  db: Database,
  tenant: string,
  projectId: string,
): Promise<{
  project_id: string;
  project_brief: { name: string; description: string; input_files: string[] };
  awaiting_clarification: boolean;
  awaiting_confirmation: boolean;
  paused: boolean;
  items: LeaderDialogueTurn[];
}> {
  const projRow = (await db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0];
  requireRule(projRow?.data, 'project_not_found');
  const data = projRow!.data as ProjectProjection;
  const polRow = (await db.query('SELECT barrier FROM policy_projections WHERE tenant_id=$1 AND scope=$2', [tenant, projectId])).rows[0];
  const paused = Boolean(polRow?.barrier);

  const liveWiById = new Map((data.workitems ?? []).map(w => [w.id, w]));
  const inputFiles = (data.assets ?? []).map(a => a.name).filter(Boolean);

  const rows = (
    await db.query(
      `SELECT seq, kind, data, created_at FROM project_events
       WHERE tenant_id=$1 AND project_id=$2
         AND kind IN (
           'leader_user_message',
           'leader.replied',
           'plan.recorded',
           'leader_failure_recovery_applied',
           'project_delivery_published',
           'project.paused',
           'project.resumed'
         )
       ORDER BY seq ASC
       LIMIT 300`,
      [tenant, projectId],
    )
  ).rows;

  const items: LeaderDialogueTurn[] = [];
  const leaderTurnIdxByAttempt = new Map<string, number>();

  for (const r of rows) {
    const kind = String(r.kind);
    const d = (r.data && typeof r.data === 'object' ? r.data : {}) as Record<string, unknown>;
    const at = new Date(String(r.created_at)).toISOString();

    if (kind === 'leader_user_message' && typeof d.text === 'string' && d.text.trim()) {
      items.push({
        id: `usr-${r.seq}`,
        role: 'user',
        text: d.text.trim(),
        mode: typeof d.intent === 'string' ? d.intent : 'chat',
        at,
      });
    } else if (kind === 'leader.replied' && typeof d.message === 'string' && d.message.trim()) {
      const qs = Array.isArray(d.questions) ? d.questions.map(String).filter(Boolean) : [];
      const aid = typeof d.attempt_id === 'string' ? d.attempt_id : null;
      const replyMode = typeof d.mode === 'string' ? d.mode : 'discussion';
      const existingIdx = aid ? leaderTurnIdxByAttempt.get(aid) : undefined;
      if (existingIdx !== undefined && items[existingIdx]) {
        const prev = items[existingIdx]!;
        items[existingIdx] = {
          ...prev,
          text: d.message.trim(),
          mode: replyMode,
          questions: qs,
          suggested_defaults: typeof d.suggested_defaults === 'string' ? d.suggested_defaults : prev.suggested_defaults ?? null,
        };
      } else {
        const idx = items.length;
        items.push({
          id: `ldr-${r.seq}`,
          role: 'leader',
          text: d.message.trim(),
          mode: replyMode,
          questions: qs,
          suggested_defaults: typeof d.suggested_defaults === 'string' ? d.suggested_defaults : null,
          attempt_id: aid,
          at,
        });
        if (aid) leaderTurnIdxByAttempt.set(aid, idx);
      }
    } else if (kind === 'plan.recorded') {
      const plannedCnt =
        typeof d.planned_workitem_count === 'number'
          ? d.planned_workitem_count
          : Array.isArray(d.workitems)
            ? d.workitems.length
            : Number(d.workitem_count ?? 0);
      const rat = typeof d.rationale === 'string' ? d.rationale.trim() : '';
      const planRev = Number(d.plan_revision ?? 0);
      const aid = typeof d.source_attempt_id === 'string' ? d.source_attempt_id : null;
      const rawWis = Array.isArray(d.workitems) ? d.workitems : [];
      const planItems: LeaderDialoguePlanItem[] = rawWis.map((raw, idx) => {
        const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
        const wid = typeof obj.id === 'string' && obj.id ? obj.id : `wi-${idx + 1}`;
        const liveMatch = liveWiById.get(wid);
        return {
          id: wid,
          title: typeof obj.title === 'string' ? obj.title : liveMatch?.title ?? wid,
          depends_on: Array.isArray(obj.depends_on) ? obj.depends_on.map(String).filter(Boolean) : [],
          acceptance_criteria: Array.isArray(obj.acceptance_criteria) ? obj.acceptance_criteria.map(String).filter(Boolean) : [],
          preferred_member_id: liveMatch?.meta?.preferred_member_id ?? null,
          assignment_mode: liveMatch?.meta?.assignment_mode ?? null,
        };
      });
      const planObj: LeaderDialoguePlanSummary = {
        plan_revision: planRev,
        workitem_count: plannedCnt || planItems.length,
        rationale: rat,
        changed: d.changed !== false,
        workitems: planItems,
      };

      const existingIdx = aid ? leaderTurnIdxByAttempt.get(aid) : undefined;
      if (existingIdx !== undefined && items[existingIdx]) {
        const prev = items[existingIdx]!;
        items[existingIdx] = {
          ...prev,
          workitem_count: planObj.workitem_count,
          plan_revision: planRev,
          plan: planObj,
          at,
        };
      } else {
        const idx = items.length;
        items.push({
          id: `pln-${r.seq}`,
          role: 'leader',
          text: rat || `已完成项目拆解并生成 ${planObj.workitem_count} 个结构化工作项。`,
          mode: 'plan_proposed',
          workitem_count: planObj.workitem_count,
          plan_revision: planRev,
          plan: planObj,
          attempt_id: aid,
          at,
        });
        if (aid) leaderTurnIdxByAttempt.set(aid, idx);
      }
    } else if (kind === 'leader_failure_recovery_applied') {
      const aid = typeof d.attempt_id === 'string' ? d.attempt_id : null;
      const rawDecs = Array.isArray(d.decisions) ? d.decisions : [];
      const decs = rawDecs.map(x => {
        const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
        return {
          workitem_id: String(o.workitem_id ?? ''),
          action: String(o.action ?? 'retry_same_worker'),
          reason: String(o.reason ?? ''),
        };
      });
      const existingIdx = aid ? leaderTurnIdxByAttempt.get(aid) : undefined;
      if (existingIdx !== undefined && items[existingIdx]) {
        items[existingIdx] = { ...items[existingIdx]!, recovery_decisions: decs };
      } else if (decs.length > 0) {
        const idx = items.length;
        items.push({
          id: `rec-${r.seq}`,
          role: 'leader',
          text: decs.map(dc => `针对「${liveWiById.get(dc.workitem_id)?.title ?? dc.workitem_id}」：${dc.reason}`).join('\n'),
          mode: 'failure_recovery',
          recovery_decisions: decs,
          attempt_id: aid,
          at,
        });
        if (aid) leaderTurnIdxByAttempt.set(aid, idx);
      }
    } else if (kind === 'project_delivery_published') {
      const aid = typeof d.attempt_id === 'string' ? d.attempt_id : null;
      const title = typeof d.title === 'string' ? d.title : '项目交付报告';
      const summary = typeof d.summary === 'string' ? d.summary : '已完成全部工作项汇总并发布正式交付报告。';
      const existingIdx = aid ? leaderTurnIdxByAttempt.get(aid) : undefined;
      if (existingIdx !== undefined && items[existingIdx]) {
        items[existingIdx] = { ...items[existingIdx]!, delivery: { title, summary } };
      } else {
        const idx = items.length;
        items.push({
          id: `dlv-${r.seq}`,
          role: 'leader',
          text: summary,
          mode: 'delivery_published',
          delivery: { title, summary },
          attempt_id: aid,
          at,
        });
        if (aid) leaderTurnIdxByAttempt.set(aid, idx);
      }
    } else if (kind === 'project.paused') {
      items.push({
        id: `sys-${r.seq}`,
        role: 'system',
        text: '⏸ 项目执行已暂停（正在运行的沙箱草稿已保留）',
        mode: 'paused',
        at,
      });
    } else if (kind === 'project.resumed') {
      items.push({
        id: `sys-${r.seq}`,
        role: 'system',
        text: '▶ 项目执行已恢复',
        mode: 'resumed',
        at,
      });
    }
  }

  const businessItems = (data.workitems ?? []).filter(
    w => !isReservedSystemWorkitem(w.id) && w.state !== 'superseded' && w.state !== 'cancelled',
  );
  const lastDialogueTurn = [...items].reverse().find(t => t.role !== 'system');
  const awaitingClarification =
    data.lifecycle === 'active' &&
    businessItems.length === 0 &&
    Boolean(lastDialogueTurn && lastDialogueTurn.role === 'leader' && lastDialogueTurn.mode === 'clarifying' && !lastDialogueTurn.plan);
  const confirmedDigest = typeof data.plan_confirmed_digest === 'string' ? data.plan_confirmed_digest : '';
  const awaitingConfirmation =
    data.lifecycle === 'active' &&
    businessItems.length > 0 &&
    (confirmedDigest
      ? confirmedDigest !== businessPlanDigest(data.workitems)
      : Number(data.plan_confirmed_revision ?? 0) < Number(data.plan_revision ?? 0));

  return {
    project_id: projectId,
    project_brief: {
      name: String(data.name ?? projectId),
      description: String(data.description ?? ''),
      input_files: inputFiles,
    },
    awaiting_clarification: awaitingClarification,
    awaiting_confirmation: awaitingConfirmation,
    paused,
    items,
  };
}

/**
 * Sends a conversational message from the user directly to the Team Leader without prematurely wiping
 * or locking the live execution plan. If Leader subsequently calls `propose_plan` and changes workitems,
 * `businessPlanDigest` automatically opens the confirmation gate (`confirm_before_dispatch`).
 */
export async function sendProjectLeaderMessage(
  service: HarnessService,
  actor: Actor,
  projectId: string,
  text: string,
  idempotencyKey: string,
  options: { handoffId?: string | null } = {},
): Promise<{ project_id: string; command_id: string }> {
  const a = audit(actor);
  const fullActor: Actor = { ...actor, projects: ['*'], canApprove: true };
  const projRow = (await service.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [a.tenant, projectId])).rows[0];
  requireRule(projRow?.data, 'project_not_found');
  const cleanText = text.trim();
  requireRule(cleanText.length > 0, 'message_empty');

  // `handoff_id` tags the mailbox entry so the reply returns to the originating conversation only.
  const msgCmd = await submitLeaderMessageCommand(
    service,
    fullActor,
    projectId,
    cleanText,
    `leader-chat:${projectId}:${idempotencyKey}`,
    options.handoffId ?? null,
  );
  await awaitCommandSettled(service, a.tenant, String(msgCmd.id), 'leader-chat');
  await service.db.transaction(c =>
    appendEvent(c, a, projectId, 'leader_user_message', {
      command_id: String(msgCmd.id),
      text: cleanText,
      intent: 'chat',
    }),
  );
  // Proactively kick Leader activation tick so user sees Leader start responding immediately!
  await service.tickLeaderAttempts('leader-chat-trigger').catch(() => {});
  return { project_id: projectId, command_id: String(msgCmd.id) };
}

async function interruptLiveMemberAttempts(
  service: HarnessService,
  tenant: string,
  projectId: string,
  filterWorkitemId?: string,
): Promise<{ workitemId: string; attemptId: string }[]> {
  const stopped: { workitemId: string; attemptId: string }[] = [];
  await service.db.transaction(async c => {
    const rows = (
      await c.query(
        `SELECT a.id AS attempt_id, b.id AS binding_id, b.generation AS binding_generation, b.workitem_id
         FROM attempts a
         JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
         WHERE a.tenant_id=$1 AND b.project_id=$2 AND b.role='member'
           AND ($3::text IS NULL OR b.workitem_id=$3)
           AND (a.writable OR b.state<>'released')`,
        [tenant, projectId, filterWorkitemId ?? null],
      )
    ).rows;

    for (const r of rows) {
      const wid = String(r.workitem_id);
      const aid = String(r.attempt_id);
      const bid = String(r.binding_id);
      const bgen = Number(r.binding_generation);
      await lockScope(c, tenant, `binding:${bid}`);
      await c.query(
        "UPDATE execution_leases SET state='expired', deadline=clock_timestamp() WHERE tenant_id=$1 AND attempt_id=$2 AND state IN ('queued','active')",
        [tenant, aid],
      );
      await c.query(
        `UPDATE attempts
         SET phase = CASE WHEN writable THEN 'cancelled' ELSE phase END,
             writable = false,
             recovery_cursor = COALESCE(recovery_cursor, '{}'::jsonb) || '{"user_stopped":true}'::jsonb,
             revision = revision + 1
         WHERE tenant_id=$1 AND id=$2`,
        [tenant, aid],
      );
      await c.query(
        "UPDATE bindings SET state='released', revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND generation=$3 AND state<>'released'",
        [tenant, bid, bgen],
      );
      if (!isReservedSystemWorkitem(wid)) {
        stopped.push({ workitemId: wid, attemptId: aid });
      }
    }
  });
  return stopped;
}

export async function pauseProjectExecution(
  service: HarnessService,
  actor: Actor,
  projectId: string,
  reason: string | undefined,
  idempotencyKey: string,
): Promise<{ project_id: string; paused: true; stopped_attempts: number }> {
  const a = audit(actor);
  const fullActor: Actor = { ...actor, projects: ['*'], canApprove: true };
  const projRow = (await service.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [a.tenant, projectId])).rows[0];
  requireRule(projRow?.data, 'project_not_found');
  const data = projRow!.data as ProjectProjection;

  // 1. Freeze project policy barrier so no new attempts can be dispatched or claimed
  await service.revoke(fullActor, projectId, `pause-project-barrier:${projectId}:${idempotencyKey}`);

  // 2. Interrupt any live member attempts cleanly and record their sandbox draft layer for seamless resume
  const stopped = await interruptLiveMemberAttempts(service, a.tenant, projectId);
  const stoppedByWid = new Map(stopped.map(s => [s.workitemId, s.attemptId]));

  if (stoppedByWid.size > 0) {
    const nextWorkitems = (data.workitems ?? []).map(w => {
      const stoppedAid = stoppedByWid.get(w.id);
      if (!stoppedAid || w.accepted || w.state === 'done' || w.state === 'cancelled' || w.state === 'superseded') {
        return w;
      }
      return {
        ...w,
        state: 'ready',
        revision: w.revision + 1,
        meta: {
          ...(w.meta ?? {}),
          preserve_drafts: true,
          carry_over_attempt_id: stoppedAid,
        },
      };
    });
    const revCmd = await service.submit(
      fullActor,
      projectId,
      {
        kind: 'RevisePlan',
        payload: {
          workitems: nextWorkitems,
          ...(data.plan_confirmed_digest ? { plan_confirmed_digest: data.plan_confirmed_digest } : {}),
          ...(data.plan_confirmed_revision !== undefined ? { plan_confirmed_revision: data.plan_confirmed_revision } : {}),
        },
      },
      `pause-project-workitems:${projectId}:${idempotencyKey}`,
    );
    await awaitCommandSettled(service, a.tenant, String(revCmd.id), 'project-pause');
  }

  await service.db.transaction(c =>
    appendEvent(c, a, projectId, 'project.paused', {
      stopped_attempts: stopped.length,
      ...(reason ? { reason } : {}),
    }),
  );

  return { project_id: projectId, paused: true, stopped_attempts: stopped.length };
}

export async function resumeProjectExecution(
  service: HarnessService,
  actor: Actor,
  projectId: string,
  idempotencyKey: string,
): Promise<{ project_id: string; paused: false; dispatched_count: number }> {
  const a = audit(actor);
  const fullActor: Actor = { ...actor, projects: ['*'], canApprove: true };
  const projRow = (await service.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [a.tenant, projectId])).rows[0];
  requireRule(projRow?.data, 'project_not_found');
  const data = projRow!.data as ProjectProjection;

  const polRow = (
    await service.db.query('SELECT mode, version, epoch, barrier FROM policy_projections WHERE tenant_id=$1 AND scope=$2', [
      a.tenant,
      projectId,
    ])
  ).rows[0];
  const awaitingConfirm =
    (typeof data.plan_confirmed_digest === 'string' && data.plan_confirmed_digest !== '')
      ? data.plan_confirmed_digest !== businessPlanDigest(data.workitems)
      : Number(data.plan_confirmed_revision ?? 0) === 0;
  const targetMode: 'request_approval' | 'full_access' = awaitingConfirm ? 'request_approval' : 'full_access';

  if (polRow) {
    await service.setPolicy(
      fullActor,
      projectId,
      targetMode,
      Number(polRow.version),
      `resume-project-policy:${projectId}:${idempotencyKey}`,
      polRow.barrier ? { liftBarrier: true, expectedEpoch: Number(polRow.epoch) } : undefined,
    );
  }

  await service.db.transaction(c =>
    appendEvent(c, a, projectId, 'project.resumed', {
      mode: targetMode,
    }),
  );

  let dispatchedCount = 0;
  if (!awaitingConfirm) {
    const dispatchActor: Actor = { tenant: a.tenant, id: 'ready-dispatch', role: 'operator', projects: [projectId], canApprove: false };
    const dispatched = await dispatchReadySet(service, { tenant: a.tenant, actor: 'ready-dispatch', correlation: id() }, dispatchActor, {
      project_id: projectId,
      owner: 'project-resume',
    });
    dispatchedCount = dispatched.dispatched.length;
  }

  return { project_id: projectId, paused: false, dispatched_count: dispatchedCount };
}

export async function pauseSingleWorkitem(
  service: HarnessService,
  actor: Actor,
  projectId: string,
  workitemId: string,
  idempotencyKey: string,
): Promise<{ project_id: string; workitem_id: string; state: 'paused'; stopped_attempts: number }> {
  const a = audit(actor);
  const fullActor: Actor = { ...actor, projects: ['*'], canApprove: true };
  const projRow = (await service.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [a.tenant, projectId])).rows[0];
  requireRule(projRow?.data, 'project_not_found');
  const data = projRow!.data as ProjectProjection;
  const target = (data.workitems ?? []).find(w => w.id === workitemId);
  requireRule(target && !isReservedSystemWorkitem(workitemId), 'workitem_not_found');
  requireRule(!target!.accepted && target!.state !== 'done', 'workitem_already_accepted');

  const stopped = await interruptLiveMemberAttempts(service, a.tenant, projectId, workitemId);
  const latestStoppedAid = stopped.at(-1)?.attemptId ?? target!.meta?.carry_over_attempt_id ?? null;

  const nextWorkitems = (data.workitems ?? []).map(w =>
    w.id === workitemId
      ? {
          ...w,
          state: 'paused',
          revision: w.revision + 1,
          meta: {
            ...(w.meta ?? {}),
            user_paused: true,
            ...(latestStoppedAid ? { preserve_drafts: true, carry_over_attempt_id: latestStoppedAid } : {}),
          },
        }
      : w,
  );

  const revCmd = await service.submit(
    fullActor,
    projectId,
    {
      kind: 'RevisePlan',
      payload: {
        workitems: nextWorkitems,
        ...(data.plan_confirmed_digest ? { plan_confirmed_digest: data.plan_confirmed_digest } : {}),
        ...(data.plan_confirmed_revision !== undefined ? { plan_confirmed_revision: data.plan_confirmed_revision } : {}),
      },
    },
    `pause-workitem:${projectId}:${workitemId}:${idempotencyKey}`,
  );
  await awaitCommandSettled(service, a.tenant, String(revCmd.id), 'workitem-pause');

  await service.db.transaction(c =>
    appendEvent(c, a, projectId, 'workitem.paused', {
      workitem_id: workitemId,
      stopped_attempts: stopped.length,
    }),
  );

  return { project_id: projectId, workitem_id: workitemId, state: 'paused', stopped_attempts: stopped.length };
}

export async function resumeSingleWorkitem(
  service: HarnessService,
  actor: Actor,
  projectId: string,
  workitemId: string,
  idempotencyKey: string,
): Promise<{ project_id: string; workitem_id: string; state: string; dispatched: boolean }> {
  const a = audit(actor);
  const fullActor: Actor = { ...actor, projects: ['*'], canApprove: true };
  const projRow = (await service.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [a.tenant, projectId])).rows[0];
  requireRule(projRow?.data, 'project_not_found');
  const data = projRow!.data as ProjectProjection;
  const target = (data.workitems ?? []).find(w => w.id === workitemId);
  requireRule(target && !isReservedSystemWorkitem(workitemId), 'workitem_not_found');

  const depsAccepted = (target!.dependencies ?? []).every(
    dep => (data.workitems ?? []).find(w => w.id === dep)?.accepted === true,
  );
  const nextState = depsAccepted ? 'ready' : 'proposed';

  const nextWorkitems = (data.workitems ?? []).map(w =>
    w.id === workitemId
      ? {
          ...w,
          state: nextState,
          revision: w.revision + 1,
          meta: {
            ...(w.meta ?? {}),
            user_paused: false,
          },
        }
      : w,
  );

  const revCmd = await service.submit(
    fullActor,
    projectId,
    {
      kind: 'RevisePlan',
      payload: {
        workitems: nextWorkitems,
        ...(data.plan_confirmed_digest ? { plan_confirmed_digest: data.plan_confirmed_digest } : {}),
        ...(data.plan_confirmed_revision !== undefined ? { plan_confirmed_revision: data.plan_confirmed_revision } : {}),
      },
    },
    `resume-workitem:${projectId}:${workitemId}:${idempotencyKey}`,
  );
  await awaitCommandSettled(service, a.tenant, String(revCmd.id), 'workitem-resume');

  await service.db.transaction(c =>
    appendEvent(c, a, projectId, 'workitem.resumed', {
      workitem_id: workitemId,
      state: nextState,
    }),
  );

  let wasDispatched = false;
  const polRow = (await service.db.query('SELECT barrier FROM policy_projections WHERE tenant_id=$1 AND scope=$2', [a.tenant, projectId])).rows[0];
  if (!polRow?.barrier && nextState === 'ready') {
    const dispatchActor: Actor = { tenant: a.tenant, id: 'ready-dispatch', role: 'operator', projects: [projectId], canApprove: false };
    const dispatched = await dispatchReadySet(service, { tenant: a.tenant, actor: 'ready-dispatch', correlation: id() }, dispatchActor, {
      project_id: projectId,
      owner: 'workitem-resume',
    }).catch(() => null);
    wasDispatched = Boolean(dispatched?.dispatched.some(d => d.workitem_id === workitemId));
  }

  return { project_id: projectId, workitem_id: workitemId, state: nextState, dispatched: wasDispatched };
}

const actorSchema = z.object({
  tenant: z.string().min(1),
  id: z.string().min(1),
  role: z.enum(['user', 'operator']),
  projects: z.array(z.string()),
  canApprove: z.boolean(),
  canCreateProjects: z.boolean().optional(),
});

function handleIntakeError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ZodError) {
    return reply.code(400).send({ error: 'invalid_request', issues: error.issues.map(i => ({ path: i.path, message: i.message })) });
  }
  if (error instanceof DomainError) {
    const status = /not_found/.test(error.code) ? 404 : /forbidden/.test(error.code) ? 403 : 409;
    return reply.code(status).send({ error: error.code, message: error.message });
  }
  throw error;
}

export type SideChatModelRunner = (input: {
  systemPrompt: string;
  turns: { role: 'user' | 'assistant'; text: string }[];
}) => Promise<string>;

/**
 * Pure read-only, zero-persistence ephemeral forked Q&A over a live or settled session.
 * Reads project snapshot + recent attempt stream events + VFS workspace file listing without writing
 * any database row, command, mailbox entry or snapshot mutation.
 */
export async function answerEphemeralSideChat(
  service: HarnessService,
  tenant: string,
  projectId: string,
  input: {
    question: string;
    workitem_id?: string | undefined;
    attempt_id?: string | undefined;
    history?: { role: 'user' | 'assistant'; text: string }[] | undefined;
  },
  modelRunner?: SideChatModelRunner,
): Promise<Record<string, unknown>> {
  const projRow = (
    await service.db.query(
      'SELECT data, observed_at, stale_reason FROM project_projections WHERE tenant_id=$1 AND id=$2',
      [tenant, projectId],
    )
  ).rows[0];
  requireRule(projRow?.data, 'project_not_found');
  const data = projRow!.data as ProjectProjection;
  const sourceObservedAt = new Date(String(projRow!.observed_at)).toISOString();
  const staleReason =
    (projRow!.stale_reason as string | null) ??
    (Date.now() - new Date(String(projRow!.observed_at)).getTime() > service.policyFreshnessMs
      ? 'source_observation_expired'
      : null);

  const workitem = input.workitem_id ? (data.workitems ?? []).find(item => item.id === input.workitem_id) : undefined;
  if (input.workitem_id && !workitem) throw new DomainError('workitem_not_found');

  const attemptRows = (
    await service.db.query(
      `SELECT a.id, a.phase, a.writable, a.created_at, a.snapshot_generation,
              b.workitem_id, b.role, b.member_id
       FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       WHERE a.tenant_id=$1 AND b.project_id=$2
       ORDER BY a.created_at DESC`,
      [tenant, projectId],
    )
  ).rows;

  let selected: typeof attemptRows[number] | undefined;
  if (input.attempt_id) {
    selected = attemptRows.find(r => String(r.id) === input.attempt_id);
    requireRule(Boolean(selected), 'attempt_not_found');
    if (input.workitem_id) {
      const rawWid = String(selected!.workitem_id);
      const cleanWid =
        rawWid.startsWith('__reflect__:') || rawWid.startsWith('__fail_reflect__:')
          ? rawWid.split(':')[1] ?? rawWid
          : rawWid;
      if (cleanWid !== input.workitem_id && rawWid !== input.workitem_id) {
        throw new DomainError('attempt_not_found');
      }
    }
  } else {
    selected = attemptRows.find(r => {
      if (!input.workitem_id) return true;
      const rawWid = String(r.workitem_id);
      return rawWid === input.workitem_id || rawWid.startsWith(`__reflect__:${input.workitem_id}:`) || rawWid.startsWith(`__fail_reflect__:${input.workitem_id}:`);
    });
  }

  const resolvedWorkitemId =
    input.workitem_id ??
    (selected
      ? (() => {
          const rw = String(selected.workitem_id);
          return rw.startsWith('__reflect__:') || rw.startsWith('__fail_reflect__:') ? rw.split(':')[1] ?? rw : rw;
        })()
      : null);

  // Gather read-only execution context from recent `worker_events` & VFS diff (zero mutations!)
  let proseSnippets = '';
  let toolSummaryLines: string[] = [];
  let draftFileList: string[] = [];

  if (selected) {
    const aid = String(selected.id);
    const evRows = (
      await service.db.query(
        `SELECT kind, payload FROM worker_events
         WHERE tenant_id=$1 AND attempt_id=$2
         ORDER BY local_seq DESC
         LIMIT 120`,
        [tenant, aid],
      )
    ).rows.reverse();

    let textAcc = '';
    const tools: string[] = [];
    for (const ev of evRows) {
      const k = String(ev.kind);
      const p = (ev.payload && typeof ev.payload === 'object' ? ev.payload : {}) as Record<string, unknown>;
      if (k === 'assistant.text_delta' || k === 'token_delta') {
        textAcc += String(p.delta ?? p.text ?? '');
      } else if (k === 'tool.started') {
        tools.push(`${String(p.tool ?? 'tool')}(执行中)`);
      } else if (k === 'tool.finished') {
        const tName = String(p.tool ?? 'tool');
        const out = String(p.outcome ?? 'ok');
        const sum = typeof p.summary === 'string' ? p.summary.replace(/\s+/g, ' ').slice(0, 120) : '';
        tools.push(`${tName} -> ${out}${sum ? `: ${sum}` : ''}`);
      } else if (k === 'deliverable.submitted') {
        const files = Array.isArray(p.files)
          ? p.files.map(f => (f && typeof f === 'object' && 'path' in f ? String((f as { path: unknown }).path) : String(f)))
          : [];
        tools.push(`已提交成果文件: ${files.join(', ')}`);
      } else if (k === 'leader.replied' && typeof p.message === 'string') {
        textAcc += `\n${p.message}`;
      }
    }
    proseSnippets = textAcc.slice(-3500).trim();
    toolSummaryLines = tools.slice(-14);

    if (data.workspace_mode === 'sandbox_v1') {
      const diff = await service.vfs.diffAttemptLayer(aid).catch(() => null);
      if (diff) {
        draftFileList = [...diff.added, ...diff.modified].map(f => `${f.rel_path} (${f.byte_length}B)`);
      }
    }
  }

  const businessItems = (data.workitems ?? []).filter(
    w => !isReservedSystemWorkitem(w.id) && w.state !== 'superseded' && w.state !== 'cancelled',
  );
  const doneCount = businessItems.filter(w => w.accepted).length;

  let answer = '';
  if (modelRunner) {
    try {
      const sysLines = [
        '你是当前会话的「临时无痕旁路助手（Read-Only Ephemeral Fork）」。',
        '用户正在查看某个智能体会话的实时运行状态，临时拉出一个不保存任何历史、也绝不干扰正在执行任务的只读分支向你提问。',
        '请完全基于下方真实快照与执行轨迹，用简洁、直白、有条理的中文直接回答用户问题；不要编造不存在的文件或进度；若用户想修改任务或停止运行，回答完后温和提示可点下方「转交 Leader 调整任务」或顶栏暂停按钮。',
        '',
        `## 项目全景快照`,
        `- 项目名称：${data.name}`,
        `- 总体进度：已验收 ${doneCount} / 共 ${businessItems.length} 个工作项`,
        ...businessItems.slice(0, 15).map(w => `  - [${w.accepted ? '已验收' : w.state}] ${w.title}`),
      ];
      if (workitem) {
        sysLines.push('', `## 当前聚焦子任务`, `- 标题：${workitem.title}`, `- 状态：${workitem.accepted ? '已通过验收' : workitem.state}`);
        if (workitem.meta?.description) sysLines.push(`- 描述：${workitem.meta.description.slice(0, 800)}`);
      }
      if (selected) {
        sysLines.push(
          '',
          `## 当前聚焦会话（attempt=${String(selected.id).slice(0, 8)}，阶段=${String(selected.phase)}，运行中=${Boolean(selected.writable)}）`,
        );
        if (toolSummaryLines.length > 0) {
          sysLines.push(`- 最近工具操作轨迹：\n  ${toolSummaryLines.join('\n  ')}`);
        }
        if (draftFileList.length > 0) {
          sysLines.push(`- 当前沙箱工作目录已写入文件：${draftFileList.join('、')}`);
        }
        if (proseSnippets) {
          sysLines.push(`- 最近输出内容摘录：\n${proseSnippets}`);
        }
      }

      const priorTurns = (input.history ?? []).slice(-6).map(t => ({
        role: t.role,
        text: t.text.slice(0, 1500),
      }));
      const modelReply = await modelRunner({
        systemPrompt: sysLines.join('\n'),
        turns: [...priorTurns, { role: 'user', text: input.question }],
      });
      if (modelReply) answer = modelReply;
    } catch {
      /* graceful fallback to structured deterministic summary below */
    }
  }

  if (!answer) {
    const label = workitem ? `工作项「${workitem.title}」` : `项目「${data.name}」`;
    const parts = [
      `${label}当前执行阶段为 **${selected ? String(selected.phase) : '待启动'}**（项目总进度：已验收 ${doneCount} / 共 ${businessItems.length || data.workitems.length} 个工作项）。`,
    ];
    if (toolSummaryLines.length > 0) {
      parts.push(`最近操作步骤：${toolSummaryLines.slice(-4).join('；')}。`);
    }
    if (draftFileList.length > 0) {
      parts.push(`沙箱已生成文件：${draftFileList.join('、')}。`);
    }
    if (proseSnippets) {
      parts.push(`最新进展摘录：${proseSnippets.slice(-300)}`);
    }
    parts.push('（此侧聊仅读取快照，不会修改工作项邮箱或影响正在运行的任务。）');
    answer = parts.join('\n\n');
  }

  const nowIso = new Date().toISOString();
  return {
    read_only: true,
    ephemeral: true,
    context: {
      workitem_id: resolvedWorkitemId,
      attempt_id: selected ? String(selected.id) : null,
    },
    snapshot_generation: Number(selected?.snapshot_generation ?? 0),
    observed_at: String(selected?.created_at ? new Date(String(selected.created_at)).toISOString() : sourceObservedAt),
    stale: Boolean(staleReason),
    snapshot_at: nowIso,
    source_observed_at: sourceObservedAt,
    stale_reason: staleReason,
    answer,
    project_url: `/projects/${projectId}`,
  };
}

export function registerPlaneIntakeRoutes(
  app: FastifyInstance,
  service: HarnessService,
  resolveDelegatedActor: (request: FastifyRequest, actorBody: unknown) => Actor,
  resolveTenant: (request: FastifyRequest) => string,
  sideChatModelRunner?: SideChatModelRunner,
): void {
  const projectParams = z.object({ id: string }).strict();

  app.post('/internal/pm/plane-projects/intake', async (request, reply) => {
    try {
      const body = z
        .object({
          actor: actorSchema,
          idempotency_key: string,
          plane_project_id: string,
          name: z.string().min(1).max(500),
          identifier: z.string().max(40).optional(),
          description: z.string().max(32000).optional(),
          preferred_team_id: string.nullish(),
          auto_start_planning: z.boolean().optional(),
        })
        .strict()
        .parse(request.body);
      const actor = resolveDelegatedActor(request, body.actor);
      const result = await intakePlaneProject(service, actor, body, body.idempotency_key);
      return reply.code(result.idempotent_replay ? 200 : 201).send(result);
    } catch (error) {
      return handleIntakeError(reply, error);
    }
  });

  app.post('/internal/projects/:id/context-ready', async (request, reply) => {
    try {
      const { id: projectId } = projectParams.parse(request.params);
      const body = z
        .object({
          actor: actorSchema,
          idempotency_key: string,
          description: z.string().max(32000).optional(),
          note: z.string().max(4000).optional(),
        })
        .strict()
        .parse(request.body);
      const actor = resolveDelegatedActor(request, body.actor);
      return await markProjectContextReady(service, actor, projectId, body, body.idempotency_key);
    } catch (error) {
      return handleIntakeError(reply, error);
    }
  });

  app.post('/internal/projects/:id/plan/confirm', async (request, reply) => {
    try {
      const { id: projectId } = projectParams.parse(request.params);
      const body = z
        .object({
          actor: actorSchema,
          idempotency_key: string,
        })
        .strict()
        .parse(request.body);
      const actor = resolveDelegatedActor(request, body.actor);
      return await confirmProjectPlan(service, actor, projectId, body.idempotency_key);
    } catch (error) {
      return handleIntakeError(reply, error);
    }
  });

  app.get('/internal/projects/:id/pm/issue-links', async (request, reply) => {
    try {
      const { id: projectId } = projectParams.parse(request.params);
      const tenant = resolveTenant(request);
      if (service.pm instanceof PlanePmAdapter) {
        const mappings = await service.pm.projectIssueMappings(tenant, projectId);
        return {
          project_id: projectId,
          plane_project_id: mappings.planeProjectId,
          workitem_to_issue: Object.fromEntries(Object.entries(mappings.workitemToIssue).map(([wid, m]) => [wid, { plane_issue_id: m.id, sequence_id: m.sequence_id }])),
          issue_to_workitem: mappings.issueToWorkitem,
        };
      }
      return { project_id: projectId, plane_project_id: null, workitem_to_issue: {}, issue_to_workitem: {} };
    } catch (error) {
      return handleIntakeError(reply, error);
    }
  });

  app.post('/internal/projects/:id/plan/replan', async (request, reply) => {
    try {
      const { id: projectId } = projectParams.parse(request.params);
      const body = z
        .object({
          actor: actorSchema,
          idempotency_key: string,
          feedback: z.string().min(1).max(8000),
        })
        .strict()
        .parse(request.body);
      const actor = resolveDelegatedActor(request, body.actor);
      return await requestProjectReplan(service, actor, projectId, body.feedback, body.idempotency_key);
    } catch (error) {
      return handleIntakeError(reply, error);
    }
  });

  app.get('/internal/projects/:id/leader/messages', async (request, reply) => {
    try {
      const { id: projectId } = projectParams.parse(request.params);
      const tenant = resolveTenant(request);
      return await listProjectLeaderMessages(service.db, tenant, projectId);
    } catch (error) {
      return handleIntakeError(reply, error);
    }
  });

  app.post('/internal/projects/:id/leader/messages', async (request, reply) => {
    try {
      const { id: projectId } = projectParams.parse(request.params);
      const body = z
        .object({
          actor: actorSchema,
          idempotency_key: string,
          text: z.string().min(1).max(8000),
          // Optional handoff tag: the Leader reply returns to the conversation that owns the turn.
          handoff_id: string.nullish(),
        })
        .strict()
        .parse(request.body);
      const actor = resolveDelegatedActor(request, body.actor);
      return await sendProjectLeaderMessage(service, actor, projectId, body.text, body.idempotency_key, {
        handoffId: body.handoff_id ?? null,
      });
    } catch (error) {
      return handleIntakeError(reply, error);
    }
  });

  app.post('/internal/projects/:id/execution/pause', async (request, reply) => {
    try {
      const { id: projectId } = projectParams.parse(request.params);
      const body = z
        .object({
          actor: actorSchema,
          idempotency_key: string,
          reason: z.string().max(2000).optional(),
        })
        .strict()
        .parse(request.body);
      const actor = resolveDelegatedActor(request, body.actor);
      return await pauseProjectExecution(service, actor, projectId, body.reason, body.idempotency_key);
    } catch (error) {
      return handleIntakeError(reply, error);
    }
  });

  app.post('/internal/projects/:id/execution/resume', async (request, reply) => {
    try {
      const { id: projectId } = projectParams.parse(request.params);
      const body = z
        .object({
          actor: actorSchema,
          idempotency_key: string,
        })
        .strict()
        .parse(request.body);
      const actor = resolveDelegatedActor(request, body.actor);
      return await resumeProjectExecution(service, actor, projectId, body.idempotency_key);
    } catch (error) {
      return handleIntakeError(reply, error);
    }
  });

  const workitemParams = z.object({ id: string, wid: string }).strict();

  app.post('/internal/projects/:id/workitems/:wid/pause', async (request, reply) => {
    try {
      const { id: projectId, wid } = workitemParams.parse(request.params);
      const body = z
        .object({
          actor: actorSchema,
          idempotency_key: string,
        })
        .strict()
        .parse(request.body);
      const actor = resolveDelegatedActor(request, body.actor);
      return await pauseSingleWorkitem(service, actor, projectId, wid, body.idempotency_key);
    } catch (error) {
      return handleIntakeError(reply, error);
    }
  });

  app.post('/internal/projects/:id/workitems/:wid/resume', async (request, reply) => {
    try {
      const { id: projectId, wid } = workitemParams.parse(request.params);
      const body = z
        .object({
          actor: actorSchema,
          idempotency_key: string,
        })
        .strict()
        .parse(request.body);
      const actor = resolveDelegatedActor(request, body.actor);
      return await resumeSingleWorkitem(service, actor, projectId, wid, body.idempotency_key);
    } catch (error) {
      return handleIntakeError(reply, error);
    }
  });

  app.post('/internal/projects/:id/side-chat', async (request, reply) => {
    try {
      const { id: projectId } = projectParams.parse(request.params);
      const tenant = resolveTenant(request);
      const body = z
        .object({
          question: z.string().min(1).max(4000),
          workitem_id: string.optional(),
          attempt_id: string.optional(),
          history: z
            .array(
              z.object({
                role: z.enum(['user', 'assistant']),
                text: z.string().min(1).max(4000),
              }),
            )
            .max(12)
            .optional(),
        })
        .strict()
        .parse(request.body);
      return await answerEphemeralSideChat(service, tenant, projectId, body, sideChatModelRunner);
    } catch (error) {
      return handleIntakeError(reply, error);
    }
  });
}
