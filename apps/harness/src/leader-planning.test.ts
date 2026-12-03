import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import { Database } from '@harness/db';
import { DomainError } from '@harness/domain';
import { testDatabase, destroyTestDatabase } from '../../../packages/db/src/testing.js';
import { createHarnessFixture } from './testing.js';
import { HarnessService } from './gateway.js';
import { ModelQueue } from './model-queue.js';
import { FixtureLeaderPlanner, type FixturePlannerMode } from './leader/fixture-planner.js';
import { activatableProjectsQuery, classifyMailbox, detectUnblocked, userCommandKinds, wakeKinds, wakeReasons, type MailboxEntry } from './leader/activation.js';
import { validateLeaderPlan, type LeaderPlanInput, type LeaderPlanProposal } from './leader/planner.js';
import type { HarnessLogger } from './context.js';
import type { Actor, ProjectProjection } from '@harness/contracts';
import { applyLeaderPlan, type LeaderPlanCommit } from './leader/apply-plan.js';
import { buildLeaderPlanInput, leaderPlanNeeded } from './leader/activation-attempt.js';
import { planReservedWorkitem } from './leader/reserved-workitem.js';
import { readRunView, runSummaryFromSnapshot } from './read-models/run-view.js';

type Logged = { event: string; data: Record<string, unknown> };
const SLOW_PLAN_MS = 200, TICK_BUDGET_MS = 50, OWNER = 'loop';

const planInput = (overrides: Partial<LeaderPlanInput> = {}): LeaderPlanInput => ({
 tenant: 'tenant', project_id: 'project',
 project: { name: 'Fixture project', lifecycle: 'active', plan_digest: 'plan-1', plan_revision: 1 },
 workitems: [], pending_mailbox: [{ id: 'm1', seq: '1', kind: 'UserCommandAccepted', text: '请规划这个项目' }],
 team: { id: 'team', name: 'Fixture team', leader_id: 'leader', members: [{ id: 'leader', name: 'leader', role: 'leader' }] },
 policy: { mode: 'full_access', version: 2 }, previous_plan_summary: null, leader: { epoch: 1, holder: 'pod' },
 ...overrides,
});
const proposal = (overrides: Partial<LeaderPlanProposal> = {}): LeaderPlanProposal => ({ workitems: [{ id: 'w1', title: '分析数据', acceptance_criteria: ['报告已提交'], depends_on: [] }], rationale: '先分析数据', ...overrides });
const rejectionCode = (input: LeaderPlanInput, value: LeaderPlanProposal): string => {
 const result = validateLeaderPlan(input, value);
 return result.ok ? 'ok' : result.code;
};

test('wake classification ignores logs and the leader’s own plan writes', () => {
 expect(classifyMailbox({ kind: 'UserCommandAccepted', payload: { kind: 'Message' } })).toBe('user_message');
 expect(classifyMailbox({ kind: 'UserCommandAccepted', payload: { kind: 'RevisePlan' } })).toBeNull();
 expect(classifyMailbox({ kind: 'ProjectRevisionObserved', payload: {} })).toBeNull();
 expect(classifyMailbox({ kind: 'OperationObserved', payload: {} })).toBeNull();
 expect(classifyMailbox({ kind: 'PmWebhookObserved', payload: {} })).toBe('external_pm_change');
 expect(classifyMailbox({ kind: 'WorkItemStateChanged', payload: {} })).toBe('workitem_state_changed');
 expect(classifyMailbox({ kind: 'WorkItemUnblocked', payload: {} })).toBe('workitem_unblocked');
 const merged = [{ id: 'a', seq: '1', kind: 'UserCommandAccepted', payload: { kind: 'Message' } }, { id: 'b', seq: '2', kind: 'WorkItemUnblocked', payload: {} }, { id: 'c', seq: '3', kind: 'OperationObserved', payload: {} }] as MailboxEntry[];
 expect(wakeReasons(merged)).toEqual(['user_message', 'workitem_unblocked']);
 expect(detectUnblocked([{ id: 'w1', state: 'blocked' }, { id: 'w2', state: 'blocked' }], [{ id: 'w1', state: 'ready' }, { id: 'w2', state: 'blocked' }])).toEqual(['w1']);
});

