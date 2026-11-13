/**
 * Leader planning as a real attempt (WBS-2.3b).
 *
 * Planning is a normal `leader_decision` run: the harness opens a leader attempt on a reserved
 * system workitem (`__leader_plan__`) through `claimLeader` → `assign` → outbox, a worker claims it
 * exactly like any other lease, and after it settles the host reads back the recorded
 * `plan.proposed` digest and lands it through `applyLeaderPlan` (RevisePlan + outbox). The mailbox
 * cursor only advances once the plan is committed, so a failed or rejected plan is retried with
 * every mailbox entry that woke the leader still unconsumed.
 *
 * Failure is bounded: every terminal planning failure writes `leader_plan_failed` with an
 * exponential `retry_after`, and an activation tick skips a project until that deadline passes.
 */
import { appendEvent, type Audit, type Database, type DbRow } from '@harness/db';
import { DomainError, redactPublicString, requireRule } from '@harness/domain';
import type { Actor, CommandInput, ContextManifest, ProjectProjection } from '@harness/contracts';
import { isLeaderPlanWorkitem, isReservedSystemWorkitem, LEADER_PLAN_WORKITEM_ID, pendingMailboxText, replanCommandKinds, userCommandKinds, wakeReasons, type MailboxEntry } from './activation.js';
import { applyLeaderPlan, loadSettledLeaderPlan } from './apply-plan.js';
import { applyLeaderFailureDecisions, loadSettledLeaderFailureDecisions } from './failure-recovery.js';
import { applyLeaderDirectivesAndBroadcast, hasGenuineUserMessageWake, loadSettledLeaderDirectivesAndBroadcasts } from './steering.js';
import { awaitCommandSettled } from './command.js';
import type { LeaderPlanInput } from './planner.js';

/** The reserved planning entry is defined next to the wake rules so the execution path can share it. */
export { LEADER_PLAN_WORKITEM_ID, isLeaderPlanWorkitem, isReservedSystemWorkitem };
export const LEADER_PLAN_TITLE = 'Leader 规划';
export const LEADER_PLAN_ACCEPTANCE = '产出通过宿主校验的计划';

export interface LeaderAttemptRuntime {
 db: Database;
 submit(actor: Actor, projectId: string, input: CommandInput, key: string): Promise<DbRow>;
 processOne(owner: string): Promise<boolean>;
 claimLeader(a: Audit, projectId: string, holder: string, ttlMs: number, slot?: 'decision' | 'direct_execution'): Promise<DbRow>;
 finishLeader(a: Audit, projectId: string, holder: string, epoch: number, cursor: string): Promise<void>;
 assign(a: Audit, projectId: string, input: { member_id: string; workitem_id: string; work_revision: number; holder: string; leader_epoch: number; request_id: string }): Promise<DbRow>;
 /**
  * Post-settlement hook (the conversation handoff coordinator): receives the exact mailbox entries this
  * attempt consumed, so a reply can flow back only into the conversation that woke it.
  */
 onLeaderAttemptSettled?: (tenant: string, projectId: string, attemptId: string, mailboxInputIds: readonly string[], outcome: { status: 'applied' | 'failed'; errorCode?: string | null; errorReason?: string | null }) => Promise<void>;
}

export interface LeaderPlanBackoff { baseMs: number; maxMs: number }
export const DEFAULT_LEADER_PLAN_BACKOFF: LeaderPlanBackoff = { baseMs: 30_000, maxMs: 300_000 };

export type LeaderAttemptOutcome =
 | { outcome: 'attempt_created'; project_id: string; attempt_id: string; workitem_id: string; work_revision: number; epoch: number; mailbox_cursor: string }
 | { outcome: 'consumed'; project_id: string; mailbox_cursor: string }
 | { outcome: 'deferred'; project_id: string; reason: 'backoff' | 'lane_busy' | 'active_attempt'; retry_after?: number }
 | { outcome: 'failed'; project_id: string; code: string; retry_after: number };

/** The lane writes the reserved workitem as a project-scoped actor that can never approve. */
const attemptActor = (tenant: string, projectId: string): Actor => ({ tenant, id: 'leader-lane', role: 'user', projects: [projectId], canApprove: false });

function backoffOf(value: LeaderPlanBackoff | undefined): LeaderPlanBackoff {
 const backoff = value ?? DEFAULT_LEADER_PLAN_BACKOFF;
 requireRule(Number.isSafeInteger(backoff.baseMs) && backoff.baseMs >= 1, 'leader_plan_backoff_invalid');
 requireRule(Number.isSafeInteger(backoff.maxMs) && backoff.maxMs >= backoff.baseMs, 'leader_plan_backoff_invalid');
 return backoff;
}

