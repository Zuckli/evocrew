/**
 * Ready-set computation and controlled auto-dispatch (WBS-2.5, lower half).
 *
 * A workitem is dispatchable only when every dependency is `accepted`, no attempt is active, the
 * assigned member is free (or can be forked), and policy admits execution. Selection is
 * deterministic (plan creation order, then title) and the tick never exceeds
 * `MAX_ACTIVE_ATTEMPTS` in total. Dispatch still goes through `AssignWorkItem` + outbox, and a
 * workitem whose upstream was reworked drops back to `blocked` instead of running stale.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { appendEvent, type Audit, type Database, type DbRow } from '@harness/db';
import { canonical, requireRule } from '@harness/domain';

function boundedCommandKey(rawKey: string): string {
 if (rawKey.length <= 190) return rawKey;
 const hash = createHash('sha256').update(rawKey).digest('hex').slice(0, 24);
 return `${rawKey.slice(0, 160)}:${hash}`;
}
import type { Actor, CommandInput, ProjectProjection, WorkItemMeta } from '@harness/contracts';
import { awaitCommandSettled } from '../leader/command.js';
import { isReservedSystemWorkitem } from '../leader/activation-attempt.js';
import { planAwaitsConfirmation } from '../plan-gate.js';
import { hireMember } from '../members/lifecycle.js';

export const DEFAULT_MAX_ACTIVE_ATTEMPTS = 2;
/** Lifetime of an approval request the dispatch asks for on its own, matching the UI default. */
export const AUTO_APPROVAL_TTL_SECONDS = 3600;

export function maxActiveAttempts(env: Record<string, string | undefined> = process.env): number {
 const raw = (env.MAX_ACTIVE_ATTEMPTS ?? '').trim();
 if (!raw) return DEFAULT_MAX_ACTIVE_ATTEMPTS;
 const value = Number(raw);
 requireRule(Number.isInteger(value) && value >= 1 && value <= 16, 'max_active_attempts_invalid');
 return value;
}

/** One planned action of a workitem: what an approval must cover before the item may run. */
export interface PlannedAction { action: string; target: string }
export interface ReadySetWorkItem {
 id: string; title: string; state: string; revision: number; dependencies: readonly string[]; accepted: boolean;
 actions?: readonly PlannedAction[]; meta?: WorkItemMeta | undefined;
}
export interface ReadySetMember {
 id: string; role: string; busy: boolean;
 /** Workitem IDs on which this member currently holds an unreleased binding, so same-workitem rework is distinguished from busy-elsewhere. */
 busy_workitem_ids?: readonly string[] | undefined;
 is_blank_slate?: boolean | undefined;
 roster_tier?: 'reserve' | 'core' | 'ephemeral_fork' | undefined;
 specialty_tags?: readonly string[] | undefined;
 skill_slugs?: readonly string[] | undefined;
}
export interface ReadySetPolicy {
 mode: string | null; barrier: boolean; fresh: boolean; version: number; global_epoch: number; project_epoch: number; /** Targets an approved approval covers for `execute`. */ approved_targets: readonly string[];
 /** Whether the project scope carries a configured mode; an unconfigured scope falls back to `request_approval`. */
 project_configured?: boolean;
}

/** The newest approval request asked for a workitem under the current plan digest. */
export interface ApprovalRequestRef { id: string; state: string }

export interface ReadySetInput {
 workitems: readonly ReadySetWorkItem[];
 /** Plan digest the selection was made against; a rework between selection and dequeue fails revalidation. */
 plan_digest: string;
 /** Workitems owning a writable attempt right now. */
 active_workitem_ids: readonly string[];
 /** Writable attempts in the whole tenant: the budget is deployment-wide, so a sibling project's work counts. */
 active_attempt_count?: number;
 /** Workitems still holding a binding at the current revision; a settled-but-unreviewed result is not dispatchable either. */
 open_workitem_ids: readonly string[];
 /** Workitems whose current revision already has a terminal failed/cancelled attempt awaiting failure reflection & Leader recovery. */
 awaiting_failure_recovery_ids?: readonly string[];
 /** The member that already owns the item's binding: a revision bump must not change the owner. */
 preferred_member_by_workitem?: Readonly<Record<string, string>>;
 /** Newest approval request per workitem for this plan digest, so a skip can point at the ask. */
 approval_requests?: Readonly<Record<string, ApprovalRequestRef>>;
 members: readonly ReadySetMember[];
 policy: ReadySetPolicy;
 /** When true (`sandbox_v1` with a team), workitems needing a blank-slate member hire a brand-new member on demand whenever no idle blank-slate exists (unlimited, no blank-slate forks). */
 allow_on_demand_hire?: boolean;
}

export interface ReadyCandidate { workitem_id: string; title: string; work_revision: number; member_id: string; forked: boolean; hire_blank_slate?: boolean; order: number }
/**
 * A skip is never a bare code: `reason` names the cause, `next_action` names the next step (and who
 * takes it), and `approval_request_id` points at the ask when one already exists.
 */
export interface SkippedWorkItem { workitem_id: string; reason: string; next_action: string; detail: string; approval_request_id: string | null }
export interface ReadySetDecision {
 ready: ReadyCandidate[];
 blocked: { workitem_id: string; reason: string }[];
 /** Blocked workitems whose dependencies are accepted again and may return to `ready`. */
 unblocked: string[];
 skipped: SkippedWorkItem[]; capacity: number; active: number;
}

/**
 * `AssignWorkItem` only accepts `ready`/`in_progress`. A planned workitem that waits on its
 * dependencies is `proposed`: it becomes a candidate once those dependencies are accepted, and the
 * reconcile step promotes it to `ready` in the same tick. An `in_progress` item with no live
 * attempt and no open binding is orphaned (its lease was reclaimed), so it must be retryable too;
 * the active/open checks below still prevent a second dispatch of work that is actually held.
 */
const EXECUTABLE = new Set(['ready', 'proposed', 'in_progress']);
/** Only `proposed` work is promoted to `ready`; an orphaned `in_progress` item is re-dispatched as is. */
const PROMOTABLE = new Set(['proposed']);
const IN_FLIGHT = new Set(['in_progress', 'awaiting_leader_review']);