test('the SQL wake predicate and classifyMailbox agree', () => {
 // A tick must never admit a model task for a project whose pending entries cannot wake the leader.
 const sql = activatableProjectsQuery();
 const listed = (/m\.kind IN \(([^)]*)\)/.exec(sql)?.[1] ?? '').split(',').map(value => value.trim().replaceAll("'", '')).filter(Boolean);
 expect(listed.toSorted()).toEqual([...wakeKinds()].toSorted());
 expect(sql).toContain("m.payload->>'kind'=ANY($2::text[])");
 expect(sql).toContain("m.state<>'resolved'");
 for (const kind of userCommandKinds()) expect(classifyMailbox({ kind: 'UserCommandAccepted', payload: { kind } })).toBe('user_message');
 for (const kind of wakeKinds()) expect(classifyMailbox({ kind, payload: {} })).not.toBeNull();
 expect(classifyMailbox({ kind: 'UserCommandAccepted', payload: { kind: 'AssignWorkItem' } })).toBeNull();
});

test('host validation rejects every illegal plan shape with a stable code', () => {
 const input = planInput({ workitems: [{ id: 'old', title: '旧工作项', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false }] });
 expect(rejectionCode(input, proposal())).toBe('ok');
 expect(rejectionCode(input, proposal({ workitems: [] }))).toBe('leader_plan_empty');
 expect(rejectionCode(input, proposal({ workitems: Array.from({ length: 21 }, (_u, i) => ({ id: `w${i}`, title: `工作项 ${i}`, acceptance_criteria: ['通过'], depends_on: [] })) }))).toBe('leader_plan_too_large');
 expect(rejectionCode(input, proposal({ workitems: [{ id: 'w1', title: '   ', acceptance_criteria: ['通过'], depends_on: [] }] }))).toBe('leader_plan_title_missing');
 expect(rejectionCode(input, proposal({ workitems: [{ id: 'w1', title: '分析', acceptance_criteria: [], depends_on: [] }] }))).toBe('leader_plan_acceptance_missing');
 expect(rejectionCode(input, proposal({ workitems: [{ id: 'w1', title: '分析', acceptance_criteria: ['通过'], depends_on: ['ghost'] }] }))).toBe('leader_plan_dependency_unknown');
 expect(rejectionCode(input, proposal({ workitems: [{ id: 'w1', title: '分析', acceptance_criteria: ['通过'], depends_on: ['w2'] }, { id: 'w2', title: '实现', acceptance_criteria: ['通过'], depends_on: ['w1'] }] }))).toBe('leader_plan_dependency_cycle');
 expect(rejectionCode(input, proposal({ project_id: 'another-project' }))).toBe('leader_scope_violation');
 expect(rejectionCode(input, proposal({ create_team: true }))).toBe('leader_scope_violation');
 expect(rejectionCode(input, proposal({ team_id: 'another-team' }))).toBe('leader_scope_violation');
 expect(rejectionCode(input, proposal({ approves: true }))).toBe('leader_self_approval');
 expect(rejectionCode(input, proposal({ approval: { decision: 'approved' } }))).toBe('leader_self_approval');
 // An existing workitem may be referenced and is carried forward, never dropped.
 const accepted = validateLeaderPlan(input, proposal({ workitems: [{ id: 'old', title: '旧工作项 v2', acceptance_criteria: '通过', depends_on: [] }, { id: 'w2', title: '新工作项', acceptance_criteria: ['通过'], depends_on: ['old'] }] }));
 expect(accepted.ok).toBe(true);
 if (accepted.ok) {
  expect(accepted.plan.workitems.map(item => item.id)).toEqual(['old', 'w2']);
  expect(accepted.plan.workitems.find(item => item.id === 'w2')).toMatchObject({ revision: 1, state: 'proposed' });
 }
});

let f: Awaited<ReturnType<typeof createHarnessFixture>> | undefined;
let service: HarnessService | undefined;
let extra: Database | undefined;
afterEach(async () => {
 await service?.settleLeaderPlans();
 await service?.drainDecisions();
 await extra?.close();
 await f?.close();
 f = undefined; service = undefined; extra = undefined;
});

function recorder(): { events: Logged[]; logger: HarnessLogger } {
 const events: Logged[] = [];
 const push = (event: string, data: Record<string, unknown>): void => { events.push({ event, data }); };
 return { events, logger: { info: push, warn: push, error: push } };
}

