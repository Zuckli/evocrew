/**
 * Leader plan landing (WBS-2.4, upper half).
 *
 * The plan is never written into the projection directly: a host-validated plan goes through the
 * ordinary `RevisePlan` command and its outbox, then `plan.recorded` records the PM's own plan
 * digest. Landing is idempotent per (leader attempt, proposal digest), so replaying a settled
 * attempt after a crash cannot land the same plan twice.
 */
import { appendEvent, type Audit, type Database, type DbRow } from '@harness/db';
import { DomainError, requireRule } from '@harness/domain';
import { digest } from '../../../../packages/db/src/repository.js';
import type { Actor, CommandInput, ProjectProjection, WorkItemProjection } from '@harness/contracts';
import { normalizeAcceptance, validateLeaderPlan, type LeaderPlanInput, type LeaderPlanProposal, type NormalizedLeaderPlan } from './planner.js';
import { TERMINAL_COMMAND_STATUS, awaitCommandSettled } from './command.js';

/** The landing runtime is the command harness; tests pass `HarnessService` unchanged. */
export interface LeaderPlanRuntime {
 db: Database;
 submit(actor: Actor, projectId: string, input: CommandInput, key: string): Promise<DbRow>;
 processOne(owner: string): Promise<boolean>;
}

export interface LeaderPlanCommit {
 command_id: string; plan_digest: string; workitem_count: number; plan_revision: number;
 /** True when this call (or the command it re-used) did not produce a new plan revision. */
 idempotent_replay: boolean;
 /** The settled leader attempt the plan came from; null for an in-process planner proposal. */
 source_attempt_id: string | null;
}

export interface ApplyLeaderPlanOptions {
 owner: string; epoch: number; holder: string;
 /** Set when the proposal was read back from a settled leader attempt's `plan.proposed` event. */
 source_attempt_id?: string | null;
}

export interface SettledLeaderPlan {
 attempt_id: string; project_id: string; proposal: LeaderPlanProposal;
 /** Digest the worker published with the proposal; the identity used for idempotent landing. */
 proposal_digest: string; evidence: string[];
}

const MAX_RATIONALE = 4000;
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const slug = (value: string): string => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 120);

const recordedLookup = `SELECT data FROM project_events
 WHERE tenant_id=$1 AND project_id=$2 AND kind='plan.recorded'
  AND data->>'source_attempt_id'=$3 AND data->>'proposal_digest'=$4 ORDER BY seq DESC LIMIT 1`;

const projectionQuery = 'SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2';

/**
 * A proposal is planned against a snapshot, but it lands later. `RevisePlan` replaces the whole list,
 * so without this merge a plan validated from an input read before a member was accepted silently
 * clears `accepted`/`state`/`evidence` — the acceptance is journaled yet never reaches the projection.
 * The plan owns the shape of the work (title, edges); the live projection owns the runtime state.
 */
export function mergeLiveWorkitemState(planned: readonly WorkItemProjection[], live: readonly WorkItemProjection[], superseded: ReadonlySet<string> = new Set()): WorkItemProjection[] {
 const liveById = new Map(live.map(item => [item.id, item]));
 const merged = planned.map(item => {
  const now = liveById.get(item.id);
  // `now` wins on revision/state/accepted/evidence/actions: a plan may never rewind executed work.
  if (!now) return item;
  const mergedMeta = item.meta || now.meta ? { ...(now.meta ?? {}), ...(item.meta ?? {}) } : undefined;
  if (superseded.has(item.id)) {
   // A drop is a claim about an item that has not happened yet: work accepted or finished since the
   // proposal snapshot stays live, and an already superseded item is never bumped twice.
   if (now.accepted || now.state === 'done' || now.state === 'superseded') return { ...now, title: item.title, dependencies: item.dependencies, ...(mergedMeta ? { meta: mergedMeta } : {}) };
   return { ...item, ...now, state: 'superseded', revision: Math.max(Number(item.revision), Number(now.revision) + 1), title: item.title, dependencies: item.dependencies, ...(mergedMeta ? { meta: mergedMeta } : {}) };
  }
  // If Leader explicitly re-scoped a `paused` workitem (e.g. split a failed task via `propose_plan`
  // instead of `manage_failed_workitem`), return it to dependency-ready execution at `revision + 1`
  // so it does not stay orphaned in `paused` forever!
  const unpausedState =
   now.state === 'paused' && !now.meta?.user_paused
    ? (item.state === 'ready' || item.state === 'proposed' ? item.state : 'ready')
    : now.state;
  const nextRev = unpausedState !== now.state ? Math.max(Number(item.revision), Number(now.revision) + 1) : now.revision;
  return { ...item, ...now, state: unpausedState, revision: nextRev, title: item.title, dependencies: item.dependencies, ...(mergedMeta ? { meta: mergedMeta } : {}) };
 });
 const carried = new Set(merged.map(item => item.id));
 // Work the stale proposal never saw (a newer plan or a leader decision) is kept, never dropped.
 return [...merged, ...live.filter(item => !carried.has(item.id))];
}

