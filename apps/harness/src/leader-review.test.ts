import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import { testDatabase, destroyTestDatabase } from '../../../packages/db/src/testing.js';
import type { Actor } from '@harness/contracts';
import { createHarnessFixture } from './testing.js';
import { HarnessService } from './gateway.js';
import { FixtureLeaderPlanner } from './leader/fixture-planner.js';
import { deterministicReview, ModelLeaderReviewer, reapplyLostAcceptances, reviewSettledResult, type LeaderReview, type LeaderReviewer } from './leader/review.js';
import { applyLeaderPlan } from './leader/apply-plan.js';
import { buildLeaderPlanInput } from './leader/activation-attempt.js';
import type { LeaderPlanProposal } from './leader/planner.js';
import { readRunView, runSummaryFromSnapshot } from './read-models/run-view.js';
import type { ProjectProjection, WorkItemProjection } from '@harness/contracts';

const OWNER = 'loop';
const work = (id: string, state: 'ready' | 'proposed' = 'ready', dependencies: string[] = []): WorkItemProjection =>
 ({ id, title: `工作项 ${id}`, revision: 1, state, dependencies, evidence: [], accepted: false });

let f: Awaited<ReturnType<typeof createHarnessFixture>> | undefined;
let service: HarnessService | undefined;
afterEach(async () => {
 await service?.settleLeaderPlans();
 await f?.close();
 f = undefined; service = undefined;
});

async function start(): Promise<void> {
 f = await createHarnessFixture();
 service = new HarnessService({ db: f.db, pm: f.pm, tools: f.tools, objects: f.objects, leaderPlanner: new FixtureLeaderPlanner(), logger: { info: () => {}, warn: () => {}, error: () => {} } });
}
const actor = (): Actor => ({ ...f!.actor, id: 'leader-lane', canApprove: false });
const audit = () => ({ tenant: f!.actor.tenant, actor: 'test', correlation: randomUUID() });
const items = async (): Promise<WorkItemProjection[]> =>
 (await f!.db.query("SELECT data->'workitems' AS items FROM project_projections WHERE tenant_id=$1 AND id=$2", [f!.actor.tenant, f!.projectId])).rows[0]!.items as WorkItemProjection[];
const events = async (kind: string): Promise<Record<string, unknown>[]> =>
 (await f!.db.query('SELECT data FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind=$3 ORDER BY seq', [f!.actor.tenant, f!.projectId, kind])).rows.map(row => row.data as Record<string, unknown>);
const attemptOf = async (commandId: string): Promise<string> =>
 String((await f!.db.query("SELECT id FROM attempts WHERE tenant_id=$1 AND recovery_cursor->>'request_id'=$2", [f!.actor.tenant, commandId])).rows[0]?.id ?? '');
/** The run-summary the API and the UI read, so the acceptance is asserted on the public counts too. */
const summary = async () => runSummaryFromSnapshot(await readRunView(f!.db, f!.actor.tenant, f!.projectId));
/** Settles an attempt the way a worker would: evidence published, attempt no longer writable. */
async function settle(attemptId: string, evidence: string[] = []): Promise<void> {
 await f!.db.query("UPDATE attempts SET phase='succeeded',writable=false,recovery_cursor=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2", [f!.actor.tenant, attemptId, { mailbox_highwater: '0', evidence: [...evidence, `snapshot:snap-${attemptId}`] }]);
}
const dispatch = async () => (await service!.tickReadyDispatch(OWNER, f!.actor.tenant, [f!.projectId]))[0]!;