async function start(planner: FixtureLeaderPlanner, options: { leaderLaneTtlMs?: number } = {}): Promise<{ events: Logged[] }> {
 f = await createHarnessFixture();
 const { events, logger } = recorder();
 service = new HarnessService({ db: f.db, pm: f.pm, tools: f.tools, objects: f.objects, logger, leaderPlanner: planner, modelQueue: new ModelQueue({ maxConcurrent: 2, maxQueued: 32, deadlineMs: 5000, logger }), ...options });
 return { events };
}
const userMessage = async (text = '请规划这个项目'): Promise<void> => { await f!.command({ kind: 'Message', payload: { text } }); };
const workitems = async (): Promise<{ id: string; title: string; state: string; dependencies: string[] }[]> =>
 (await f!.db.query("SELECT data->'workitems' AS items FROM project_projections WHERE tenant_id=$1 AND id=$2", [f!.actor.tenant, f!.projectId])).rows[0]!.items as { id: string; title: string; state: string; dependencies: string[] }[];
const events = async (kind: string): Promise<Record<string, unknown>[]> =>
 (await f!.db.query('SELECT data FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind=$3 ORDER BY seq', [f!.actor.tenant, f!.projectId, kind])).rows.map(row => row.data as Record<string, unknown>);

test('a user message wakes the lane once and the plan lands in the PM projection', async () => {
 const { events: logged } = await start(new FixtureLeaderPlanner());
 await userMessage();
 expect(await service!.tickLeaderPlanning(OWNER)).toBe(1);
 await service!.settleLeaderPlans();
 // One activation, one model task: the merged mailbox batch runs the planner exactly once.
 expect(logged.filter(entry => entry.event === 'model_task' && entry.data.label === 'leader_plan')).toHaveLength(1);
 const items = await workitems();
 expect(items).toHaveLength(1);
 expect(items[0]).toMatchObject({ id: 'plan-1', title: '规划工作项 1', state: 'ready', dependencies: [] });
 const recorded = await events('plan.recorded');
 expect(recorded).toHaveLength(1);
 expect(recorded[0]).toMatchObject({ workitem_count: 1, rationale: expect.stringContaining('待处理消息'), holder: OWNER, epoch: 1 });
 expect(String(recorded[0]!.plan_digest)).toMatch(/^sha256:/);
 expect(recorded[0]!.workitems).toEqual([expect.objectContaining({ id: 'plan-1', acceptance_criteria: ['工作项 1 的产物已通过验收检查', '工作项 1 的证据已登记'] })]);
 // The plan command went through the normal command/outbox path, not around it.
 const command = (await f!.db.query("SELECT kind,status FROM commands WHERE kind='RevisePlan'")).rows;
 expect(command).toEqual([{ kind: 'RevisePlan', status: 'confirmed' }]);
 // A second pass consumes the plan's own write events without planning again.
 expect(await service!.tickLeaderPlanning(OWNER)).toBe(0);
 await service!.settleLeaderPlans();
 expect(await events('plan.recorded')).toHaveLength(1);
 expect(await workitems()).toHaveLength(1);
});

test('merged wake: several pending mailbox entries produce a single activation', async () => {
 await start(new FixtureLeaderPlanner());
 await userMessage('请规划这个项目');
 await userMessage('补充一个验收标准');
 const pending = (await f!.db.query('SELECT seq FROM mailbox WHERE tenant_id=$1 ORDER BY seq', [f!.actor.tenant])).rows.map(row => String(row.seq));
 expect(pending.length).toBeGreaterThanOrEqual(2);
 expect(await service!.tickLeaderPlanning(OWNER)).toBe(1);
 await service!.settleLeaderPlans();
 expect(await events('plan.recorded')).toHaveLength(1);
 const lane = (await f!.db.query('SELECT mailbox_cursor,holder FROM leader_sessions WHERE tenant_id=$1 AND project_id=$2', [f!.actor.tenant, f!.projectId])).rows[0]!;
 // The cursor only advances to the entries the activation consumed.
 expect(String(lane.mailbox_cursor)).toBe(pending.at(-1));
 expect(lane.holder).toBeNull();
 expect(await service!.tickLeaderPlanning(OWNER)).toBe(0);
});

