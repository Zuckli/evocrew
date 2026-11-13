/**
 * Leader activation (WBS-2.2): one lane per project, one holder at a time, and a bounded set of
 * wake reasons. Progress/log mailbox entries are consumed without waking the leader, and every
 * mailbox entry pending in one tick is merged into a single activation so one model run sees all
 * of them. `mailbox_cursor` only moves to the last entry the activation consumed.
 */
import { appendEvent, type Audit, type Database, type DbRow } from '@harness/db';
import { DomainError } from '@harness/domain';
import type { ProjectProjection, WorkItemProjection } from '@harness/contracts';

export type LeaderWakeReason =
  | 'user_message'
  | 'workitem_state_changed'
  | 'external_pm_change'
  | 'workitem_unblocked'
  | 'worker_failure_reported';

/**
 * Reserved projection entry the leader attempt executes; it is never dispatched to members and it
 * is never gated by the project execution policy. Kept here so the execution path can recognise it
 * without importing the planning attempt machinery.
 */
export const LEADER_PLAN_WORKITEM_ID = '__leader_plan__';
export const LEADER_DELIVER_WORKITEM_ID = '__leader_deliver__';
export const TEAM_DREAM_WORKITEM_ID = '__team_dream__';
export const WORKER_REFLECT_PREFIX = '__reflect__:';
export const WORKER_FAIL_REFLECT_PREFIX = '__fail_reflect__:';
export const WORKER_MERGE_PREFIX = '__merge__:';
export const isLeaderPlanWorkitem = (workitemId: string): boolean => workitemId === LEADER_PLAN_WORKITEM_ID;
export const isEvolutionSystemWorkitem = (workitemId: string): boolean =>
  workitemId.startsWith(WORKER_REFLECT_PREFIX) ||
  workitemId.startsWith(WORKER_FAIL_REFLECT_PREFIX) ||
  workitemId.startsWith(WORKER_MERGE_PREFIX);
export const isReservedSystemWorkitem = (workitemId: string): boolean =>
  workitemId === LEADER_PLAN_WORKITEM_ID ||
  workitemId === LEADER_DELIVER_WORKITEM_ID ||
  workitemId === TEAM_DREAM_WORKITEM_ID ||
  isEvolutionSystemWorkitem(workitemId);

/**
 * Command kinds a user issues directly; a leader-initiated RevisePlan is not one of them.
 * `CreateProject` is included on purpose: a freshly created project has no `plan.recorded` yet, so
 * the confirmed decision that created it is the only wake entry the leader will ever get.
 */
const USER_COMMANDS = new Set(['CreateProject', 'Message', 'RegisterAsset', 'RecordResult', 'AcceptProject', 'RejectProject', 'ReopenProject', 'RequestCancellation', 'RequestApproval']);
/**
 * Commands that carry new intent for the plan. `RequestApproval` and `RecordResult` are written by the
 * harness itself while dispatching and reviewing, so treating them as input would let every accepted
 * item or approval request rewrite the whole plan — the plan-churn loop this set exists to stop.
 */
const REPLAN_COMMANDS = new Set(['CreateProject', 'Message', 'RegisterAsset', 'ReopenProject']);
/** Mailbox kinds that always carry a wake reason; kept in sync with `classifyMailbox`. */
const WAKE_KINDS = ['PmWebhookObserved', 'WorkItemStateChanged', 'ExecutionSettled', 'WorkItemUnblocked', 'WorkerFailureReported'] as const;
export const userCommandKinds = (): string[] => [...USER_COMMANDS];
export const replanCommandKinds = (): string[] => [...REPLAN_COMMANDS];
export const wakeKinds = (): readonly string[] => WAKE_KINDS;

export interface MailboxEntry { id: string; seq: string; kind: string; payload: Record<string, unknown> }

/** The lane operations the activation needs; `CommandHarness` satisfies this structurally. */
export interface LeaderLanePort {
 claimLeader(a: Audit, projectId: string, holder: string, ttlMs: number, slot?: 'decision' | 'direct_execution'): Promise<DbRow>;
 finishLeader(a: Audit, projectId: string, holder: string, epoch: number, cursor: string): Promise<void>;
}

export interface LeaderActivation {
 projectId: string; holder: string; epoch: number;
 /** Every mailbox entry this activation examined, in seq order. */
 messages: MailboxEntry[];
 reasons: LeaderWakeReason[];
 /** Advance the cursor here once the activation produced a plan. */
 cursor: string;
 /** Restore the cursor here when the activation produced nothing, so wake entries are retried. */
 resumeCursor: string;
}

/**
 * Only four classes of change may wake the leader. Plain logs, operation observations and the
 * leader's own plan writes are consumed silently, otherwise every write would re-wake the lane.
 */
export function classifyMailbox(entry: { kind: string; payload?: Record<string, unknown> | undefined }): LeaderWakeReason | null {
 const payload = entry.payload ?? {};
 switch (entry.kind) {
  case 'UserCommandAccepted':
   return USER_COMMANDS.has(String(payload.kind)) ? 'user_message' : null;
  case 'PmWebhookObserved': return 'external_pm_change';
  case 'WorkItemStateChanged': case 'ExecutionSettled': return 'workitem_state_changed';
  case 'WorkItemUnblocked': return 'workitem_unblocked';
  case 'WorkerFailureReported': return 'worker_failure_reported';
  default: return null;
 }
}