test('a settled attempt is evidence only: nothing is accepted before the leader reviews it', async () => {
 await start();
 await f!.plan([work('w1')]);
 const first = await dispatch();
 expect(first.dispatched).toHaveLength(1);
 expect(first.dispatched[0]).toMatchObject({ workitem_id: 'w1', status: 'confirmed' });
 const attemptId = await attemptOf(first.dispatched[0]!.command_id);
 expect((await items())[0]).toMatchObject({ id: 'w1', state: 'in_progress', accepted: false });
 await settle(attemptId);
 // A settled attempt with an open binding must not be dispatched again...
 const second = await dispatch();
 expect(second.dispatched).toHaveLength(0);
 // ...and it is definitely not accepted: only a review may write that.
 expect((await items())[0]).toMatchObject({ state: 'in_progress', accepted: false });
 expect(await events('leader_review')).toHaveLength(0);
 const reviews = await service!.tickLeaderReview(OWNER, f!.actor.tenant);
 expect(reviews).toHaveLength(1);
 expect(reviews[0]).toMatchObject({ decision: 'accept', workitem_id: 'w1', attempt_id: attemptId, work_revision: 1, idempotent_replay: false });
 expect((await items())[0]).toMatchObject({ id: 'w1', state: 'done', accepted: true });
 const recorded = await events('leader_review');
 expect(recorded).toHaveLength(1);
 expect(recorded[0]).toMatchObject({ decision: 'accept', attempt_id: attemptId, reviewer: 'fixture' });
 // Replaying the review tick and the dispatch tick changes nothing.
 expect(await service!.tickLeaderReview(OWNER, f!.actor.tenant)).toHaveLength(0);
 expect((await dispatch()).dispatched).toHaveLength(0);
 expect((await f!.db.query("SELECT state FROM bindings WHERE tenant_id=$1 AND project_id=$2 AND workitem_id='w1'", [f!.actor.tenant, f!.projectId])).rows).toEqual([{ state: 'released' }]);
});

test('deterministic review accepts only with evidence and states why it does not', () => {
 const input = { project: { id: 'p', name: 'p', plan_digest: 'd', plan_revision: 1 }, workitem: { id: 'w', title: 'w', revision: 1, state: 'in_progress', dependencies: [], acceptance_criteria: ['报告已提交'], evidence: [] }, attempt: { id: 'a', phase: 'succeeded', work_revision: 1, evidence: [] } };
 expect(deterministicReview(input)).toMatchObject({ decision: 'rework', required_changes: ['提供满足「报告已提交」的证据'] });
 expect(deterministicReview({ ...input, attempt: { ...input.attempt, evidence: ['snapshot:1'] } })).toMatchObject({ decision: 'accept' });
 // Without criteria the rule still accepts proven evidence and asks for evidence it can describe.
 expect(deterministicReview({ ...input, workitem: { ...input.workitem, acceptance_criteria: [] }, attempt: { ...input.attempt, evidence: ['snapshot:1'] } })).toMatchObject({ decision: 'accept' });
 expect(deterministicReview({ ...input, workitem: { ...input.workitem, acceptance_criteria: [] } })).toMatchObject({ decision: 'rework', required_changes: ['重新执行并提交可核验的证据'] });
});

test('rework bumps the work revision, keeps the old evidence, and re-dispatches the item', async () => {
 await start();
 const reviewer: LeaderReviewer = { name: 'test-reviewer', review: async (): Promise<LeaderReview> => ({ decision: 'rework', reason: '证据不足以证明验收标准已满足', required_changes: ['补充验收记录'] }) };
 await f!.plan([work('w1')]);
 const first = await dispatch(), attemptId = await attemptOf(first.dispatched[0]!.command_id);
 await settle(attemptId, ['effect:first']);
 const outcome = await reviewSettledResult(service!, audit(), actor(), { project_id: f!.projectId, workitem_id: 'w1', attempt_id: attemptId, reviewer, owner: OWNER });
 expect(outcome).toMatchObject({ decision: 'rework', work_revision: 2, idempotent_replay: false });
 const after = (await items())[0]!;
 expect(after).toMatchObject({ id: 'w1', revision: 2, state: 'ready', accepted: false });
 expect(after.evidence).toEqual(expect.arrayContaining(['effect:first', `snapshot:snap-${attemptId}`]));
 const journal = await events('leader_review');
 expect(journal).toHaveLength(1);
 expect(journal[0]).toMatchObject({ decision: 'rework', previous_revision: 1, work_revision: 2, required_changes: ['补充验收记录'] });
 // The reworked revision is dispatchable again and opens a new attempt epoch.
 const second = await dispatch();
 expect(second.dispatched).toHaveLength(1);
 expect(second.dispatched[0]).toMatchObject({ workitem_id: 'w1', status: 'confirmed' });
 const attempts = (await f!.db.query('SELECT epoch FROM attempts WHERE tenant_id=$1 ORDER BY epoch', [f!.actor.tenant])).rows;
 expect(attempts.map(row => Number(row.epoch))).toEqual([1, 2]);
 await settle(String((await f!.db.query('SELECT id FROM attempts WHERE tenant_id=$1 AND epoch=2', [f!.actor.tenant])).rows[0]!.id));
 const reviews = await service!.tickLeaderReview(OWNER, f!.actor.tenant);
 expect(reviews.map(review => review.decision)).toEqual(['accept']);
 expect((await items())[0]).toMatchObject({ revision: 2, accepted: true, state: 'done' });
});