test('a blocked workitem that becomes executable wakes the lane once', async () => {
 await start(new FixtureLeaderPlanner());
 const blocked = { id: 'blocked-work', title: '等待依赖', revision: 1, state: 'blocked' as const, dependencies: [], evidence: [], accepted: false };
 // Creating the project is a user command: it wakes the lane exactly once, then the lane goes quiet.
 await service!.drainLeaderPlans(OWNER);
 expect(await events('plan.recorded')).toHaveLength(1);
 expect(await service!.tickLeaderPlanning(OWNER)).toBe(0);
 await f!.plan([blocked]);
 // The lane's own RevisePlan write is not a wake reason.
 await service!.drainLeaderPlans(OWNER);
 expect(await events('plan.recorded')).toHaveLength(1);
 expect(await service!.tickLeaderPlanning(OWNER)).toBe(0);
 await f!.plan([{ ...blocked, state: 'ready' }]);
 expect((await f!.db.query("SELECT payload FROM mailbox WHERE tenant_id=$1 AND kind='WorkItemUnblocked'", [f!.actor.tenant])).rows.map(row => row.payload)).toEqual([{ workitem_id: 'blocked-work', from: 'blocked', to: 'ready' }]);
 expect(await service!.tickLeaderPlanning(OWNER)).toBe(1);
 await service!.settleLeaderPlans();
 expect(await events('plan.recorded')).toHaveLength(2);
 const items = await workitems();
 expect(items.map(item => item.id)).toEqual(['blocked-work', 'plan-1', 'plan-2']);
 expect(items.find(item => item.id === 'plan-2')?.dependencies).toEqual(['plan-1']);
});

test('the lane is single-holder per project and parallel across projects', async () => {
 await start(new FixtureLeaderPlanner());
 await userMessage();
 const a = { tenant: f!.actor.tenant, actor: 'test', correlation: randomUUID() };
 await service!.claimLeader(a, f!.projectId, 'pod-a', 30000);
 await expect(service!.claimLeader(a, f!.projectId, 'pod-b', 30000)).rejects.toMatchObject({ code: 'leader_lane_busy' });
 // A second project runs its own lane in parallel; the pending entry of project 1 does not block it.
 await f!.command({ kind: 'CreateProject', payload: { name: 'Second project', team_id: f!.team.teamId, user_choice: 'new' } }, 'project-b');
 await service!.claimLeader(a, 'project-b', 'pod-b', 30000);
 expect((await f!.db.query('SELECT project_id,holder FROM leader_sessions ORDER BY project_id')).rows).toEqual([{ project_id: 'project', holder: 'pod-a' }, { project_id: 'project-b', holder: 'pod-b' }]);
});

test('a 200ms planner never blocks the control loop, so a revoke tick stays fast', async () => {
 let started = (): void => {};
 const running = new Promise<void>(resolve => { started = resolve; });
 await start(new FixtureLeaderPlanner({ delayMs: SLOW_PLAN_MS, onStart: started }));
 await userMessage();
 const admitStart = performance.now();
 expect(await service!.tickLeaderPlanning(OWNER)).toBe(1);
 const admitMs = performance.now() - admitStart;
 expect(admitMs).toBeLessThan(TICK_BUDGET_MS);
 await running;
 expect(service!.modelQueue.stats.running).toBe(1);
 expect(service!.leaderPlansPending).toBe(1);
 await service!.revoke(f!.actor, '*', `revoke-${randomUUID()}`);
 const tickStart = performance.now();
 const ticked = await service!.processOne('loop');
 const tickMs = performance.now() - tickStart;
 expect(ticked).toBe(true);
 expect(tickMs).toBeLessThan(TICK_BUDGET_MS);
 // A second pass must not double-admit the same lane while the planner is in flight.
 expect(await service!.tickLeaderPlanning(OWNER)).toBe(0);
 console.log(JSON.stringify({ slow_planner_ms: SLOW_PLAN_MS, admit_ms: Number(admitMs.toFixed(1)), revoke_tick_ms: Number(tickMs.toFixed(1)) }));
 expect((await f!.db.query("SELECT state FROM outbox WHERE kind='RevokePolicy'")).rows.map(row => row.state)).toEqual(['done']);
 await service!.settleLeaderPlans();
 expect(service!.leaderPlansPending).toBe(0);
 expect(await workitems()).toHaveLength(1);
});