/** Order-insensitive comparison: the same items with the same values produce no plan revision. */
const sameWorkitems = (left: readonly WorkItemProjection[], right: readonly WorkItemProjection[]): boolean =>
 digest([...left].sort((a, b) => a.id.localeCompare(b.id))) === digest([...right].sort((a, b) => a.id.localeCompare(b.id)));

async function liveWorkitems(runtime: LeaderPlanRuntime, tenant: string, projectId: string): Promise<WorkItemProjection[]> {
 const row = (await runtime.db.query(projectionQuery, [tenant, projectId])).rows[0]?.data as ProjectProjection | undefined;
 return row?.workitems ?? [];
}

function replayCommit(data: Record<string, unknown>, sourceAttemptId: string | null): LeaderPlanCommit {
 return {
  command_id: String(data.command_id ?? ''), plan_digest: String(data.plan_digest ?? ''), workitem_count: Number(data.workitem_count ?? 0),
  plan_revision: Number(data.plan_revision ?? 0), idempotent_replay: true, source_attempt_id: sourceAttemptId,
 };
}

/**
 * Lands one validated plan. A validation failure writes `leader_plan_rejected` with the stable code
 * and changes nothing else; an already-landed (attempt, digest) pair returns the earlier commit.
 */
export async function applyLeaderPlan(runtime: LeaderPlanRuntime, a: Audit, actor: Actor, input: LeaderPlanInput, proposal: LeaderPlanProposal, options: ApplyLeaderPlanOptions): Promise<LeaderPlanCommit> {
 requireRule(actor.canApprove === false, 'leader_self_approval');
 const sourceAttemptId = options.source_attempt_id ? String(options.source_attempt_id) : null;
 const validated = validateLeaderPlan(input, proposal);
 if (!validated.ok) {
  await runtime.db.transaction(async c => { await appendEvent(c, a, input.project_id, 'leader_plan_rejected', { code: validated.code, detail: validated.detail, source_attempt_id: sourceAttemptId, epoch: options.epoch, holder: options.holder }); });
  throw new DomainError(validated.code, validated.detail);
 }
 const plan: NormalizedLeaderPlan = validated.plan;
 if (sourceAttemptId) {
  const recorded = (await runtime.db.query(recordedLookup, [a.tenant, input.project_id, sourceAttemptId, plan.digest])).rows[0];
  if (recorded) return replayCommit(recorded.data as Record<string, unknown>, sourceAttemptId);
 }
 const key = sourceAttemptId ? `leader-plan:${input.project_id}:attempt:${sourceAttemptId}:${plan.digest}` : `leader-plan:${input.project_id}:${options.epoch}`;
 const live = await liveWorkitems(runtime, a.tenant, input.project_id);
 const workitems = mergeLiveWorkitemState(plan.workitems, live, new Set(plan.superseded));
 // A plan that changes nothing is not a revision: re-planning is allowed, rewriting the projection is
 // not. Without this every idle re-plan would bump `plan_revision` and wake every reader for nothing.
 if (sameWorkitems(workitems, live)) {
  const current = (await runtime.db.query(projectionQuery, [a.tenant, input.project_id])).rows[0]?.data as ProjectProjection | undefined;
  requireRule(current, 'project_not_found');
  const unchanged: LeaderPlanCommit = { command_id: '', plan_digest: String(current!.plan_digest), workitem_count: (current!.workitems ?? []).length, plan_revision: Number(current!.plan_revision), idempotent_replay: true, source_attempt_id: sourceAttemptId };
  await runtime.db.transaction(async c => {
   await appendEvent(c, a, input.project_id, 'plan.recorded', {
    plan_digest: unchanged.plan_digest, workitem_count: unchanged.workitem_count, planned_workitem_count: plan.planned.length, plan_revision: unchanged.plan_revision, command_id: null, changed: false,
    proposal_digest: plan.digest, source_attempt_id: sourceAttemptId, epoch: options.epoch, holder: options.holder, rationale: plan.rationale, needs_user_confirmation: plan.needs_user_confirmation,
    workitems: plan.planned.map(item => ({ id: item.id, title: item.title, acceptance_criteria: item.acceptance_criteria, depends_on: item.depends_on, estimated_effort: item.estimated_effort })),
   });
  });
  return unchanged;
 }
 const command = await runtime.submit(actor, input.project_id, { kind: 'RevisePlan', payload: { workitems } }, key);
 // A replayed idempotency key returns the existing command instead of a fresh `accepted` one.
 const replay = String(command.status) !== 'accepted';
 const status = (TERMINAL_COMMAND_STATUS as readonly string[]).includes(String(command.status)) ? String(command.status) : await awaitCommandSettled(runtime, a.tenant, String(command.id), options.owner);
 if (status !== 'confirmed') {
  await runtime.db.transaction(async c => { await appendEvent(c, a, input.project_id, 'leader_plan_rejected', { code: 'leader_plan_command_failed', detail: `command ${String(command.id)} settled ${status}`, source_attempt_id: sourceAttemptId, epoch: options.epoch, holder: options.holder }); });
  throw new DomainError('leader_plan_command_failed', `RevisePlan settled ${status}`);
 }
 const project = (await runtime.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [a.tenant, input.project_id])).rows[0];
 const data = project?.data as ProjectProjection | undefined;
 requireRule(data, 'project_not_found');
 const commit: LeaderPlanCommit = { command_id: String(command.id), plan_digest: String(data.plan_digest), workitem_count: (data.workitems ?? []).length, plan_revision: Number(data.plan_revision), idempotent_replay: replay, source_attempt_id: sourceAttemptId };
 await runtime.db.transaction(async c => {
  await appendEvent(c, a, input.project_id, 'plan.recorded', {
   plan_digest: commit.plan_digest, workitem_count: commit.workitem_count, planned_workitem_count: plan.planned.length, plan_revision: commit.plan_revision, command_id: commit.command_id,
   proposal_digest: plan.digest, source_attempt_id: sourceAttemptId, epoch: options.epoch, holder: options.holder, rationale: plan.rationale, needs_user_confirmation: plan.needs_user_confirmation,
   workitems: plan.planned.map(item => ({ id: item.id, title: item.title, acceptance_criteria: item.acceptance_criteria, depends_on: item.depends_on, estimated_effort: item.estimated_effort })),
  });
 });
 return commit;
}