test('request_supplement records the result but never accepts or re-dispatches', async () => {
 await start();
 const reviewer: LeaderReviewer = { name: 'test-reviewer', review: async (): Promise<LeaderReview> => ({ decision: 'request_supplement', reason: '需要补充上下文', required_changes: ['补充输入数据'] }) };
 await f!.plan([work('w1')]);
 const first = await dispatch(), attemptId = await attemptOf(first.dispatched[0]!.command_id);
 await settle(attemptId);
 const outcome = await reviewSettledResult(service!, audit(), actor(), { project_id: f!.projectId, workitem_id: 'w1', attempt_id: attemptId, reviewer, owner: OWNER });
 expect(outcome).toMatchObject({ decision: 'request_supplement', work_revision: 1 });
 const after = (await items())[0]!;
 expect(after).toMatchObject({ revision: 1, state: 'awaiting_leader_review', accepted: false });
 // Nothing is re-opened while the leader waits for the supplement.
 const second = await dispatch();
 expect(second.dispatched).toHaveLength(0);
 expect((await f!.db.query("SELECT count(*)::int AS n FROM commands WHERE kind='RevisePlan' AND payload->'workitems'->0->>'state'='ready' AND tenant_id=$1", [f!.actor.tenant])).rows[0]!.n).toBe(1);
 expect(await events('leader_review')).toEqual([expect.objectContaining({ decision: 'request_supplement', attempt_id: attemptId })]);
});