const ILLEGAL: { mode: FixturePlannerMode; code: string; options?: { workitems: number } }[] = [
 { mode: 'empty', code: 'leader_plan_empty' },
 { mode: 'cycle', code: 'leader_plan_dependency_cycle', options: { workitems: 3 } },
 { mode: 'unknown_dependency', code: 'leader_plan_dependency_unknown' },
 { mode: 'cross_project', code: 'leader_scope_violation' },
 { mode: 'self_approval', code: 'leader_self_approval' },
 { mode: 'oversized', code: 'leader_plan_too_large' },
];
for (const { mode, code, options } of ILLEGAL) {
 test(`an invalid ${mode} plan is rejected whole and the mailbox stays unconsumed`, async () => {
  await start(new FixtureLeaderPlanner({ mode, ...options }));
  await userMessage();
  expect(await service!.tickLeaderPlanning(OWNER)).toBe(1);
  await service!.settleLeaderPlans();
  expect(await workitems()).toHaveLength(0);
  const rejected = await events('leader_plan_rejected');
  expect(rejected.map(entry => entry.code)).toEqual([code]);
  const failed = await events('leader_plan_failed');
  expect(failed.map(entry => entry.code)).toEqual([code]);
  // No plan command was written and the wake entry is still unexamined for the next tick.
  expect((await f!.db.query("SELECT count(*)::int AS n FROM commands WHERE kind='RevisePlan'")).rows[0]).toMatchObject({ n: 0 });
  const lane = (await f!.db.query('SELECT mailbox_cursor,holder FROM leader_sessions WHERE tenant_id=$1 AND project_id=$2', [f!.actor.tenant, f!.projectId])).rows[0]!;
  expect(String(lane.mailbox_cursor)).toBe('0');
  expect(lane.holder).toBeNull();
  const unconsumed = (await f!.db.query("SELECT state FROM mailbox WHERE tenant_id=$1 AND kind='UserCommandAccepted'", [f!.actor.tenant])).rows.map(row => row.state);
  expect(unconsumed.length).toBeGreaterThan(0);
  expect(unconsumed.every(state => state === 'accepted')).toBe(true);
 });
}

test('a plan from a superseded epoch holder is rejected and recorded', async () => {
 await start(new FixtureLeaderPlanner({ delayMs: SLOW_PLAN_MS }), { leaderLaneTtlMs: 60 });
 await userMessage();
 expect(await service!.tickLeaderPlanning(OWNER)).toBe(1);
 const a = { tenant: f!.actor.tenant, actor: 'test', correlation: randomUUID() };
 // The lease expires while the planner runs; a new holder takes the lane at a higher epoch.
 await new Promise(resolve => setTimeout(resolve, 90));
 await service!.claimLeader(a, f!.projectId, 'other-pod', 30000);
 await service!.settleLeaderPlans();
 const stale = await events('leader_epoch_stale');
 expect(stale).toHaveLength(1);
 expect(stale[0]).toMatchObject({ expected_epoch: 1, current_epoch: 2, holder: OWNER, current_holder: 'other-pod' });
 expect(await events('plan.recorded')).toHaveLength(0);
 expect(await workitems()).toHaveLength(0);
 expect((await f!.db.query("SELECT count(*)::int AS n FROM commands WHERE kind='RevisePlan'")).rows[0]).toMatchObject({ n: 0 });
 // The stale holder never reclaims the lane that another holder owns.
 expect((await f!.db.query('SELECT holder,epoch FROM leader_sessions WHERE tenant_id=$1 AND project_id=$2', [f!.actor.tenant, f!.projectId])).rows[0]).toMatchObject({ holder: 'other-pod', epoch: 2 });
});

test('a stale actor cannot commit a plan even when the proposal itself is valid', async () => {
 await start(new FixtureLeaderPlanner());
 await userMessage();
 const { applyLeaderPlan } = await import('./leader/apply-plan.js');
 const actor: Actor = { tenant: f!.actor.tenant, id: 'leader-planner', role: 'user', projects: [f!.projectId], canApprove: true };
 const input = planInput({ workitems: [] });
 await expect(applyLeaderPlan(service!, { tenant: f!.actor.tenant, actor: 'leader', correlation: randomUUID() }, actor, input, proposal(), { owner: OWNER, epoch: 1, holder: OWNER })).rejects.toBeInstanceOf(DomainError);
 await expect(applyLeaderPlan(service!, { tenant: f!.actor.tenant, actor: 'leader', correlation: randomUUID() }, { ...actor, canApprove: false }, input, proposal({ project_id: 'other' }), { owner: OWNER, epoch: 1, holder: OWNER })).rejects.toMatchObject({ code: 'leader_scope_violation' });
 expect((await f!.db.query("SELECT count(*)::int AS n FROM commands WHERE kind='RevisePlan'")).rows[0]).toMatchObject({ n: 0 });
});