/**
 * Maps a worker `plan.proposed` payload onto the proposal shape the host validator expects.
 * Workers reference dependencies by title (that is what the model sees); the host keys workitems by
 * id, so titles resolve to the key the validator will use.
 */
export function proposalFromPlanPayload(payload: unknown): LeaderPlanProposal {
 const raw = (payload ?? {}) as { workitems?: unknown; rationale?: unknown; needs_user_confirmation?: unknown };
 const items = (Array.isArray(raw.workitems) ? raw.workitems : []).map(entry => (entry ?? {}) as Record<string, unknown>);
 const keyOf = (item: Record<string, unknown>): string => text(item.id) || slug(text(item.title));
 const byReference = new Map<string, string>();
 for (const item of items) {
  const key = keyOf(item), title = text(item.title);
  byReference.set(key, key);
  if (title) { byReference.set(title, key); const slugged = slug(title); if (slugged) byReference.set(slugged, key); }
 }
 const workitems: LeaderPlanProposal['workitems'] = items.map((item): LeaderPlanProposal['workitems'][number] => {
  const depends = [...new Set((Array.isArray(item.depends_on) ? item.depends_on : []).map(dep => text(dep)).filter(dep => dep.length > 0))];
  const criteria = item.acceptance_criteria as string[] | string | undefined;
  const mode: 'specialist' | 'blank_slate' | 'auto' | undefined =
   item.assignment_mode === 'specialist' || item.assignment_mode === 'blank_slate' || item.assignment_mode === 'auto' ? item.assignment_mode : undefined;
  return {
   id: keyOf(item), title: text(item.title), description: text(item.description),
   acceptance_criteria: normalizeAcceptance(criteria),
   depends_on: depends.map(dep => byReference.get(dep) ?? dep),
   ...(text(item.role_expectation) ? { role_expectation: text(item.role_expectation).slice(0, 1000) } : {}),
   ...(text(item.preferred_member_id) ? { preferred_member_id: text(item.preferred_member_id) } : {}),
   ...(Array.isArray(item.required_skills) ? { required_skills: (item.required_skills as unknown[]).map(s => text(s)).filter(Boolean) } : {}),
   ...(mode ? { assignment_mode: mode } : {}),
   ...(Array.isArray(item.output_paths) ? { output_paths: (item.output_paths as unknown[]).map(p => text(p)).filter(Boolean) } : {}),
   ...(Array.isArray(item.contract_refs) ? { contract_refs: (item.contract_refs as unknown[]).map(p => text(p)).filter(Boolean) } : {}),
   ...(text(item.verify_command) ? { verify_command: text(item.verify_command) } : {}),
   ...(item.is_final_delivery === true ? { is_final_delivery: true } : {}),
  };
 });
 return { workitems, rationale: text(raw.rationale).slice(0, MAX_RATIONALE), needs_user_confirmation: raw.needs_user_confirmation === true };
}