test('a leader may not review its own work and evidence must belong to the attempt', async () => {
 await start();
 await f!.plan([work('w1')]);
 const first = await dispatch(), attemptId = await attemptOf(first.dispatched[0]!.command_id);
 await settle(attemptId);
 await expect(reviewSettledResult(service!, audit(), { ...actor(), canApprove: true }, { project_id: f!.projectId, workitem_id: 'w1', attempt_id: attemptId, reviewer: new FixtureLeaderPlanner(), owner: OWNER })).rejects.toMatchObject({ code: 'leader_self_approval' });
 await expect(reviewSettledResult(service!, audit(), actor(), { project_id: f!.projectId, workitem_id: 'w2', attempt_id: attemptId, reviewer: new FixtureLeaderPlanner(), owner: OWNER })).rejects.toMatchObject({ code: 'review_workitem_mismatch' });
 const running = (await f!.db.query("SELECT id FROM attempts WHERE tenant_id=$1 AND writable LIMIT 1", [f!.actor.tenant])).rows[0];
 void running;
 const projection = (await f!.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [f!.actor.tenant, f!.projectId])).rows[0]!.data as ProjectProjection;
 expect(projection.workitems[0]!.accepted).toBe(false);
 void testDatabase; void destroyTestDatabase;
});
test('an acceptance survives a plan landed from a pre-acceptance snapshot', async () => {
 await start();
 await f!.plan([work('w1')]);
 const first = await dispatch(), attemptId = await attemptOf(first.dispatched[0]!.command_id);
 await settle(attemptId);
 // The leader planner reads its input before the review lands its decision...
 const staleInput = await buildLeaderPlanInput(f!.db, f!.actor.tenant, f!.projectId, [], { epoch: 1, holder: OWNER });
 expect(staleInput.workitems[0]).toMatchObject({ accepted: false, state: 'in_progress' });
 expect((await service!.tickLeaderReview(OWNER, f!.actor.tenant))[0]).toMatchObject({ decision: 'accept', attempt_id: attemptId });
 expect((await items())[0]).toMatchObject({ accepted: true, state: 'done' });
 expect(await summary()).toMatchObject({ counts: { workitems_total: 1, workitems_accepted: 1 } });
 // ...and lands its revision minutes later. `RevisePlan` replaces the list, so the snapshot it was
 // validated against must never rewind what the projection learned in between.
 const proposal: LeaderPlanProposal = { workitems: [
  { id: 'w1', title: '工作项 w1', acceptance_criteria: ['通过'], depends_on: [] },
  { id: 'w2', title: '后续工作项', acceptance_criteria: ['通过'], depends_on: ['w1'] },
 ], rationale: '在已接受的基线上继续交付' };
 await applyLeaderPlan(service!, audit(), { ...f!.actor, id: 'leader-planner', projects: [f!.projectId], canApprove: false }, staleInput, proposal, { owner: OWNER, epoch: 1, holder: OWNER });
 expect((await items()).find(item => item.id === 'w1')).toMatchObject({ accepted: true, state: 'done' });
 expect((await items()).find(item => item.id === 'w2')).toMatchObject({ accepted: false, state: 'proposed', dependencies: ['w1'] });
 expect(await summary()).toMatchObject({ counts: { workitems_total: 2, workitems_accepted: 1 } });
 // The acceptance also still counts as a satisfied dependency: the new item is dispatchable at once.
 expect((await dispatch()).dispatched.map(entry => entry.workitem_id)).toEqual(['w2']);
});

test('a journaled acceptance is re-applied when a stale revision rewinds the projection', async () => {
 await start();
 await f!.plan([work('w1')]);
 const first = await dispatch(), attemptId = await attemptOf(first.dispatched[0]!.command_id);
 await settle(attemptId);
 expect((await service!.tickLeaderReview(OWNER, f!.actor.tenant))[0]).toMatchObject({ decision: 'accept', attempt_id: attemptId });
 // Some other writer lands an older snapshot: state and acceptance are rewound, the journal is not.
 await f!.command({ kind: 'RevisePlan', payload: { workitems: [work('w1')] } });
 expect((await items())[0]).toMatchObject({ accepted: false });
 expect((await summary()).counts.workitems_accepted).toBe(0);
 // The next review tick repairs it from the durable decision, exactly once.
 expect(await service!.tickLeaderReview(OWNER, f!.actor.tenant)).toHaveLength(0);
 expect((await items())[0]).toMatchObject({ accepted: true, state: 'done' });
 expect((await summary()).counts.workitems_accepted).toBe(1);
 expect(await events('leader_review_reapplied')).toEqual([expect.objectContaining({ work_item_id: 'w1', attempt_id: attemptId, work_revision: 1 })]);
 expect(await service!.tickLeaderReview(OWNER, f!.actor.tenant)).toHaveLength(0);
 expect(await events('leader_review_reapplied')).toHaveLength(1);
 expect(await events('leader_review')).toHaveLength(1);
 expect((await f!.db.query("SELECT count(*)::int AS n FROM commands WHERE tenant_id=$1 AND kind='RecordResult' AND idempotency_key LIKE 'review:%:accept:repair:%'", [f!.actor.tenant])).rows[0]!.n).toBe(1);
 void reapplyLostAcceptances;
});