// Keep the imports referenced so the file documents which helper each assertion relies on.
void testDatabase; void destroyTestDatabase; void extra;
const projectionData = async (): Promise<ProjectProjection> =>
 (await f!.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [f!.actor.tenant, f!.projectId])).rows[0]!.data as ProjectProjection;
const leaderActor = (): Actor => ({ ...f!.actor, id: 'leader-lane', projects: [f!.projectId], canApprove: false });
/** Lands a proposal the way a settled leader attempt does: validated input plus the proposal. */
async function apply(proposal: LeaderPlanProposal, epoch = 1): Promise<LeaderPlanCommit> {
 const input = await buildLeaderPlanInput(f!.db, f!.actor.tenant, f!.projectId, [], { epoch, holder: OWNER });
 return applyLeaderPlan(service!, f!.a, leaderActor(), input, proposal, { owner: OWNER, epoch, holder: OWNER });
}

/**
 * BUG-PLAN-CHURN: a leader that re-plans without new input usually re-proposes the plan it can already
 * see. That is not a revision: no workitems are added, no `RevisePlan` is written and `plan_revision`
 * does not move — the only thing recorded is that the plan was re-validated and changed nothing.
 */
test('re-applying the same plan digest adds no workitems and keeps the revision unchanged', async () => {
 await start(new FixtureLeaderPlanner());
 await f!.plan([
  { id: 'w1', title: '分析需求', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false },
  { id: 'w2', title: '实现方案', revision: 1, state: 'proposed', dependencies: ['w1'], evidence: [], accepted: false },
 ]);
 const before = await projectionData();
 const proposal: LeaderPlanProposal = { workitems: before.workitems.map(item => ({ id: item.id, title: item.title, acceptance_criteria: ['通过'], depends_on: item.dependencies })), rationale: '维持现有计划' };
 const first = await apply(proposal);
 expect(first).toMatchObject({ command_id: '', plan_revision: before.plan_revision, idempotent_replay: true });
 const after = await projectionData();
 expect(after.plan_revision).toBe(before.plan_revision);
 expect(after.workitems).toEqual(before.workitems);
 // The same proposal again (a second idle planning turn) still changes nothing.
 const second = await apply(proposal, 2);
 expect(second.plan_revision).toBe(before.plan_revision);
 expect((await projectionData()).workitems).toEqual(before.workitems);
 expect((await f!.db.query("SELECT count(*)::int AS n FROM commands WHERE tenant_id=$1 AND kind='RevisePlan'", [f!.actor.tenant])).rows[0]!.n).toBe(1);
 expect(await events('plan.recorded')).toEqual([expect.objectContaining({ changed: false, command_id: null }), expect.objectContaining({ changed: false, command_id: null })]);
});

/**
 * BUG-PLAN-CHURN: a plan is the whole current plan. Old items the new plan no longer names are marked
 * `superseded` (terminal, out of every open count) instead of being carried as open work forever, while
 * accepted history and anything the new plan still depends on stay live.
 */
test('a new plan replaces the old one: unstarted items become superseded and accepted items survive', async () => {
 await start(new FixtureLeaderPlanner());
 await f!.plan([
  { id: 'accepted', title: '已完成', revision: 1, state: 'done', dependencies: [], evidence: ['snapshot:1'], accepted: true },
  { id: 'stale', title: '未开始', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false },
  { id: 'dependency', title: '仍被依赖', revision: 1, state: 'blocked', dependencies: [], evidence: [], accepted: false },
 ]);
 const before = await projectionData();
 const commit = await apply({ workitems: [
  { id: 'fresh', title: '新计划项', acceptance_criteria: ['通过'], depends_on: ['dependency'] },
 ], rationale: '按新的验收口径重排计划' });
 expect(commit.plan_revision).toBe(before.plan_revision + 1);
 const items = (await projectionData()).workitems;
 expect(items.find(item => item.id === 'accepted')).toMatchObject({ accepted: true, state: 'done' });
 expect(items.find(item => item.id === 'stale')).toMatchObject({ accepted: false, state: 'superseded', revision: 2 });
 // Still referenced by the new plan: kept live so the plan stays executable.
 expect(items.find(item => item.id === 'dependency')).toMatchObject({ state: 'blocked' });
 expect(items.find(item => item.id === 'fresh')).toMatchObject({ state: 'proposed', dependencies: ['dependency'] });
 expect(items.map(item => item.id)).toEqual(['accepted', 'stale', 'dependency', 'fresh']);
 // Superseded work is no longer open work, and the accepted item is still counted.
 const summary = await runSummaryFromSnapshot(await readRunView(f!.db, f!.actor.tenant, f!.projectId));
 expect(summary.counts).toMatchObject({ workitems_total: 3, workitems_accepted: 1 });
});