/** Approval targets that cover `workitemId`: the item itself or the `*` wildcard. */
export function approvalCovers(policy: ReadySetPolicy, workitemId: string): boolean {
 return policy.approved_targets.includes(workitemId) || policy.approved_targets.includes('*');
}

/**
 * Why policy does not admit this workitem, and what unblocks it. A project without a policy is not a
 * dead end: the missing mode is read as the most restrictive *actionable* mode (`request_approval`),
 * so the caller asks for an approval instead of silently skipping the item forever.
 */
export interface PolicyGate { reason: string; next_action: string; detail: string }
export function policyGate(policy: ReadySetPolicy, workitemId: string): PolicyGate | null {
 if (policy.barrier) return { reason: 'policy_revoked', next_action: 'lift_revocation', detail: '项目策略已撤销并冻结，需审批人解除冻结后才会派发' };
 const missing = policy.mode === null || policy.mode === 'permission_unconfigured';
 if (!missing && !policy.fresh) return { reason: 'policy_unproven', next_action: 'refresh_policy', detail: '策略投影不在新鲜度窗口内，需先核验策略后才派发' };
 const mode = missing ? 'request_approval' : policy.mode;
 if (mode === 'full_access') return null;
 if (mode !== 'request_approval') return { reason: 'policy_mode_unsupported', next_action: 'set_project_policy', detail: `未知策略模式 ${String(mode)}，需审批人显式设置策略` };
 if (approvalCovers(policy, workitemId)) return null;
 if (missing) return { reason: 'policy_missing', next_action: 'request_approval', detail: '项目尚未配置策略，按 request_approval 处理并申请审批' };
 return { reason: 'approval_required', next_action: 'request_approval', detail: '策略为 request_approval，尚无覆盖该工作项的批准' };
}

/** Execution is admitted by policy when access is full or an approval explicitly covers the item. */
export function policyAdmitsExecution(policy: ReadySetPolicy, workitemId: string): boolean {
 return policyGate(policy, workitemId) === null;
}

/** States in which an approval request is still waiting on the approver. */
const OPEN_APPROVAL_STATES = new Set(['requested', 'presented']);

/** Builds the reported skip for a policy gate plus the request that already exists, if any. */
export function policySkip(workitemId: string, gate: PolicyGate, request: ApprovalRequestRef | null): SkippedWorkItem {
 if (!request) return { workitem_id: workitemId, reason: gate.reason, next_action: gate.next_action, detail: gate.detail, approval_request_id: null };
 const next = OPEN_APPROVAL_STATES.has(request.state) || request.state === 'approved' ? 'approve_request' : 'review_approval_decision';
 return { workitem_id: workitemId, reason: gate.reason, next_action: next, detail: `${gate.detail}（审批请求 ${request.id} 状态 ${request.state}）`, approval_request_id: request.id };
}

function extractCjkBigrams(text: string): string[] {
 const bigrams: string[] = [];
 const runs = text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
 for (const run of runs) {
  for (let i = 0; i < run.length - 1; i++) {
   bigrams.push(run.slice(i, i + 2));
  }
 }
 return bigrams;
}

function scoreSpecialistMatch(member: ReadySetMember, item: ReadySetWorkItem): number {
 if (member.role !== 'member' || member.is_blank_slate !== false) return 0;
 const rawPool = [
  ...(member.specialty_tags ?? []).map(s => s.toLowerCase().trim()),
  ...(member.skill_slugs ?? []).map(s => s.toLowerCase().trim()),
 ].filter(Boolean);
 const pool = new Set(rawPool);
 if (pool.size === 0) return 0;
 const poolCjkBigrams = new Set<string>();
 for (const tag of pool) {
  for (const bg of extractCjkBigrams(tag)) poolCjkBigrams.add(bg);
 }

 let score = 0;
 const titleLower = item.title.toLowerCase();
 const hints = [
  ...(item.meta?.required_skills ?? []),
  ...titleLower.split(/[\s,.;:/\\|()[\]_-]+/).filter(t => t.length >= 2),
 ];
 for (const h of hints) {
  const token = h.toLowerCase().trim();
  if (!token) continue;
  for (const tag of pool) {
   if (tag === token) score += 3;
   else if (tag.includes(token) || token.includes(tag)) score += 1;
  }
 }

 if (poolCjkBigrams.size > 0) {
  const hintCjkSource = [item.title, ...(item.meta?.required_skills ?? [])].join(' ');
  const hintBigrams = new Set(extractCjkBigrams(hintCjkSource));
  let bigramHits = 0;
  for (const bg of hintBigrams) {
   if (poolCjkBigrams.has(bg)) bigramHits += 1;
  }
  // Cap CJK bigram contribution so verbose titles never drown out exact skill/tag matches
  score += Math.min(bigramHits, 6);
 }
 return score;
}

/**
 * Pure ready-set computation. `limit` is the total concurrency budget for this tick, so the caller
 * subtracts whatever is already running before calling it.
 */