const toEntry = (row: DbRow): MailboxEntry => ({ id: String(row.id), seq: String(row.seq), kind: String(row.kind), payload: (row.payload ?? {}) as Record<string, unknown> });

/** Everything still pending for the lane, wake entries or not; the attempt consumes the batch. */
async function pendingMailbox(db: Database, tenant: string, projectId: string): Promise<MailboxEntry[]> {
 const rows = (await db.query(`SELECT m.id,m.seq,m.kind,m.payload FROM mailbox m
  LEFT JOIN leader_sessions l ON l.tenant_id=m.tenant_id AND l.project_id=m.project_id
  WHERE m.tenant_id=$1 AND m.project_id=$2 AND m.seq>COALESCE(l.mailbox_cursor,0) AND m.state<>'resolved'
  ORDER BY m.seq LIMIT 100`, [tenant, projectId])).rows;
 return rows.map(toEntry);
}

/** Mailbox entries a specific attempt was handed; the manifest is the authority, not the live cursor. */
export async function attemptMailbox(db: Database, tenant: string, projectId: string, ids: readonly string[]): Promise<MailboxEntry[]> {
 if (!ids.length) return [];
 const rows = (await db.query('SELECT id,seq,kind,payload FROM mailbox WHERE tenant_id=$1 AND project_id=$2 AND id=ANY($3::text[]) ORDER BY seq', [tenant, projectId, [...ids]])).rows;
 return rows.map(toEntry);
}

/**
 * The same builder the in-process planner uses. A leader attempt sees exactly the entries its host
 * manifest carried, so a plan always maps to the mailbox batch it was woken by.
 */