test('rework keeps the old result, bumps the revision once and re-blocks the dependents', async () => {
 await start();
 const reviewer: LeaderReviewer = { name: 'test-reviewer', review: async (): Promise<LeaderReview> => ({ decision: 'rework', reason: '证据不足以证明验收标准已满足', required_changes: ['补充验收记录'] }) };
 await f!.plan([work('w1'), work('w2', 'proposed', ['w1'])]);
 const first = await dispatch(), attemptId = await attemptOf(first.dispatched[0]!.command_id);
 await settle(attemptId, ['effect:first']);
 const options = { project_id: f!.projectId, workitem_id: 'w1', attempt_id: attemptId, reviewer, owner: OWNER };
 expect(await reviewSettledResult(service!, audit(), actor(), options)).toMatchObject({ decision: 'rework', work_revision: 2, idempotent_replay: false });
 const reworked = (await items()).find(item => item.id === 'w1')!;
 expect(reworked).toMatchObject({ revision: 2, state: 'ready', accepted: false });
 expect(reworked.evidence).toEqual(expect.arrayContaining(['effect:first', `snapshot:snap-${attemptId}`]));
 // The same attempt never bumps twice.
 expect(await reviewSettledResult(service!, audit(), actor(), options)).toMatchObject({ decision: 'rework', work_revision: 2, idempotent_replay: true });
 expect((await items()).find(item => item.id === 'w1')).toMatchObject({ revision: 2 });
 expect(await events('leader_review')).toHaveLength(1);
 // A dependency on the reworked item is not satisfied any more: the dependent stays blocked while the
 // reworked item itself is dispatchable again on its new revision.
 const tick = await dispatch();
 expect(tick.dispatched.map(entry => entry.workitem_id)).toEqual(['w1']);
 expect(tick.dispatched[0]).toMatchObject({ workitem_id: 'w1' });
 expect((await items()).find(item => item.id === 'w1')).toMatchObject({ revision: 2, state: 'in_progress' });
 expect((await items()).find(item => item.id === 'w2')).toMatchObject({ state: 'blocked', accepted: false });
 expect((await readRunView(f!.db, f!.actor.tenant, f!.projectId)).blocked.map(entry => entry.workitem_id)).toEqual(['w2']);
 expect((await summary()).counts.workitems_accepted).toBe(0);
});

test('a repeated accept of one attempt is a replay, not a second acceptance', async () => {
 await start();
 await f!.plan([work('w1')]);
 const first = await dispatch(), attemptId = await attemptOf(first.dispatched[0]!.command_id);
 await settle(attemptId);
 const accept = () => reviewSettledResult(service!, audit(), actor(), { project_id: f!.projectId, workitem_id: 'w1', attempt_id: attemptId, reviewer: new FixtureLeaderPlanner(), owner: OWNER });
 expect(await accept()).toMatchObject({ decision: 'accept', work_revision: 1, idempotent_replay: false });
 const before = (await items())[0]!;
 expect(await accept()).toMatchObject({ decision: 'accept', work_revision: 1, idempotent_replay: true });
 expect((await items())[0]).toMatchObject({ revision: before.revision, state: 'done', accepted: true });
 expect(await events('leader_review')).toHaveLength(1);
 expect(await events('leader_review_reapplied')).toHaveLength(0);
 expect((await f!.db.query("SELECT count(*)::int AS n FROM commands WHERE tenant_id=$1 AND kind='RecordResult'", [f!.actor.tenant])).rows[0]!.n).toBe(1);
 expect((await summary()).counts.workitems_accepted).toBe(1);
});

/**
 * BUG-PLAN-CHURN: an acceptance is a projection state change, never a plan rewrite. The accept path
 * writes one `RecordResult` and no `RevisePlan`, and the `RecordResult` wake entry it leaves behind must
 * not be mistaken for new user input that asks for another plan revision.
 */