export function computeReadySet(input: ReadySetInput, limit = DEFAULT_MAX_ACTIVE_ATTEMPTS): ReadySetDecision {
 const accepted = new Set(input.workitems.filter(item => item.accepted).map(item => item.id));
 const active = new Set(input.active_workitem_ids), open = new Set(input.open_workitem_ids);
 const awaitingRecovery = new Set(input.awaiting_failure_recovery_ids ?? []);
 const blocked: { workitem_id: string; reason: string }[] = [], unblocked: string[] = [], skipped: SkippedWorkItem[] = [];
 const byId = new Map(input.workitems.map(w => [w.id, w]));
 const openDependencies = (item: ReadySetWorkItem): string[] => [...item.dependencies].filter(dep => !accepted.has(dep));
 for (const item of input.workitems) {
  if (item.accepted || item.state !== 'blocked') continue;
  if (!openDependencies(item).length) unblocked.push(item.id);
 }
 for (const item of input.workitems) {
  if (item.accepted || !EXECUTABLE.has(item.state)) continue;
  const missing = openDependencies(item);
  if (!missing.length) continue;
  // Do not block an already in-flight Worker when upstream is only running a minor broadcast self-check.
  if (item.state === 'in_progress' && active.has(item.id) && missing.every(depId => byId.get(depId)?.meta?.reopen_mode === 'broadcast_self_check')) {
   continue;
  }
  blocked.push({ workitem_id: item.id, reason: `dependencies_unaccepted:${missing.join(',')}` });
 }
 const ordered = [...input.workitems].map((item, index) => ({ item, index }))
  .sort((a, b) => a.index - b.index || (a.item.title < b.item.title ? -1 : a.item.title > b.item.title ? 1 : (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0)));
 const ready: ReadyCandidate[] = [];
 const members = [...input.members].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
 const claimedInTick = new Set<string>();
 const isBusyNow = (m: ReadySetMember): boolean => m.busy || claimedInTick.has(m.id);

 for (const { item, index } of ordered) {
  if (item.accepted || !EXECUTABLE.has(item.state)) continue;
  if (active.has(item.id)) { skipped.push({ workitem_id: item.id, reason: 'attempt_active', next_action: 'wait_for_attempt', detail: '已有可写 attempt 在跑，待其结束后再派发', approval_request_id: null }); continue; }
  if (open.has(item.id)) { skipped.push({ workitem_id: item.id, reason: 'binding_open', next_action: 'wait_for_review', detail: '仍持有当前版本的 binding（可能待评审），不重复派发', approval_request_id: null }); continue; }
  if (awaitingRecovery.has(item.id)) { skipped.push({ workitem_id: item.id, reason: 'awaiting_failure_recovery', next_action: 'wait_for_failure_recovery', detail: '当前版本存在待复盘/待 Leader 恢复决策的失败尝试，暂不重复派发', approval_request_id: null }); continue; }
  if (openDependencies(item).length) continue;
  if (!members.length && !input.allow_on_demand_hire) { skipped.push({ workitem_id: item.id, reason: 'no_member', next_action: 'add_team_member', detail: '团队中没有可用成员，需先加入成员', approval_request_id: null }); continue; }
  const gate = policyGate(input.policy, item.id);
  if (gate) { skipped.push(policySkip(item.id, gate, input.approval_requests?.[item.id] ?? null)); continue; }
  if (ready.length >= Math.max(0, limit)) { skipped.push({ workitem_id: item.id, reason: 'capacity_exhausted', next_action: 'wait_for_capacity', detail: '本 tick 的并发预算已用完，下一个 tick 继续', approval_request_id: null }); continue; }

  // 1. Existing binding owner keeps its workitem across revisions UNLESS:
  //    - Leader explicitly reassigned a released binding (`preferred_member_id !== boundOwner.id`), OR
  //    - During `review_rework` / same-session reopen, `item.meta.preferred_member_id` explicitly names the active member
  //      who actually submitted the reworked attempt (prevents snapping back to a previously replaced worker).
  const preferredBindingOwner = input.preferred_member_by_workitem?.[item.id];
  const isSameSessionReopen =
   item.meta?.reopen_mode === 'review_rework' ||
   item.meta?.reopen_mode === 'leader_directive' ||
   item.meta?.reopen_mode === 'broadcast_self_check';
  const hasUnreleasedBindingOnItem = members.some(m => m.busy_workitem_ids?.includes(item.id));
  const sameSessionExplicitOwner =
   isSameSessionReopen && item.meta?.preferred_member_id
    ? members.find(m => m.id === item.meta!.preferred_member_id && m.role === 'member')
    : undefined;
  if (sameSessionExplicitOwner) {
   claimedInTick.add(sameSessionExplicitOwner.id);
   ready.push({ workitem_id: item.id, title: item.title, work_revision: item.revision, member_id: sameSessionExplicitOwner.id, forked: false, order: index });
   continue;
  }
  const explicitReassignedTo =
   !isSameSessionReopen &&
   !hasUnreleasedBindingOnItem &&
   item.meta?.preferred_member_id &&
   item.meta.preferred_member_id !== preferredBindingOwner
    ? item.meta.preferred_member_id
    : null;
  const freshBlankReassignment =
   !isSameSessionReopen &&
   !hasUnreleasedBindingOnItem &&
   item.meta?.assignment_mode === 'blank_slate' &&
   !item.meta?.preferred_member_id;
  const boundOwner = !explicitReassignedTo && !freshBlankReassignment && preferredBindingOwner
   ? members.find(member => member.id === preferredBindingOwner)
   : undefined;
  if (boundOwner) {
   claimedInTick.add(boundOwner.id);
   ready.push({ workitem_id: item.id, title: item.title, work_revision: item.revision, member_id: boundOwner.id, forked: false, order: index });
   continue;
  }

  // 2. Leader-recommended member (from persona-aware planning; specialists run concurrently without forking)
  const hintMemberId = item.meta?.preferred_member_id;
  const hinted = hintMemberId ? members.find(m => m.id === hintMemberId && m.role === 'member') : undefined;
  if (hinted && (!isBusyNow(hinted) || hinted.is_blank_slate === false)) {
   claimedInTick.add(hinted.id);
   ready.push({ workitem_id: item.id, title: item.title, work_revision: item.revision, member_id: hinted.id, forked: false, order: index });
   continue;
  }

  // 3. Specialist skill/specialty matching (unless Leader explicitly asked for blank_slate; `core` > `reserve` > `ephemeral_fork` on ties)
  const tierRank = (m: ReadySetMember): number =>
   m.roster_tier === 'ephemeral_fork' ? 2 : m.roster_tier === 'reserve' ? 1 : 0;
  const isPermanentTier = (m: ReadySetMember): boolean => m.roster_tier !== 'ephemeral_fork';
  if (item.meta?.assignment_mode !== 'blank_slate') {
   const scored = members
    .filter(m => m.role === 'member' && m.is_blank_slate === false)
    .map(m => ({ m, score: scoreSpecialistMatch(m, item), busy: isBusyNow(m) }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => Number(a.busy) - Number(b.busy) || b.score - a.score || tierRank(a.m) - tierRank(b.m) || a.m.id.localeCompare(b.m.id));
   if (scored[0]) {
    claimedInTick.add(scored[0].m.id);
    ready.push({ workitem_id: item.id, title: item.title, work_revision: item.revision, member_id: scored[0].m.id, forked: false, order: index });
    continue;
   }
  }

  // 4. Blank-slate / unmatched fallback:
  //    - If Leader explicitly requested `specialist` without keyword hit: prefer an idle specialist first.
  //    - In `allow_on_demand_hire` mode (`sandbox_v1`): ALWAYS hire a brand-new blank-slate member on demand
  //      (zero pre-seeded blank pool, zero reuse of stale blank slates, zero blank-slate forks, no seat cap).
  const freeSpecialists = members
    .filter(member => !isBusyNow(member) && member.role === 'member' && member.is_blank_slate === false && isPermanentTier(member))
    .sort((a, b) => tierRank(a) - tierRank(b) || a.id.localeCompare(b.id));

  if (item.meta?.assignment_mode === 'specialist' && freeSpecialists[0]) {
   claimedInTick.add(freeSpecialists[0].id);
   ready.push({ workitem_id: item.id, title: item.title, work_revision: item.revision, member_id: freeSpecialists[0].id, forked: false, order: index });
   continue;
  }

  if (input.allow_on_demand_hire) {
   ready.push({
    workitem_id: item.id,
    title: item.title,
    work_revision: item.revision,
    member_id: '__hire_blank_slate__',
    forked: false,
    hire_blank_slate: true,
    order: index,
   });
   continue;
  }

  const freeReserveBlank = members.find(m => !isBusyNow(m) && m.role === 'member' && m.is_blank_slate === true && m.roster_tier === 'reserve');
  const freePermanentBlank = freeReserveBlank ?? members.find(m => !isBusyNow(m) && m.role === 'member' && m.is_blank_slate === true && isPermanentTier(m));
  const freeBlank = freePermanentBlank ?? members.find(m => !isBusyNow(m) && m.role === 'member' && m.is_blank_slate === true);
  if (freeBlank) {
   claimedInTick.add(freeBlank.id);
   ready.push({ workitem_id: item.id, title: item.title, work_revision: item.revision, member_id: freeBlank.id, forked: false, order: index });
   continue;
  }

  const freePermanentMembers = members
    .filter(member => !isBusyNow(member) && member.role === 'member' && isPermanentTier(member))
    .sort((a, b) => tierRank(a) - tierRank(b) || a.id.localeCompare(b.id));
  const freeMember = freePermanentMembers[0] ?? members.find(member => !isBusyNow(member) && member.role === 'member');
  const forkableBlankPermanent =
    item.meta?.assignment_mode === 'blank_slate'
      ? members.find(candidate => candidate.role === 'member' && candidate.is_blank_slate === true && isPermanentTier(candidate))
      : undefined;
  const permanentFallback = members
    .filter(candidate => candidate.role === 'member' && isPermanentTier(candidate))
    .sort((a, b) => tierRank(a) - tierRank(b) || a.id.localeCompare(b.id))[0];
  const chosen =
    freeMember ??
    forkableBlankPermanent ??
    permanentFallback ??
    members.find(candidate => candidate.role === 'member') ??
    members.find(m => !isBusyNow(m)) ??
    members[0]!;
  claimedInTick.add(chosen.id);
  ready.push({ workitem_id: item.id, title: item.title, work_revision: item.revision, member_id: chosen.id, forked: false, order: index });
 }
 for (const item of input.workitems) {
  if (!IN_FLIGHT.has(item.state) || item.accepted) continue;
  const unacceptedDeps = openDependencies(item);
  if (!unacceptedDeps.length) continue;
  // Non-cascading self-check rule: when all reopened upstream dependencies are only running a minor
  // broadcast self-check (`broadcast_self_check`), do NOT interrupt already-running downstream Workers
  // (who already received the same live broadcast steer). Only real structural reworks block in-flight work.
  const allMinorSelfCheck = unacceptedDeps.every(depId => byId.get(depId)?.meta?.reopen_mode === 'broadcast_self_check');
  if (allMinorSelfCheck) continue;
  // In-flight work whose upstream is no longer accepted must stop; the caller writes `blocked`.
  if (!blocked.some(entry => entry.workitem_id === item.id)) blocked.push({ workitem_id: item.id, reason: `dependencies_reopened:${unacceptedDeps.join(',')}` });
 }
 return { ready, blocked, unblocked, skipped, capacity: limit, active: active.size };
}

export interface DispatchRuntime { db: Database; submit(actor: Actor, projectId: string, input: CommandInput, key: string): Promise<DbRow>; processOne(owner: string): Promise<boolean> }

export interface DispatchOptions { project_id: string; owner: string; limit?: number }
/** An approval request the tick had to create because the ready set was blocked on policy. */
export interface DispatchApprovalRequest { workitem_id: string; command_id: string | null; request_id: string | null; status: string }
export interface DispatchOutcome {
 dispatched: { workitem_id: string; member_id: string; command_id: string; status: string; forked: boolean }[];
 /** Candidates that passed selection but failed dequeue revalidation; nothing was submitted for them. */
 rejected: { workitem_id: string; reason: string }[];
 blocked: { workitem_id: string; reason: string }[];
 unblocked: string[];
 skipped: SkippedWorkItem[];
 /** Approval requests created by this tick so a policy block shows up as a card, not as silence. */
 approval_requests: DispatchApprovalRequest[];
 capacity: number; active: number;
}

async function projection(runtime: DispatchRuntime, tenant: string, projectId: string): Promise<ProjectProjection> {
 const row = (await runtime.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0];
 requireRule(row?.data, 'project_not_found');
 return row!.data as ProjectProjection;
}

/** Reads the dispatch inputs from the projections; the ready-set itself stays pure. */
export async function loadDispatchInput(runtime: DispatchRuntime, tenant: string, projectId: string): Promise<ReadySetInput & { team_id: string | null }> {
 const data = await projection(runtime, tenant, projectId);
 // The reserved leader-planning entry is executed by the leader lane, never dispatched to members.
 const workitems = (data.workitems ?? []).filter(item => !isReservedSystemWorkitem(item.id));
 const teamId = (await runtime.db.query('SELECT team_id FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0]?.team_id as string | null ?? null;
 const activeWorkitems = new Set<string>();
 for (const row of (await runtime.db.query(`SELECT b.workitem_id FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
  WHERE a.tenant_id=$1 AND b.project_id=$2 AND a.writable`, [tenant, projectId])).rows) activeWorkitems.add(String(row.workitem_id));
 const revisions = new Map(workitems.map(item => [item.id, item.revision]));
 const openWorkitems = new Set<string>(), preferred = new Map<string, string>(), unreleasedPreferred = new Map<string, string>();
 // Order chronologically (`created_at ASC`) rather than `generation ASC` because `generation` is scoped per `binding_id`,
 // so an older replaced member's gen=2 binding must never overwrite a newer member's gen=1 binding.
 for (const row of (await runtime.db.query('SELECT workitem_id,member_id,work_revision,state FROM bindings WHERE tenant_id=$1 AND project_id=$2 ORDER BY created_at ASC, generation ASC, id ASC', [tenant, projectId])).rows) {
  const workitemId = String(row.workitem_id);
  preferred.set(workitemId, String(row.member_id));
  if (String(row.state) !== 'released') {
   unreleasedPreferred.set(workitemId, String(row.member_id));
   // A live (unreleased) binding at the current or newer revision means the item is still in-flight or awaiting review.
   if (Number(row.work_revision) >= Number(revisions.get(workitemId) ?? 0)) {
    openWorkitems.add(workitemId);
   }
  }
 }
 // An active/unreleased binding always takes precedence as the current owner over any previously released binding.
 for (const [workitemId, memberId] of unreleasedPreferred) {
  preferred.set(workitemId, memberId);
 }

 // In `sandbox_v1` projects, block re-dispatching a business workitem whose current revision has a terminal
 // failed/cancelled attempt awaiting `failure-reflection` and Leader recovery (prevents `lease_expired` from
 // racing into zombie retries concurrently with `__fail_reflect__`).
 const awaitingFailureRecovery = new Set<string>();
 if (data.workspace_mode === 'sandbox_v1') {
  for (const row of (
   await runtime.db.query(
    `SELECT DISTINCT b.workitem_id, b.work_revision
     FROM attempts a
     JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
     WHERE a.tenant_id=$1 AND b.project_id=$2 AND b.role='member'
       AND NOT a.writable AND a.phase IN ('failed', 'cancelled')
       AND COALESCE((a.recovery_cursor->>'user_stopped')::boolean, false) = false
       AND NOT EXISTS (
         SELECT 1 FROM attempts newer
         WHERE newer.tenant_id=a.tenant_id AND newer.binding_id=a.binding_id
           AND newer.binding_generation=a.binding_generation AND newer.epoch > a.epoch
       )`,
    [tenant, projectId],
   )
  ).rows) {
   const wid = String(row.workitem_id);
   if (isReservedSystemWorkitem(wid)) continue;
   const curRev = revisions.get(wid);
   if (curRev !== undefined && Number(row.work_revision) >= curRev) {
    awaitingFailureRecovery.add(wid);
   }
  }
 }
 const busyMembers = new Set<string>();
 const busyWorkitemsByMember = new Map<string, string[]>();
 for (const row of (await runtime.db.query("SELECT member_id, workitem_id FROM bindings WHERE tenant_id=$1 AND project_id=$2 AND role='member' AND state<>'released'", [tenant, projectId])).rows) {
  const mid = String(row.member_id);
  const wid = String(row.workitem_id);
  busyMembers.add(mid);
  const list = busyWorkitemsByMember.get(mid) ?? [];
  if (!list.includes(wid)) list.push(wid);
  busyWorkitemsByMember.set(mid, list);
 }
 const memberRows = teamId
  ? (
     await runtime.db.query(
      `SELECT m.id, m.role, p.is_blank_slate, p.roster_tier, p.specialty_tags
       FROM members m
       JOIN teams t ON t.tenant_id=m.tenant_id AND t.id=m.team_id
       LEFT JOIN member_profiles p ON p.tenant_id=m.tenant_id AND p.member_id=m.id
       WHERE m.tenant_id=$1 AND m.team_id=$2 AND m.lifecycle='active' AND t.lifecycle='active'
       ORDER BY m.id`,
      [tenant, teamId],
     )
    ).rows
  : [];
 const memberIds = memberRows.map(r => String(r.id));
 const skillRows = memberIds.length
  ? (
     await runtime.db.query(
      "SELECT member_id, slug FROM member_skills WHERE tenant_id=$1 AND member_id=ANY($2::text[]) AND status='active'",
      [tenant, memberIds],
     )
    ).rows
  : [];
 const skillsByMember = new Map<string, string[]>();
 for (const sr of skillRows) {
  const mid = String(sr.member_id);
  const arr = skillsByMember.get(mid) ?? [];
  arr.push(String(sr.slug));
  skillsByMember.set(mid, arr);
 }
 const members: ReadySetMember[] = memberRows.map(row => ({
  id: String(row.id),
  role: String(row.role),
  busy: busyMembers.has(String(row.id)),
  ...(busyWorkitemsByMember.get(String(row.id)) ? { busy_workitem_ids: busyWorkitemsByMember.get(String(row.id))! } : {}),
  ...(row.is_blank_slate !== null && row.is_blank_slate !== undefined ? { is_blank_slate: Boolean(row.is_blank_slate) } : {}),
  ...(row.roster_tier === 'reserve' || row.roster_tier === 'core' || row.roster_tier === 'ephemeral_fork'
    ? { roster_tier: row.roster_tier }
    : row.roster_tier === 'probationary'
      ? { roster_tier: 'core' as const }
      : {}),
  ...(Array.isArray(row.specialty_tags) ? { specialty_tags: row.specialty_tags.map(String) } : {}),
  ...(skillsByMember.get(String(row.id)) ? { skill_slugs: skillsByMember.get(String(row.id))! } : {}),
 }));
 const policyRows = (await runtime.db.query("SELECT scope,mode,barrier,fresh,version,epoch FROM policy_projections WHERE tenant_id=$1 AND scope IN ($2,'*')", [tenant, projectId])).rows;
 const global = policyRows.find(row => String(row.scope) === '*'), project = policyRows.find(row => String(row.scope) === projectId);
 const planDigest = String(data.plan_digest);
 const mode = (project?.mode ?? global?.mode ?? null) as string | null;
 // A project without its own policy row is not stale, it is unconfigured: freshness only applies to
 // the rows that exist, and the missing mode is handled as `request_approval` by `policyGate`.
 const policy = { mode, barrier: Boolean(global?.barrier) || Boolean(project?.barrier), fresh: (global ? Boolean(global.fresh) : true) && (project ? Boolean(project.fresh) : true), version: Number(project?.mode ? project.version : global?.version ?? 0), global_epoch: Number(global?.epoch ?? 0), project_epoch: Number(project?.epoch ?? 0), approved_targets: [] as string[], project_configured: Boolean(project) && project?.mode !== null };
 policy.approved_targets = (await loadApprovalCoverage(runtime, tenant, projectId, planDigest, policy.version)).targets;
 // The concurrency budget is one number for the deployment: active attempts in this project are
 // already part of the tenant-wide count, so the tick subtracts only the tenant-wide one.
 const activeAttempts = Number((await runtime.db.query('SELECT count(*)::int AS n FROM attempts WHERE tenant_id=$1 AND writable', [tenant])).rows[0]?.n ?? 0);
 return { workitems: workitems.map(item => ({ id: item.id, title: item.title, state: item.state, revision: item.revision, dependencies: [...item.dependencies], accepted: item.accepted, actions: (item.actions ?? []).map(entry => ({ action: entry.action, target: entry.target })), ...(item.meta ? { meta: item.meta } : {}) })), plan_digest: planDigest, active_workitem_ids: [...activeWorkitems], active_attempt_count: activeAttempts, open_workitem_ids: [...openWorkitems], awaiting_failure_recovery_ids: [...awaitingFailureRecovery], preferred_member_by_workitem: Object.fromEntries(preferred), approval_requests: await loadApprovalRequests(runtime, tenant, projectId, planDigest), members, policy, team_id: teamId };
}

/** Newest approval request per workitem under the current plan digest, in any state. */
export async function loadApprovalRequests(runtime: DispatchRuntime, tenant: string, projectId: string, planDigest: string): Promise<Record<string, ApprovalRequestRef>> {
 const rows = (await runtime.db.query('SELECT DISTINCT ON (workitem_id) id,workitem_id,state FROM approval_requests WHERE tenant_id=$1 AND project_id=$2 AND plan_digest=$3 AND workitem_id IS NOT NULL ORDER BY workitem_id,created_at DESC', [tenant, projectId, planDigest])).rows;
 return Object.fromEntries(rows.map(row => [String(row.workitem_id), { id: String(row.id), state: String(row.state) }]));
}

/** Actions and targets that live approvals cover for this plan digest and policy version. */
export async function loadApprovalCoverage(runtime: DispatchRuntime, tenant: string, projectId: string, planDigest: string, policyVersion: number): Promise<{ actions: string[]; targets: string[] }> {
 const approvals = (await runtime.db.query("SELECT data FROM approvals WHERE tenant_id=$1 AND project_id=$2 AND decision='approved' AND expires_at>clock_timestamp() ORDER BY created_at DESC LIMIT 5", [tenant, projectId])).rows;
 const actions = new Set<string>(), targets = new Set<string>();
 for (const row of approvals) {
  // Stored approvals keep the domain casing (`planDigest`); tolerate snake_case payloads too.
  const payload = row.data as { actions?: unknown; targets?: unknown; planDigest?: unknown; plan_digest?: unknown; policyVersion?: unknown; policy_version?: unknown };
  if (!Array.isArray(payload.actions) || !Array.isArray(payload.targets)) continue;
  if ((payload.planDigest ?? payload.plan_digest) !== planDigest) continue;
  if (Number(payload.policyVersion ?? payload.policy_version) !== policyVersion) continue;
  for (const action of payload.actions) if (typeof action === 'string') actions.add(action);
  for (const target of payload.targets) if (typeof target === 'string') targets.add(target);
 }
 return { actions: [...actions], targets: [...targets] };
}

/**
 * WBS-2.10 · dequeue revalidation. The ready set is a hint computed from one snapshot; the moment a
 * candidate is dequeued is where it becomes real, so policy mode/version/epoch, the plan digest, the
 * work revision and the approved actions/targets are all re-read and compared. A mismatch is a
 * refusal with a recorded reason, never a silent skip and never a stale dispatch.
 */
export async function revalidateCandidate(runtime: DispatchRuntime, tenant: string, projectId: string, candidate: ReadyCandidate, expected: { plan_digest: string; policy: ReadySetPolicy }): Promise<string | null> {
 const data = await projection(runtime, tenant, projectId);
 if (data.lifecycle !== 'active') return 'project_not_active';
 if (String(data.plan_digest) !== expected.plan_digest) return 'plan_digest_changed';
 const work = (data.workitems ?? []).find(item => item.id === candidate.workitem_id);
 if (!work) return 'workitem_missing';
 if (work.revision !== candidate.work_revision) return 'work_revision_changed';
 if (work.accepted || !EXECUTABLE.has(work.state)) return 'work_not_executable';
 const accepted = new Set((data.workitems ?? []).filter(item => item.accepted).map(item => item.id));
 if (work.dependencies.some(dep => !accepted.has(dep))) return 'dependencies_unaccepted';
 // Multi-replica race guard: refuse duplicate dispatch if a sibling replica already opened a live attempt or current-revision binding.
 const alreadyOpen = (
  await runtime.db.query(
   `SELECT 1 FROM bindings b
    WHERE b.tenant_id=$1 AND b.project_id=$2 AND b.workitem_id=$3
      AND (
        (b.state<>'released' AND b.work_revision>=$4)
        OR EXISTS (SELECT 1 FROM attempts a WHERE a.tenant_id=b.tenant_id AND a.binding_id=b.id AND a.binding_generation=b.generation AND a.writable)
      )
    LIMIT 1`,
   [tenant, projectId, candidate.workitem_id, candidate.work_revision],
  )
 ).rowCount;
 if (alreadyOpen) return 'attempt_already_active';
 const rows = (await runtime.db.query("SELECT scope,mode,barrier,fresh,version,epoch FROM policy_projections WHERE tenant_id=$1 AND scope IN ($2,'*')", [tenant, projectId])).rows;
 const global = rows.find(row => String(row.scope) === '*'), project = rows.find(row => String(row.scope) === projectId);
 if (global?.barrier || project?.barrier) return 'revocation_barrier';
 if ((global && !global.fresh) || (project && !project.fresh)) return 'policy_unproven';
 const mode = (project?.mode ?? global?.mode ?? null) as string | null;
 const version = Number(project?.mode ? project.version : global?.version ?? 0);
 if (mode !== expected.policy.mode) return 'policy_mode_changed';
 if (version !== expected.policy.version) return 'policy_version_changed';
 if (Number(global?.epoch ?? 0) !== expected.policy.global_epoch || Number(project?.epoch ?? 0) !== expected.policy.project_epoch) return 'policy_epoch_changed';
 // An unconfigured mode is admitted exactly like `request_approval`, never without an approval.
 if (mode !== null && mode !== 'permission_unconfigured' && mode !== 'request_approval') return null;
 // In request mode the approval must cover every action and target this dispatch would commit.
 const coverage = await loadApprovalCoverage(runtime, tenant, projectId, expected.plan_digest, version);
 const requiredActions = new Set<string>(['execute']), requiredTargets = new Set<string>([work.id]);
 for (const action of work.actions ?? []) { requiredActions.add(action.action); requiredTargets.add(action.target); }
 if ([...requiredActions].some(action => !coverage.actions.includes(action))) return 'approval_action_missing';
 if ([...requiredTargets].some(target => !coverage.targets.includes(target) && !coverage.targets.includes('*'))) return 'approval_target_missing';
 return null;
}

/**
 * Idempotency key for one assignment attempt. Keyed on the count of *released* bindings for this
 * workitem so concurrent replicas before any binding is released always produce the exact same
 * idempotency key, while a genuine retry after a binding release still gets a distinct key.
 */
async function assignmentKey(runtime: DispatchRuntime, tenant: string, projectId: string, candidate: ReadyCandidate): Promise<string> {
 const row = (await runtime.db.query("SELECT count(*)::int AS released_count FROM bindings WHERE tenant_id=$1 AND project_id=$2 AND workitem_id=$3 AND state='released'", [tenant, projectId, candidate.workitem_id])).rows[0];
 return boundedCommandKey(`dispatch:${projectId}:${candidate.workitem_id}:${candidate.work_revision}:${Number(row?.released_count ?? 0) + 1}`);
}

/**
 * Assignment is not done when the PM confirms the command: the `ScheduleAssignment` job still has to
 * claim the lane and open the attempt, so the tick drains that job before reporting the item.
 */
async function awaitAssignment(runtime: DispatchRuntime, tenant: string, commandId: string, owner: string): Promise<string> {
 for (let i = 0; i < 80; i++) {
  const state = (await runtime.db.query("SELECT state FROM outbox WHERE tenant_id=$1 AND kind='ScheduleAssignment' AND payload->>'command_id'=$2 ORDER BY id DESC LIMIT 1", [tenant, commandId])).rows[0]?.state;
  if (state === undefined) return 'missing';
  if (state === 'done' || state === 'dead') return String(state);
  if (!(await runtime.processOne(owner))) {
   if (state === 'pending' || state === 'claimed') {
    await delay(25);
    continue;
   }
   return 'pending';
  }
 }
 return 'pending';
}

/**
 * A policy block is never silent: an item that needs an approval gets a real `approval_requests`
 * row through the ordinary `RequestApproval` command, which emits `approval.requested` and feeds the
 * UI card. The key is derived from the plan digest, so one plan asks at most once per workitem.
 */
async function requestDispatchApproval(runtime: DispatchRuntime, a: Audit, actor: Actor, options: DispatchOptions, planDigest: string, item: ReadySetWorkItem): Promise<DispatchApprovalRequest> {
 const actions = new Set(['execute']), targets = new Set([item.id]);
 for (const entry of item.actions ?? []) { actions.add(entry.action); targets.add(entry.target); }
 try {
  const command = await runtime.submit(actor, options.project_id, { kind: 'RequestApproval', payload: { workitem_id: item.id, actions: [...actions], targets: [...targets], ttl_seconds: AUTO_APPROVAL_TTL_SECONDS, reason: `派发阻塞：${item.title} 需要审批覆盖后才能开始` } }, boundedCommandKey(`dispatch:approval-request:${options.project_id}:${item.id}:${planDigest}`));
  const status = await awaitCommandSettled(runtime, a.tenant, String(command.id), options.owner);
  const request = (await runtime.db.query('SELECT id,state FROM approval_requests WHERE tenant_id=$1 AND project_id=$2 AND workitem_id=$3 AND plan_digest=$4 ORDER BY created_at DESC LIMIT 1', [a.tenant, options.project_id, item.id, planDigest])).rows[0];
  return { workitem_id: item.id, command_id: String(command.id), request_id: request ? String(request.id) : null, status: request ? String(request.state) : status };
 } catch (error) {
  // A failed ask still reports itself: the skip keeps `request_approval` as its next action.
  return { workitem_id: item.id, command_id: null, request_id: null, status: error instanceof Error ? error.message : 'approval_request_failed' };
 }
}

/**
 * One controlled dispatch tick: re-block stale downstream work, then submit `AssignWorkItem` for
 * the deterministic ready set within the concurrency budget, and drain their outbox jobs.
 *
 * `ready_set_dispatched` is written only when the outcome actually changed: the control loop ticks
 * every second, so an unchanged payload would otherwise repeat the same event forever.
 */
export async function dispatchReadySet(runtime: DispatchRuntime, a: Audit, actor: Actor, options: DispatchOptions): Promise<DispatchOutcome> {
 const limit = options.limit ?? maxActiveAttempts();
 let inputs = await loadDispatchInput(runtime, a.tenant, options.project_id);
 // Dependency validity is reconciled before dispatch: stale downstream work stops, recovered work resumes.
 const recorded = await projection(runtime, a.tenant, options.project_id);
 const allowOnDemandHire = recorded.workspace_mode === 'sandbox_v1' && Boolean(inputs.team_id);
 // Budget left for this tick: deployment-wide writable attempts, not just this project's.
 const remaining = (): number => Math.max(0, limit - (inputs.active_attempt_count ?? inputs.active_workitem_ids.length));
 let decision = computeReadySet({ ...inputs, allow_on_demand_hire: allowOnDemandHire }, remaining());
 // Plan Confirmation Gate: a re-plan the user has not approved is not dispatched. Reserved system turns
 // (`__reflect__`, leader delivery) run through their own ticks and are unaffected.
 if (planAwaitsConfirmation(recorded)) return { dispatched: [], rejected: [], blocked: [], unblocked: [], skipped: decision.skipped, approval_requests: [], capacity: decision.capacity, active: decision.active };
 const promoted = decision.ready.filter(candidate => PROMOTABLE.has((recorded.workitems ?? []).find(item => item.id === candidate.workitem_id)?.state ?? '')).map(candidate => candidate.workitem_id);
 const reported = { blocked: decision.blocked, unblocked: [...new Set([...decision.unblocked, ...promoted])] };
 const transitions = new Map<string, string>();
 for (const entry of decision.blocked) transitions.set(entry.workitem_id, 'blocked');
 for (const id of reported.unblocked) transitions.set(id, 'ready');
 if (transitions.size) {
  const data = recorded;
  const items = (data.workitems ?? []).map(item => transitions.has(item.id) && item.state !== transitions.get(item.id) ? { ...item, state: transitions.get(item.id)! } : item);
  if (items.some((item, index) => item.state !== (data.workitems ?? [])[index]?.state)) {
   const key = boundedCommandKey(`dispatch:reconcile:${options.project_id}:r${data.plan_revision}:${[...transitions].sort().map(([id, state]) => `${id}=${state}`).join(',')}`);
   const reconciled = await runtime.submit(actor, options.project_id, { kind: 'RevisePlan', payload: { workitems: items } }, key);
   const status = await awaitCommandSettled(runtime, a.tenant, String(reconciled.id), options.owner);
   requireRule(status === 'confirmed', 'dispatch_reconcile_failed');
   await runtime.db.transaction(async c => { await appendEvent(c, a, options.project_id, 'workitems_reconciled', { blocked: reported.blocked, unblocked: reported.unblocked, command_id: String(reconciled.id) }); });
   inputs = await loadDispatchInput(runtime, a.tenant, options.project_id);
   decision = computeReadySet({ ...inputs, allow_on_demand_hire: allowOnDemandHire }, remaining());
  }
 }
 // In sandbox_v1 projects, materialize any on-demand blank-slate hires (unlimited real team members, zero blank-slate ephemeral forks).
 if (allowOnDemandHire && inputs.team_id) {
  let hiredCount = 0;
  for (const candidate of decision.ready) {
   const m = inputs.members.find(entry => entry.id === candidate.member_id);
   const needsOnDemandBlankHire =
    candidate.hire_blank_slate === true ||
    (candidate.forked && m?.is_blank_slate === true && !(inputs.preferred_member_by_workitem?.[candidate.workitem_id]));
   if (needsOnDemandBlankHire) {
    const hireReq = boundedCommandKey(`on-demand-hire:${options.project_id}:${candidate.workitem_id}:${candidate.work_revision}`);
    const hired = await hireMember(runtime.db, a, { teamId: inputs.team_id, requestId: hireReq });
    candidate.member_id = hired.member.id;
    candidate.forked = false;
    candidate.hire_blank_slate = false;
    hiredCount += 1;
   }
  }
  if (hiredCount > 0) {
   inputs = await loadDispatchInput(runtime, a.tenant, options.project_id);
  }
 }

 const dispatched: DispatchOutcome['dispatched'] = [], rejected: DispatchOutcome['rejected'] = [];
 for (const candidate of decision.ready) {
  // Dequeue revalidation: the ready set is a hint; only a fresh check may commit a dispatch.
  const invalid = await revalidateCandidate(runtime, a.tenant, options.project_id, candidate, { plan_digest: inputs.plan_digest, policy: inputs.policy });
  if (invalid) {
   rejected.push({ workitem_id: candidate.workitem_id, reason: invalid });
   await runtime.db.transaction(async c => { await appendEvent(c, a, options.project_id, 'dispatch_revalidation_failed', { workitem_id: candidate.workitem_id, work_revision: candidate.work_revision, reason: invalid, plan_digest: inputs.plan_digest, policy_mode: inputs.policy.mode, policy_version: inputs.policy.version }); });
   continue;
  }
  const command = await runtime.submit(actor, options.project_id, { kind: 'AssignWorkItem', payload: { member_id: candidate.member_id, workitem_id: candidate.workitem_id, work_revision: candidate.work_revision } }, await assignmentKey(runtime, a.tenant, options.project_id, candidate));
  const confirmed = await awaitCommandSettled(runtime, a.tenant, String(command.id), options.owner);
  const assignment = confirmed === 'confirmed' ? await awaitAssignment(runtime, a.tenant, String(command.id), options.owner) : confirmed;
  const status = assignment === 'done' ? 'confirmed' : assignment;
  dispatched.push({ workitem_id: candidate.workitem_id, member_id: candidate.member_id, command_id: String(command.id), status, forked: candidate.forked });
  if (status !== 'confirmed') break;
 }
 const approvalRequests: DispatchApprovalRequest[] = [];
 // Sandbox projects waiting at the project-level Plan Confirmation Gate use `PlanConfirmationBanner` (`POST /plan/confirm`) rather than per-item RequestApproval cards.
 const awaitingPlanGate = planAwaitsConfirmation(recorded);
 if (!awaitingPlanGate) {
  for (const [index, skip] of decision.skipped.entries()) {
   if (skip.next_action !== 'request_approval') continue;
   const item = inputs.workitems.find(candidate => candidate.id === skip.workitem_id), gate = item ? policyGate(inputs.policy, item.id) : null;
   if (!item || !gate) continue;
   const requested = await requestDispatchApproval(runtime, a, actor, options, inputs.plan_digest, item);
   approvalRequests.push(requested);
   // Report the ask in the same shape the next tick will read back from `approval_requests`.
   if (requested.request_id) decision.skipped[index] = policySkip(item.id, gate, { id: requested.request_id, state: requested.status });
  }
 }
 const payload = {
  dispatched: dispatched.map(entry => ({ workitem_id: entry.workitem_id, member_id: entry.member_id, command_id: entry.command_id, status: entry.status, forked: entry.forked })),
  rejected, ready: decision.ready.map(entry => entry.workitem_id), blocked: reported.blocked, unblocked: reported.unblocked,
  skipped: decision.skipped, capacity: decision.capacity, active: decision.active,
 };
 const prior = (await runtime.db.query("SELECT data FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind='ready_set_dispatched' ORDER BY seq DESC LIMIT 1", [a.tenant, options.project_id])).rows[0]?.data as unknown;
 if (prior === undefined || canonical(prior) !== canonical(payload)) await runtime.db.transaction(async c => { await appendEvent(c, a, options.project_id, 'ready_set_dispatched', payload); });
 return { dispatched, rejected, blocked: reported.blocked, unblocked: reported.unblocked, skipped: decision.skipped, approval_requests: approvalRequests, capacity: decision.capacity, active: decision.active };
}