/**
 * Reserved system items (`__reflect__:*`, `__leader_deliver__`) are created by control-loop ticks, so a
 * plan proposal never mentions them. Superseding them on every re-plan killed the reflection turn they
 * still owed: the item became terminal and the tick could only fail on it forever.
 */
test('a plan revision never supersedes reserved system workitems it does not mention', async () => {
 await start(new FixtureLeaderPlanner());
 await f!.plan([
  { id: 'business', title: '业务项', revision: 1, state: 'done', dependencies: [], evidence: ['snapshot:1'], accepted: true },
  { id: '__reflect__:business:attempt-1', title: '复盘', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false },
  { id: '__leader_deliver__', title: '最终交付', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false },
 ]);
 const commit = await apply({ workitems: [{ id: 'fresh', title: '新计划项', acceptance_criteria: ['通过'], depends_on: [] }], rationale: '重排计划' });
 expect(commit.plan_revision).toBeGreaterThan(0);
 const items = (await projectionData()).workitems;
 expect(items.find(item => item.id === '__reflect__:business:attempt-1')).toMatchObject({ state: 'ready', revision: 1 });
 expect(items.find(item => item.id === '__leader_deliver__')).toMatchObject({ state: 'ready', revision: 1 });
 expect(items.find(item => item.id === 'fresh')).not.toMatchObject({ state: 'superseded' });
});

test('a reserved turn is reused when executable and re-declared at revision + 1 when it is not', () => {
 const live = [
  { id: '__reflect__:w1:a1', title: '复盘', revision: 2, state: 'ready', dependencies: ['stale-dep'], evidence: [], accepted: false },
 ];
 const reused = planReservedWorkitem(live, { id: '__reflect__:w1:a1', title: '复盘' });
 expect(reused).toMatchObject({ revision: 2, changed: false });
 expect(reused.workitems[0]!.dependencies).toEqual(['stale-dep']);

 const superseded = [{ ...live[0]!, state: 'superseded', revision: 2 }];
 const reDeclared = planReservedWorkitem(superseded, { id: '__reflect__:w1:a1', title: '复盘', meta: { description: 'd', acceptance_criteria: ['c'] } });
 expect(reDeclared).toMatchObject({ revision: 3, changed: true });
 expect(reDeclared.workitems[0]).toMatchObject({ state: 'ready', revision: 3, dependencies: [], accepted: false, meta: { description: 'd' } });

 const missing = planReservedWorkitem([], { id: '__leader_deliver__', title: '交付' });
 expect(missing).toMatchObject({ revision: 1, changed: true });
 expect(missing.workitems).toHaveLength(1);
});

/**
 * BUG-PLAN-CHURN: dispatch writes one `RequestApproval` per gated item and review writes `RecordResult`;
 * both are `UserCommandAccepted` mailbox entries. Reading them as new input made every accepted item or
 * approval request rewrite the whole plan, so the plan grew on its own output. Only new intent re-plans.
 */