export async function buildLeaderPlanInput(db: Database, tenant: string, projectId: string, messages: readonly MailboxEntry[], leader: { epoch: number; holder: string }): Promise<LeaderPlanInput> {
 const projection = (await db.query('SELECT * FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0];
 requireRule(projection, 'project_not_found');
 const data = projection.data as ProjectProjection, teamId = String(projection.team_id);
 const team = (await db.query('SELECT id,name,leader_id FROM teams WHERE tenant_id=$1 AND id=$2', [tenant, teamId])).rows[0];
 requireRule(team, 'team_not_found');
 const members = (await db.query('SELECT id,role FROM members WHERE tenant_id=$1 AND team_id=$2 ORDER BY id', [tenant, teamId])).rows;
 const policies = (await db.query('SELECT scope,mode,version FROM policy_projections WHERE tenant_id=$1 AND scope=ANY($2)', [tenant, ['*', projectId]])).rows;
 const effective = policies.find(policy => policy.scope === projectId)?.mode == null ? policies.find(policy => policy.scope === '*') : policies.find(policy => policy.scope === projectId);
 const previous = (await db.query("SELECT data FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind='plan.recorded' ORDER BY seq DESC LIMIT 1", [tenant, projectId])).rows[0]?.data as { rationale?: unknown; workitem_count?: unknown } | undefined;
 return {
  tenant, project_id: projectId,
  project: { name: String(data.name ?? projectId), lifecycle: String(data.lifecycle), plan_digest: String(data.plan_digest), plan_revision: Number(data.plan_revision), ...(data.workspace_mode ? { workspace_mode: data.workspace_mode } : {}) },
  workitems: data.workitems ?? [],
  pending_mailbox: messages.map(message => ({ id: message.id, seq: message.seq, kind: message.kind, text: pendingMailboxText(message) })),
  team: { id: teamId, name: String(team.name), leader_id: String(team.leader_id), members: members.map(member => ({ id: String(member.id), name: String(member.id), role: String(member.role) })) },
  policy: { mode: (effective?.mode ?? null) as string | null, version: Number(effective?.version ?? 0) },
  previous_plan_summary: previous ? `${Number(previous.workitem_count ?? 0)} 个工作项；${String(previous.rationale ?? '').slice(0, 200)}` : null,
  leader,
 };
}

/**
 * A leader attempt that is not finished — or finished but not applied yet — means the lane's plan is in
 * flight: a second attempt here would plan the same batch twice.
 */
export async function activeLeaderAttempt(db: Database, tenant: string, projectId: string): Promise<string | null> {
 const row = (await db.query(`SELECT a.id FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
  WHERE a.tenant_id=$1 AND b.project_id=$2 AND b.role='leader' AND b.workitem_id=$3
   AND (a.writable OR (a.phase IN ('succeeded','failed','cancelled') AND NOT EXISTS (SELECT 1 FROM project_events e WHERE e.tenant_id=a.tenant_id AND e.project_id=b.project_id AND e.kind IN ('leader_plan_applied','leader_plan_failed') AND e.data->>'attempt_id'=a.id)))
  ORDER BY a.created_at DESC LIMIT 1`, [tenant, projectId, LEADER_PLAN_WORKITEM_ID])).rows[0];
 return row ? String(row.id) : null;
}

const lastEventSeq = async (db: Database, tenant: string, projectId: string, kinds: readonly string[]): Promise<bigint> => {
 const row = (await db.query('SELECT COALESCE(max(seq),0) AS seq FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind=ANY($3::text[])', [tenant, projectId, [...kinds]])).rows[0];
 return BigInt(String(row?.seq ?? 0));
};

/**
 * A wake batch needs the leader only when no plan exists yet, the last plan attempt failed, the
 * leader asked for a rework, or a user/PM entry arrived after the last plan. A settled execution,
 * an acceptance or an approval request is bookkeeping: it is consumed without a new plan revision.
 */
export async function leaderPlanNeeded(db: Database, tenant: string, projectId: string, messages: readonly MailboxEntry[]): Promise<boolean> {
 const newInput = new Set(replanCommandKinds());
 const hasNewMessageOrSignal = messages.some(
  message =>
   message.kind === 'PmWebhookObserved' ||
   message.kind === 'WorkerFailureReported' ||
   (message.kind === 'UserCommandAccepted' && newInput.has(String(message.payload.kind))),
 );
 if (hasNewMessageOrSignal) return true;
 const lastPlanOrReply = await lastEventSeq(db, tenant, projectId, ['plan.recorded', 'leader.replied', 'leader.plan_kept']);
 // Nothing has been planned or clarified yet: the first turn is always worth a model run.
 if (lastPlanOrReply === 0n) return true;
 const lastPlan = await lastEventSeq(db, tenant, projectId, ['plan.recorded', 'leader.plan_kept']);
 if (lastPlan > 0n) {
  // Single transient `rework` is already handled in-place (`revision + 1` -> `ready`); only repeated rework (`>= 2`) wakes Leader to split/re-scope.
  const repeatedRework = (
   await db.query(
    `SELECT 1 AS found FROM project_events
     WHERE tenant_id=$1 AND project_id=$2 AND kind='leader_review' AND data->>'decision'='rework' AND seq>$3
     GROUP BY data->>'work_item_id' HAVING count(*) >= 2 LIMIT 1`,
    [tenant, projectId, String(lastPlan)],
   )
  ).rows[0];
  if (repeatedRework) return true;
 }
 return false;
}

/** Milliseconds left before this project may plan again; 0 when no failure backoff applies. */
export async function leaderPlanBackoffRemaining(db: Database, tenant: string, projectId: string, now = Date.now()): Promise<number> {
 const failed = (await db.query("SELECT seq,data FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind='leader_plan_failed' ORDER BY seq DESC LIMIT 1", [tenant, projectId])).rows[0];
 if (!failed) return 0;
 const planAfter = (await db.query("SELECT 1 AS found FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind='plan.recorded' AND seq>$3 LIMIT 1", [tenant, projectId, String(failed.seq)])).rows[0];
 if (planAfter) return 0;
 const retryAfter = Number((failed.data as { retry_after?: unknown }).retry_after ?? 0);
 return Number.isFinite(retryAfter) ? Math.max(0, retryAfter - now) : 0;
}

/** Records one terminal planning failure and its next-allowed time; the mailbox stays unconsumed. */
export async function recordLeaderPlanFailure(db: Database, a: Audit, projectId: string, failure: { attempt_id: string | null; code: string; reason: string; epoch: number | null; holder: string | null; mailbox_cursor: string; backoff?: LeaderPlanBackoff; now?: number }): Promise<number> {
 const backoff = backoffOf(failure.backoff), now = failure.now ?? Date.now();
 const lastPlan = await lastEventSeq(db, a.tenant, projectId, ['plan.recorded']);
 const prior = (await db.query("SELECT count(*)::int AS n FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind='leader_plan_failed' AND seq>$3", [a.tenant, projectId, String(lastPlan)])).rows[0];
 const retryCount = Number(prior?.n ?? 0) + 1;
 const delay = Math.min(backoff.maxMs, backoff.baseMs * 2 ** Math.min(retryCount - 1, 20));
 const retryAfter = now + delay;
 await db.transaction(async c => {
  await appendEvent(c, a, projectId, 'leader_plan_failed', {
   attempt_id: failure.attempt_id, code: failure.code, reason: redactPublicString(failure.reason, 160),
   retry_count: retryCount, retry_after: retryAfter, epoch: failure.epoch, holder: failure.holder, mailbox_cursor: failure.mailbox_cursor,
  });
 });
 return retryAfter;
}

/**
 * Adds the reserved planning workitem once. It is never re-revisioned: a planning turn is an attempt
 * epoch, not a plan revision, and the leader lane releases its binding after every settle.
 */
async function ensureLeaderPlanWorkitem(runtime: LeaderAttemptRuntime, a: Audit, actor: Actor, projectId: string, owner: string, epoch: number): Promise<{ work_revision: number; workitem_id: string }> {
 const projection = (await runtime.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [a.tenant, projectId])).rows[0];
 requireRule(projection?.data, 'project_not_found');
 const data = projection!.data as ProjectProjection;
 const workitems = [...(data.workitems ?? [])];
 const index = workitems.findIndex(item => item.id === LEADER_PLAN_WORKITEM_ID);
 const current = index >= 0 ? workitems[index]! : undefined;
 // An existing reserved item is already executable: reusing its revision avoids one RevisePlan (and
 // one plan_revision bump) per planning turn.
 if (current && current.state === 'ready' && current.accepted !== true) return { work_revision: Number(current.revision), workitem_id: LEADER_PLAN_WORKITEM_ID };
 const revision = current ? Number(current.revision) + 1 : 1;
 const item = { id: LEADER_PLAN_WORKITEM_ID, title: LEADER_PLAN_TITLE, revision, state: 'ready' as const, dependencies: [] as string[], evidence: [] as string[], accepted: false };
 if (index >= 0) workitems[index] = { ...workitems[index]!, ...item }; else workitems.push(item);
 const command = await runtime.submit(actor, projectId, { kind: 'RevisePlan', payload: { workitems } }, `leader-plan-workitem:${projectId}:${revision}:${epoch}`);
 // `submit` returns the queued status; only the outbox makes the projection change visible.
 const status = await awaitCommandSettled(runtime, a.tenant, String(command.id), owner);
 requireRule(status === 'confirmed', 'leader_plan_workitem_failed');
 return { work_revision: revision, workitem_id: LEADER_PLAN_WORKITEM_ID };
}

/** Advances the cursor past the batch an applied plan consumed; no lane is held after settle. */
async function consumeMailbox(db: Database, a: Audit, projectId: string, cursor: string): Promise<void> {
 if (cursor === '0') return;
 await db.transaction(async c => {
  const lane = (await c.query('SELECT mailbox_cursor FROM leader_sessions WHERE tenant_id=$1 AND project_id=$2 FOR UPDATE', [a.tenant, projectId])).rows[0];
  if (!lane) return;
  if (BigInt(cursor) <= BigInt(String(lane.mailbox_cursor))) return;
  const high = (await c.query('SELECT COALESCE(max(seq),0) AS seq FROM mailbox WHERE tenant_id=$1 AND project_id=$2', [a.tenant, projectId])).rows[0];
  requireRule(BigInt(cursor) <= BigInt(String(high?.seq ?? 0)), 'mailbox_cursor_invalid');
  await c.query("UPDATE mailbox SET state='resolved' WHERE tenant_id=$1 AND project_id=$2 AND seq<=$3", [a.tenant, projectId, cursor]);
  await c.query('UPDATE leader_sessions SET mailbox_cursor=$3,revision=revision+1 WHERE tenant_id=$1 AND project_id=$2', [a.tenant, projectId, cursor]);
 });
}

export interface LeaderAttemptTickOptions { tenant?: string; holder: string; leaseMs: number; backoff?: LeaderPlanBackoff; now?: number; maxProjects?: number }
export interface LeaderAttemptTick { created: number; outcomes: LeaderAttemptOutcome[] }

/**
 * One activation tick. Exactly one attempt per project per tick, none while a leader attempt is
 * live, and none before the failure backoff expires. Silent wake batches are consumed in place.
 */
export async function tickLeaderAttempts(runtime: LeaderAttemptRuntime, options: LeaderAttemptTickOptions): Promise<LeaderAttemptTick> {
 const backoff = backoffOf(options.backoff), outcomes: LeaderAttemptOutcome[] = [];
 const quad = (await runtime.db.query(
  `SELECT p.tenant_id,p.id AS project_id FROM project_projections p LEFT JOIN leader_sessions l ON l.tenant_id=p.tenant_id AND l.project_id=p.id
   WHERE ($1::text IS NULL OR p.tenant_id=$1) AND p.data->>'lifecycle'='active'
    AND EXISTS (SELECT 1 FROM mailbox m WHERE m.tenant_id=p.tenant_id AND m.project_id=p.id
     AND m.seq>COALESCE(l.mailbox_cursor,0) AND m.state<>'resolved'
     AND (m.kind IN ('PmWebhookObserved','WorkItemStateChanged','ExecutionSettled','WorkItemUnblocked','WorkerFailureReported')
      OR (m.kind='UserCommandAccepted' AND m.payload->>'kind'=ANY($2::text[]))))
   ORDER BY p.id LIMIT $3`, [options.tenant ?? null, userCommandKinds(), options.maxProjects ?? 20])).rows;
 for (const row of quad) {
  const tenant = String(row.tenant_id), projectId = String(row.project_id);
  const a: Audit = { tenant, actor: options.holder, correlation: `leader-attempt:${projectId}:${Date.now()}` };
  const waiting = await leaderPlanBackoffRemaining(runtime.db, tenant, projectId, options.now ?? Date.now());
  if (waiting > 0) { outcomes.push({ outcome: 'deferred', project_id: projectId, reason: 'backoff', retry_after: (options.now ?? Date.now()) + waiting }); continue; }
  if (await activeLeaderAttempt(runtime.db, tenant, projectId)) { outcomes.push({ outcome: 'deferred', project_id: projectId, reason: 'active_attempt' }); continue; }
  const pending = await pendingMailbox(runtime.db, tenant, projectId);
  const resumeCursor = String((await runtime.db.query('SELECT mailbox_cursor FROM leader_sessions WHERE tenant_id=$1 AND project_id=$2', [tenant, projectId])).rows[0]?.mailbox_cursor ?? '0');
  let lane: DbRow;
  try { lane = await runtime.claimLeader(a, projectId, options.holder, options.leaseMs, 'direct_execution'); }
  catch (error) { if (error instanceof DomainError && error.code === 'leader_lane_busy') { outcomes.push({ outcome: 'deferred', project_id: projectId, reason: 'lane_busy' }); continue; } throw error; }
  const epoch = Number(lane.epoch);
  const messages = ((lane.messages ?? []) as DbRow[]).map(toEntry);
  const cursor = messages.length ? String(messages[messages.length - 1]!.seq) : String(lane.mailbox_cursor ?? '0');
  try {
   if (!wakeReasons(messages).length || !await leaderPlanNeeded(runtime.db, tenant, projectId, messages.length ? messages : pending)) {
    await runtime.finishLeader(a, projectId, options.holder, epoch, cursor);
    outcomes.push({ outcome: 'consumed', project_id: projectId, mailbox_cursor: cursor });
    continue;
   }
   const { work_revision, workitem_id } = await ensureLeaderPlanWorkitem(runtime, a, attemptActor(tenant, projectId), projectId, options.holder, epoch);
   const project = (await runtime.db.query('SELECT team_id FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0];
   const team = (await runtime.db.query('SELECT leader_id FROM teams WHERE tenant_id=$1 AND id=$2', [tenant, String(project?.team_id)])).rows[0];
   requireRule(team?.leader_id, 'team_leader_missing');
   const attempt = await runtime.assign(a, projectId, { member_id: String(team.leader_id), workitem_id, work_revision, holder: options.holder, leader_epoch: epoch, request_id: `leader-plan:${projectId}:${epoch}` });
   await runtime.db.transaction(async c => {
    await appendEvent(c, a, projectId, 'leader_plan_attempt_created', { attempt_id: String(attempt.id), workitem_id, work_revision, epoch, holder: options.holder, mailbox_cursor: cursor, acceptance: LEADER_PLAN_ACCEPTANCE, reasons: wakeReasons(messages) });
   });
   outcomes.push({ outcome: 'attempt_created', project_id: projectId, attempt_id: String(attempt.id), workitem_id, work_revision, epoch, mailbox_cursor: cursor });
  } catch (error) {
   const code = error instanceof DomainError ? error.code : error instanceof Error ? error.message : 'leader_plan_attempt_failed';
   const reason = error instanceof Error ? error.message : code;
   await runtime.finishLeader(a, projectId, options.holder, epoch, resumeCursor).catch(() => {});
   // The reserved workitem (if it landed) stays; only the mailbox batch is retried.
   const retryAfter = await recordLeaderPlanFailure(runtime.db, a, projectId, { attempt_id: null, code, reason, epoch, holder: options.holder, mailbox_cursor: resumeCursor, backoff, ...(options.now === undefined ? {} : { now: options.now }) });
   outcomes.push({ outcome: 'failed', project_id: projectId, code, retry_after: retryAfter });
  }
 }
 return { created: outcomes.filter(entry => entry.outcome === 'attempt_created').length, outcomes };
}

export type LeaderPlanSettlementOutcome =
 | { outcome: 'applied'; project_id: string; attempt_id: string; plan_digest: string; mailbox_cursor: string; idempotent: boolean }
 | { outcome: 'rejected'; project_id: string; attempt_id: string; code: string; retry_after: number }
 | { outcome: 'failed'; project_id: string; attempt_id: string; code: string; retry_after: number };

export interface LeaderSettleOptions { tenant?: string; owner: string; holder?: string; backoff?: LeaderPlanBackoff; now?: number }

/**
 * Applies every settled leader attempt that has no terminal planning outcome yet. Application is
 * idempotent per attempt (the plan digest is the identity), and a failed attempt is recorded once
 * with backoff so the next activation retries the same wake batch instead of spinning.
 */
export async function settleLeaderAttempts(runtime: LeaderAttemptRuntime, options: LeaderSettleOptions): Promise<LeaderPlanSettlementOutcome[]> {
 const backoff = backoffOf(options.backoff), now = options.now ?? Date.now();
 const rows = (await runtime.db.query(`SELECT a.tenant_id,a.id AS attempt_id,a.phase,a.context_manifest_ref,b.project_id FROM attempts a
  JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
  WHERE ($1::text IS NULL OR a.tenant_id=$1) AND b.role='leader' AND b.workitem_id=$2 AND NOT a.writable
   AND a.phase IN ('succeeded','failed','cancelled')
   AND NOT EXISTS (SELECT 1 FROM project_events e WHERE e.tenant_id=a.tenant_id AND e.project_id=b.project_id AND e.kind IN ('leader_plan_applied','leader_plan_failed') AND e.data->>'attempt_id'=a.id)
  ORDER BY a.created_at,a.id`, [options.tenant ?? null, LEADER_PLAN_WORKITEM_ID])).rows;
 const outcomes: LeaderPlanSettlementOutcome[] = [];
 for (const row of rows) {
  const tenant = String(row.tenant_id), projectId = String(row.project_id), attemptId = String(row.attempt_id), phase = String(row.phase);
  const a: Audit = { tenant, actor: options.holder ?? 'leader-planner', correlation: `leader-settle:${attemptId}` };
  const manifest = (await runtime.db.query('SELECT data FROM context_manifests WHERE tenant_id=$1 AND id=$2', [tenant, String(row.context_manifest_ref)])).rows[0]?.data as ContextManifest | undefined;
  const inputs = manifest?.mailbox_inputs ?? [];
  const mailboxInputIds = inputs.map(input => String(input.id));
  const highwater = inputs.at(-1)?.seq ?? '0';
  if (phase !== 'succeeded') {
   const code = phase === 'cancelled' ? 'leader_plan_attempt_aborted' : 'leader_plan_attempt_failed';
   const retryAfter = await recordLeaderPlanFailure(runtime.db, a, projectId, { attempt_id: attemptId, code, reason: phase, epoch: manifest?.leader_epoch ?? null, holder: manifest?.member_id ?? null, mailbox_cursor: highwater, backoff, now });
   outcomes.push({ outcome: 'failed', project_id: projectId, attempt_id: attemptId, code, retry_after: retryAfter });
   // The failure is persisted: let the conversation surface it instead of spinning forever (never fatal).
   await runtime.onLeaderAttemptSettled?.(tenant, projectId, attemptId, mailboxInputIds, { status: 'failed', errorCode: code, errorReason: phase })
    .catch(err => console.error('onLeaderAttemptSettled failed:', err));
   continue;
  }
  try {
   const failureDecisions = await loadSettledLeaderFailureDecisions(runtime.db, tenant, attemptId);
   const { directives, broadcasts } = await loadSettledLeaderDirectivesAndBroadcasts(runtime.db, tenant, attemptId);
   const hasProposedPlan = Boolean(
    (await runtime.db.query("SELECT 1 FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='plan.proposed' LIMIT 1", [tenant, attemptId])).rowCount,
   );
   const leaderReplyRow = (
    await runtime.db.query("SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='leader.replied' ORDER BY local_seq DESC LIMIT 1", [tenant, attemptId])
   ).rows[0];
   const planKeptRow = (
    await runtime.db.query("SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='leader.plan_kept' ORDER BY local_seq DESC LIMIT 1", [tenant, attemptId])
   ).rows[0];
   const leader = { epoch: Number(manifest?.leader_epoch ?? 0), holder: String(manifest?.member_id ?? options.holder ?? 'leader-planner') };
   const preProjData = (await runtime.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0]?.data as ProjectProjection | undefined;
   const liveBizCount = (preProjData?.workitems ?? []).filter(w => !isReservedSystemWorkitem(w.id) && w.state !== 'cancelled' && w.state !== 'superseded').length;
   const hasUserWake = manifest?.project_context?.has_user_message_wake ?? hasGenuineUserMessageWake(inputs, liveBizCount);

   if (hasProposedPlan) {
    // Enforce anti-180-pivot exclusivity before landing plan!
    requireRule(broadcasts.length === 0, 'broadcast_incompatible_with_replan');
    const settled = await loadSettledLeaderPlan(runtime.db, tenant, attemptId);
    requireRule(settled.project_id === projectId, 'leader_plan_project_mismatch');
    const messages = await attemptMailbox(runtime.db, tenant, projectId, inputs.map(input => input.id));
    const input = await buildLeaderPlanInput(runtime.db, tenant, projectId, messages, leader);
    const commit = await applyLeaderPlan(runtime, a, attemptActor(tenant, projectId), input, settled.proposal, { owner: options.owner, epoch: leader.epoch, holder: leader.holder, source_attempt_id: attemptId });
    if (failureDecisions.length > 0) {
     await applyLeaderFailureDecisions(runtime, a, attemptActor(tenant, projectId), projectId, attemptId, failureDecisions, options.owner);
    }
    if (directives.length > 0) {
     await applyLeaderDirectivesAndBroadcast(runtime, a, attemptActor(tenant, projectId), projectId, attemptId, { directives, broadcasts: [], hasUserMessageWake: hasUserWake, hasProposedPlan: true }, options.owner);
    }
    await runtime.db.transaction(async c => {
     await appendEvent(c, a, projectId, 'leader_plan_applied', { attempt_id: attemptId, command_id: commit.command_id, plan_digest: commit.plan_digest, plan_revision: commit.plan_revision, idempotent_replay: commit.idempotent_replay, mailbox_cursor: highwater, epoch: leader.epoch, holder: leader.holder });
    });
    // Only a committed plan/decision may consume the wake batch it answered.
    await consumeMailbox(runtime.db, a, projectId, highwater);
    outcomes.push({ outcome: 'applied', project_id: projectId, attempt_id: attemptId, plan_digest: commit.plan_digest, mailbox_cursor: highwater, idempotent: commit.idempotent_replay });
    await runtime.onLeaderAttemptSettled?.(tenant, projectId, attemptId, mailboxInputIds, { status: 'applied' })
     .catch(err => console.error('onLeaderAttemptSettled failed:', err));
   } else if (failureDecisions.length > 0 || directives.length > 0 || broadcasts.length > 0) {
    let appliedCmdId: string | null = null;
    let recCount = 0;
    if (failureDecisions.length > 0) {
     const appliedRec = await applyLeaderFailureDecisions(runtime, a, attemptActor(tenant, projectId), projectId, attemptId, failureDecisions, options.owner);
     appliedCmdId = appliedRec.command_id;
     recCount = appliedRec.applied_count;
    }
    let guidanceRes: Awaited<ReturnType<typeof applyLeaderDirectivesAndBroadcast>> | null = null;
    if (directives.length > 0 || broadcasts.length > 0) {
     guidanceRes = await applyLeaderDirectivesAndBroadcast(runtime, a, attemptActor(tenant, projectId), projectId, attemptId, { directives, broadcasts, hasUserMessageWake: hasUserWake, hasProposedPlan: false }, options.owner);
     if (guidanceRes.command_id) appliedCmdId = guidanceRes.command_id;
    }
    const latestProj = (await runtime.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0]?.data as ProjectProjection | undefined;
    const planDigest = String(latestProj?.plan_digest ?? '');
    const planRev = Number(latestProj?.plan_revision ?? 0);
    await runtime.db.transaction(async c => {
     await appendEvent(c, a, projectId, 'leader_plan_applied', {
      attempt_id: attemptId,
      command_id: appliedCmdId,
      plan_digest: planDigest,
      plan_revision: planRev,
      idempotent_replay: false,
      mailbox_cursor: highwater,
      epoch: leader.epoch,
      holder: leader.holder,
      ...(recCount > 0 ? { recovery_decisions: recCount } : {}),
      ...(guidanceRes ? { steered_attempts: guidanceRes.steered_attempt_count, reopened_workitems: guidanceRes.reopened_workitem_count, broadcast_id: guidanceRes.broadcast_id } : {}),
     });
    });
    await consumeMailbox(runtime.db, a, projectId, highwater);
    outcomes.push({ outcome: 'applied', project_id: projectId, attempt_id: attemptId, plan_digest: planDigest, mailbox_cursor: highwater, idempotent: false });
    await runtime.onLeaderAttemptSettled?.(tenant, projectId, attemptId, mailboxInputIds, { status: 'applied' })
     .catch(err => console.error('onLeaderAttemptSettled failed:', err));
   } else if (leaderReplyRow || planKeptRow) {
    const replyPayload = (leaderReplyRow?.payload ?? {}) as { mode?: unknown };
    const replyMode = leaderReplyRow ? (typeof replyPayload.mode === 'string' ? replyPayload.mode : 'discussion') : 'plan_kept';
    // Hard state-machine invariant: when zero live business workitems exist and no plan was proposed,
    // `keep_current_plan` (nothing to keep!) and `reply_user(mode="plan_explanation")` (explaining a
    // non-existent plan!) are strictly illegal — accepting them and consuming the mailbox would strand
    // the project in a permanent `phase=planning, done=0/0, active=0` deadlock.
    if (liveBizCount === 0 && (!leaderReplyRow || replyMode === 'plan_explanation')) {
     throw new DomainError('leader_plan_proposal_missing');
    }
    const latestProj = (await runtime.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0]?.data as ProjectProjection | undefined;
    const planDigest = String(latestProj?.plan_digest ?? '');
    const planRev = Number(latestProj?.plan_revision ?? 0);
    await runtime.db.transaction(async c => {
     await appendEvent(c, a, projectId, 'leader_plan_applied', {
      attempt_id: attemptId,
      command_id: null,
      plan_digest: planDigest,
      plan_revision: planRev,
      idempotent_replay: Boolean(planKeptRow && !leaderReplyRow),
      mailbox_cursor: highwater,
      epoch: leader.epoch,
      holder: leader.holder,
      conversational_reply: Boolean(leaderReplyRow),
      plan_kept: Boolean(planKeptRow),
      reply_mode: replyMode,
     });
    });
    await consumeMailbox(runtime.db, a, projectId, highwater);
    outcomes.push({ outcome: 'applied', project_id: projectId, attempt_id: attemptId, plan_digest: planDigest, mailbox_cursor: highwater, idempotent: Boolean(planKeptRow && !leaderReplyRow) });
    await runtime.onLeaderAttemptSettled?.(tenant, projectId, attemptId, mailboxInputIds, { status: 'applied' })
     .catch(err => console.error('onLeaderAttemptSettled failed:', err));
   } else {
    throw new DomainError('leader_plan_proposal_missing');
   }
  } catch (error) {
   const code = error instanceof DomainError ? error.code : 'leader_plan_apply_failed';
   const reason = error instanceof Error ? error.message : code;
   const retryAfter = await recordLeaderPlanFailure(runtime.db, a, projectId, { attempt_id: attemptId, code, reason, epoch: Number(manifest?.leader_epoch ?? 0), holder: String(manifest?.member_id ?? options.holder ?? ''), mailbox_cursor: highwater, backoff, now });
   outcomes.push({ outcome: 'rejected', project_id: projectId, attempt_id: attemptId, code, retry_after: retryAfter });
   // Same visibility as a non-succeeded phase: the handoff shows a retry notice, never a stuck "thinking".
   await runtime.onLeaderAttemptSettled?.(tenant, projectId, attemptId, mailboxInputIds, { status: 'failed', errorCode: code, errorReason: reason })
    .catch(err => console.error('onLeaderAttemptSettled failed:', err));
  }
 }
 return outcomes;
}

/** Ticks activation and settles attempts until neither produces work; used by tests and shutdown. */
export async function drainLeaderAttempts(runtime: LeaderAttemptRuntime, options: LeaderAttemptTickOptions & { rounds?: number }): Promise<{ created: number; applied: number; outcomes: LeaderPlanSettlementOutcome[] }> {
 let created = 0, applied = 0; const outcomes: LeaderPlanSettlementOutcome[] = [];
 for (let i = 0; i < (options.rounds ?? 8); i++) {
  const tick = await tickLeaderAttempts(runtime, options);
  created += tick.created;
  const settleOptions: LeaderSettleOptions = { owner: options.holder, holder: options.holder, ...(options.backoff ? { backoff: options.backoff } : {}) };
  if (options.tenant !== undefined) settleOptions.tenant = options.tenant;
  if (options.now !== undefined) settleOptions.now = options.now;
  const settled = await settleLeaderAttempts(runtime, settleOptions);
  applied += settled.filter(entry => entry.outcome === 'applied').length;
  outcomes.push(...settled);
  if (!tick.created && !settled.length) break;
 }
 return { created, applied, outcomes };
}