export function wakeReasons(messages: readonly MailboxEntry[]): LeaderWakeReason[] {
 const found = new Set<LeaderWakeReason>();
 for (const message of messages) { const reason = classifyMailbox(message); if (reason) found.add(reason); }
 return [...found].sort();
}

/** Workitems that moved out of `blocked` into an executable state; used to explain a wake. */
export function detectUnblocked(before: readonly Pick<WorkItemProjection, 'id' | 'state'>[], after: readonly Pick<WorkItemProjection, 'id' | 'state'>[]): string[] {
 const previous = new Map(before.map(item => [item.id, item.state]));
 return after.filter(item => previous.get(item.id) === 'blocked' && ['ready', 'in_progress', 'proposed'].includes(item.state)).map(item => item.id).sort();
}

const toEntry = (row: DbRow): MailboxEntry => ({ id: String(row.id), seq: String(row.seq), kind: String(row.kind), payload: (row.payload ?? {}) as Record<string, unknown> });

/**
 * Claims the lane and merges every pending mailbox entry into one activation. Returns null when
 * nothing pending may wake the leader; the lane is then released with the cursor advanced past the
 * entries that were examined, so silent events cannot starve the loop.
 */
export async function activateLeader(lane: LeaderLanePort, a: Audit, projectId: string, holder: string, ttlMs: number): Promise<LeaderActivation | null> {
 const claimed = await lane.claimLeader(a, projectId, holder, ttlMs, 'decision');
 const messages = ((claimed.messages ?? []) as DbRow[]).map(toEntry);
 const reasons = wakeReasons(messages);
 const resumeCursor = String(claimed.mailbox_cursor ?? '0');
 const cursor = messages.length ? String(messages[messages.length - 1]!.seq) : resumeCursor;
 if (!reasons.length) { await lane.finishLeader(a, projectId, holder, Number(claimed.epoch), cursor); return null; }
 return { projectId, holder, epoch: Number(claimed.epoch), messages, reasons, cursor, resumeCursor };
}

/** Consumes the activation: the plan is committed, so the merged mailbox batch is fully resolved. */
export async function consumeLeaderActivation(lane: LeaderLanePort, a: Audit, activation: LeaderActivation): Promise<void> {
 await lane.finishLeader(a, activation.projectId, activation.holder, activation.epoch, activation.cursor);
}

/** Releases the lane without consuming the wake entries, so a failed plan is retried next tick. */
export async function abandonLeaderActivation(lane: LeaderLanePort, a: Audit, activation: LeaderActivation): Promise<void> {
 await lane.finishLeader(a, activation.projectId, activation.holder, activation.epoch, activation.resumeCursor);
}

/**
 * Fence check performed immediately before a plan is committed. A holder whose lease expired (or
 * whose epoch was superseded while the model ran) is rejected and the rejection is recorded.
 */
export async function fenceLeaderActivation(db: Database, a: Audit, activation: Pick<LeaderActivation, 'projectId' | 'holder' | 'epoch'>): Promise<void> {
 const lane = (await db.query('SELECT epoch,holder,lease_deadline FROM leader_sessions WHERE tenant_id=$1 AND project_id=$2', [a.tenant, activation.projectId])).rows[0];
 const deadline = lane?.lease_deadline === null || lane?.lease_deadline === undefined ? 0 : new Date(String(lane.lease_deadline)).getTime();
 if (lane && Number(lane.epoch) === activation.epoch && String(lane.holder) === activation.holder && deadline > Date.now()) return;
 await db.transaction(async c => {
  await appendEvent(c, a, activation.projectId, 'leader_epoch_stale', { expected_epoch: activation.epoch, current_epoch: lane ? Number(lane.epoch) : null, holder: activation.holder, current_holder: lane?.holder ?? null });
 });
 throw new DomainError('leader_epoch_stale');
}

/** Projects with unexamined mailbox entries that may wake the leader; the lane may not exist yet. */
export function activatableProjectsQuery(): string {
 // The wake predicate mirrors `classifyMailbox` in SQL so a tick never spends a model slot on logs.
 return `SELECT p.tenant_id,p.id AS project_id
  FROM project_projections p LEFT JOIN leader_sessions l ON l.tenant_id=p.tenant_id AND l.project_id=p.id
  WHERE ($1::text IS NULL OR p.tenant_id=$1) AND p.data->>'lifecycle'='active'
   AND EXISTS (SELECT 1 FROM mailbox m WHERE m.tenant_id=p.tenant_id AND m.project_id=p.id
    AND m.seq>COALESCE(l.mailbox_cursor,0) AND m.state<>'resolved'
    AND (m.kind IN ('PmWebhookObserved','WorkItemStateChanged','ExecutionSettled','WorkItemUnblocked','WorkerFailureReported')
     OR (m.kind='UserCommandAccepted' AND m.payload->>'kind'=ANY($2::text[]))))
  ORDER BY p.id LIMIT 50`;
}

/** Mailbox entries the planner sees: everything pending plus the wake reason each entry carries. */
export function pendingMailboxText(message: MailboxEntry): string {
 const payload = message.payload as { kind?: unknown; text?: unknown };
 const text = typeof payload.text === 'string' ? payload.text : JSON.stringify(message.payload);
 return text.slice(0, 8000);
}

export function projectWorkitems(project: ProjectProjection): WorkItemProjection[] {
 return project.workitems ?? [];
}