test('approvals and results are bookkeeping: they never ask for another plan', async () => {
 await start(new FixtureLeaderPlanner());
 const entry = (kind: string): MailboxEntry[] => [{ id: 'm1', seq: '1', kind: 'UserCommandAccepted', payload: { kind } }];
 expect(await leaderPlanNeeded(f!.db, f!.actor.tenant, f!.projectId, [])).toBe(true);
 await f!.plan([{ id: 'w1', title: '分析需求', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false }]);
 const live = await projectionData();
 await apply({ workitems: live.workitems.map(item => ({ id: item.id, title: item.title, acceptance_criteria: ['通过'], depends_on: item.dependencies })), rationale: '基线计划' });
 expect(await events('plan.recorded')).toHaveLength(1);
 expect(await leaderPlanNeeded(f!.db, f!.actor.tenant, f!.projectId, entry('RequestApproval'))).toBe(false);
 expect(await leaderPlanNeeded(f!.db, f!.actor.tenant, f!.projectId, entry('RecordResult'))).toBe(false);
 expect(await leaderPlanNeeded(f!.db, f!.actor.tenant, f!.projectId, entry('AssignWorkItem'))).toBe(false);
 expect(await leaderPlanNeeded(f!.db, f!.actor.tenant, f!.projectId, entry('Message'))).toBe(true);
 expect(await leaderPlanNeeded(f!.db, f!.actor.tenant, f!.projectId, entry('CreateProject'))).toBe(true);
 expect(await leaderPlanNeeded(f!.db, f!.actor.tenant, f!.projectId, [{ id: 'm2', seq: '2', kind: 'PmWebhookObserved', payload: {} }])).toBe(true);

 // Single transient rework is handled in-place (`revision + 1` -> `ready`); only repeated rework (>= 2) wakes Leader.
 await f!.db.query(
  "INSERT INTO project_events(tenant_id,project_id,kind,actor_id,correlation_id,data) VALUES ($1,$2,'leader_review','leader','c1',$3)",
  [f!.actor.tenant, f!.projectId, JSON.stringify({ work_item_id: 'w1', decision: 'rework', reason: '缺交付物' })],
 );
 expect(await leaderPlanNeeded(f!.db, f!.actor.tenant, f!.projectId, [{ id: 'm3', seq: '3', kind: 'ExecutionSettled', payload: {} }])).toBe(false);
 await f!.db.query(
  "INSERT INTO project_events(tenant_id,project_id,kind,actor_id,correlation_id,data) VALUES ($1,$2,'leader_review','leader','c2',$3)",
  [f!.actor.tenant, f!.projectId, JSON.stringify({ work_item_id: 'w1', decision: 'rework', reason: '再次缺交付物' })],
 );
 expect(await leaderPlanNeeded(f!.db, f!.actor.tenant, f!.projectId, [{ id: 'm4', seq: '4', kind: 'ExecutionSettled', payload: {} }])).toBe(true);
});

test('sandbox_v1 plan revision replaces dependencies cleanly on stable IDs and rejects parallel overlapping output_paths', () => {
 const sandboxInput = planInput({
  project: { name: 'Sandbox proj', lifecycle: 'active', plan_digest: 'd1', plan_revision: 2, workspace_mode: 'sandbox_v1' },
  workitems: [
   { id: 't1b', title: 'T1b 合流大任务', revision: 1, state: 'paused', dependencies: [], evidence: [], accepted: false },
   { id: 't11', title: 'T11 主报告 v1', revision: 1, state: 'blocked', dependencies: ['t1b'], evidence: [], accepted: false },
  ],
 });
 // Split t1b -> t1b-1 + t1b-2 while keeping stable id 't11' with updated title and replaced dependency!
 const splitRes = validateLeaderPlan(sandboxInput, {
  workitems: [
   { id: 't1b-1', title: 'T1b-1 骨架', acceptance_criteria: ['ok'], depends_on: [] },
   { id: 't1b-2', title: 'T1b-2 入库', acceptance_criteria: ['ok'], depends_on: ['t1b-1'] },
   { id: 't11', title: 'T11 主报告 v2（升版标题）', acceptance_criteria: ['ok'], depends_on: ['t1b-2'] },
  ],
  rationale: '拆分过重上游并原地保留 T11 身份',
 });
 expect(splitRes.ok).toBe(true);
 if (splitRes.ok) {
  expect(splitRes.plan.superseded).toEqual(['t1b']);
  const updatedT11 = splitRes.plan.workitems.find(w => w.id === 't11');
  expect(updatedT11).toMatchObject({ id: 't11', title: 'T11 主报告 v2（升版标题）', dependencies: ['t1b-2'] });
 }

 // Parallel overlapping output_paths rejected
 const overlapRes = validateLeaderPlan(sandboxInput, {
  workitems: [
   { id: 'a', title: 'A', acceptance_criteria: ['ok'], depends_on: [], output_paths: ['shared/api.ts'] },
   { id: 'b', title: 'B', acceptance_criteria: ['ok'], depends_on: [], output_paths: ['shared'] },
  ],
  rationale: '重叠路径',
 });
 expect(overlapRes).toMatchObject({ ok: false, code: 'overlapping_parallel_output_paths' });
});