/** Reads the latest `plan.proposed` event of a settled leader attempt; nothing is trusted before it. */
export async function loadSettledLeaderPlan(db: Database, tenant: string, attemptId: string): Promise<SettledLeaderPlan> {
 const attempt = (await db.query(`SELECT a.phase,a.writable,a.recovery_cursor,b.project_id FROM attempts a
  JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
  WHERE a.tenant_id=$1 AND a.id=$2`, [tenant, attemptId])).rows[0];
 requireRule(attempt, 'leader_attempt_not_found');
 requireRule(attempt.phase === 'succeeded' && attempt.writable === false, 'leader_attempt_not_settled');
 const row = (await db.query("SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='plan.proposed' ORDER BY local_seq DESC LIMIT 1", [tenant, attemptId])).rows[0];
 requireRule(row, 'leader_plan_proposal_missing');
 const proposal = proposalFromPlanPayload(row.payload);
 const published = text((row.payload as { digest?: unknown }).digest);
 const evidence = Array.isArray((attempt.recovery_cursor as { evidence?: unknown } | null)?.evidence) ? ((attempt.recovery_cursor as { evidence: string[] }).evidence) : [];
 return { attempt_id: attemptId, project_id: String(attempt.project_id), proposal, proposal_digest: published || digest(proposal), evidence };
}

/** Applies the plan a settled leader attempt recorded; the caller supplies the validated plan input. */
export async function applySettledLeaderPlan(runtime: LeaderPlanRuntime, a: Audit, actor: Actor, input: LeaderPlanInput, attemptId: string, options: Omit<ApplyLeaderPlanOptions, 'source_attempt_id'>): Promise<LeaderPlanCommit & { attempt_id: string }> {
 const settled = await loadSettledLeaderPlan(runtime.db, a.tenant, attemptId);
 requireRule(settled.project_id === input.project_id, 'leader_plan_project_mismatch');
 return { ...await applyLeaderPlan(runtime, a, actor, input, settled.proposal, { ...options, source_attempt_id: attemptId }), attempt_id: attemptId };
}