test('review accept rewrites no plan and does not wake a new plan revision', async () => {
 await start();
 await f!.plan([work('w1')]);
 const first = await dispatch(), attemptId = await attemptOf(first.dispatched[0]!.command_id);
 await settle(attemptId);
 const plans = async (): Promise<number> => Number((await f!.db.query("SELECT count(*)::int AS n FROM commands WHERE tenant_id=$1 AND kind='RevisePlan'", [f!.actor.tenant])).rows[0]!.n);
 const beforePlans = await plans();
 const beforeRevision = (await f!.db.query('SELECT data->>\'plan_revision\' AS revision FROM project_projections WHERE tenant_id=$1 AND id=$2', [f!.actor.tenant, f!.projectId])).rows[0]!.revision;
 expect((await service!.tickLeaderReview(OWNER, f!.actor.tenant))[0]).toMatchObject({ decision: 'accept', attempt_id: attemptId });
 expect(await plans()).toBe(beforePlans);
 const after = (await f!.db.query('SELECT data->>\'plan_revision\' AS revision FROM project_projections WHERE tenant_id=$1 AND id=$2', [f!.actor.tenant, f!.projectId])).rows[0]!.revision;
 expect(after).toBe(beforeRevision);
 // The accepted batch carries no new intent: the acceptance is bookkeeping, not a planning request.
 expect((await f!.db.query("SELECT payload->>'kind' AS kind FROM mailbox WHERE tenant_id=$1 AND project_id=$2 AND kind='UserCommandAccepted' AND state<>'resolved'", [f!.actor.tenant, f!.projectId])).rows).toContainEqual({ kind: 'RecordResult' });
});

test('ModelLeaderReviewer passes reasoningEffort, original project brief, and deep_research_v2 full-report checklist', async () => {
 const prevProfile = process.env.HARNESS_RESEARCH_PROFILE;
 process.env.HARNESS_RESEARCH_PROFILE = 'deep_research_v2';
 try {
  let capturedPrompt = '';
  let capturedOpts: Record<string, unknown> = {};
  const fakeRuntime = {
   getModel: (provider: string, id: string) =>
    provider === 'litellm' && id === 'kimi-k3.1-pro' ? { provider, id, reasoning: true } : undefined,
   complete: async (_model: unknown, ctx: { messages: Array<{ content: string }> }, opts: Record<string, unknown>) => {
    capturedPrompt = ctx.messages[0]?.content ?? '';
    capturedOpts = opts;
    return {
     content: [
      {
       type: 'text',
       text: JSON.stringify({
        decision: 'rework',
        reason: '表格标题未按原题逐字命名且缺少显式极值结论',
        required_changes: ['使用题目要求的准确表名并补齐总福利最高/收入最少等横向极值判断'],
       }),
      },
     ],
    };
   },
  };
  const reviewer = new ModelLeaderReviewer(fakeRuntime as never, 'litellm', 'kimi-k3.1-pro', { thinkingLevel: 'max' });
  const verdict = await reviewer.review({
   project: {
    id: 'p-drb2',
    name: 'DRB2-ZH idx-1',
    description: '请必须包含表格《不同房地产税收制度的优缺点比较（土地公有制下）》并比较社会总福利。',
    plan_digest: 'sha256:1',
    plan_revision: 1,
   },
   workitem: {
    id: 'w-final',
    title: '终局研究报告',
    revision: 1,
    state: 'in_progress',
    dependencies: [],
    acceptance_criteria: ['发布完整研究报告'],
    evidence: ['delivery:del-1'],
   },
   attempt: {
    id: 'att-1',
    phase: 'succeeded',
    work_revision: 1,
    evidence: ['delivery:del-1'],
    published_delivery: {
     title: '中国土地财政研究报告',
     summary: '完整报告',
     total_chars: 28000,
     report_excerpt: '# 正文\n测试完整全文。',
    },
   },
  });

  expect(verdict.decision).toBe('rework');
  expect(capturedOpts.reasoningEffort).toBe('max');
  expect(capturedPrompt).toContain('项目原始需求（逐字核对基准）');
  expect(capturedPrompt).toContain('不同房地产税收制度的优缺点比较（土地公有制下）');
  expect(capturedPrompt).toContain('DeepResearch v2 终局严审 5 项硬核门禁');
  expect(capturedPrompt).toContain('Canonical URL');
 } finally {
  if (prevProfile === undefined) delete process.env.HARNESS_RESEARCH_PROFILE;
  else process.env.HARNESS_RESEARCH_PROFILE = prevProfile;
 }
});
