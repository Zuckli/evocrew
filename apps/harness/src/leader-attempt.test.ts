/**
 * WBS-2.3b: leader planning runs as a real `leader_decision` attempt.
 *
 * Real PostgreSQL, the real worker and a scripted engine: the harness opens the attempt on the
 * reserved `__leader_plan__` workitem, the worker settles it, and only then does the host apply the
 * recorded `plan.proposed` digest and consume the mailbox batch it answered.
 */
import { afterEach, expect, test } from 'vitest';
import { digest } from '@harness/domain';
import type { ProjectProjection } from '@harness/contracts';
import { testDatabase, destroyTestDatabase } from '../../../packages/db/src/testing.js';
import { MemoryObjectFixture, PmFixture, ToolFixture } from '../../../packages/adapters/src/fixtures.js';
import { HarnessService } from './gateway.js';
import { buildHarnessApp } from './app.js';
import { FixtureLeaderPlanner } from './leader/fixture-planner.js';
import { LEADER_PLAN_WORKITEM_ID } from './leader/activation-attempt.js';
import { runSummary } from './runs.js';
import { HttpHarnessClient } from '../../api/src/client.js';
import { PiWorker } from '../../worker/src/worker.js';
import { FakePiEngine, type EngineContext, type EngineResult } from '../../worker/src/engine.js';

const TENANT = 'tenant', PROJECT = 'project', OWNER = 'loop';
const PLAN = {
 workitems: [
  { title: '分析需求', description: '整理验收口径', acceptance_criteria: ['需求清单已评审'], depends_on: [] },
  { title: '实现方案', description: '按需求清单实现', acceptance_criteria: ['实现已提交'], depends_on: ['分析需求'] },
 ],
 rationale: '先分析后实现',
};

type LeaderEngineMode = 'plan' | 'fail' | 'reject' | 'keep_empty' | 'explain_empty';

/** Deterministic engine: a leader attempt proposes `PLAN` (or fails), other roles are the fixture. */
class ScriptedLeaderEngine extends FakePiEngine {
 constructor(readonly mode: LeaderEngineMode = 'plan') { super(); }
 override async run(c: EngineContext): Promise<EngineResult> {
  if (c.manifest.role !== 'leader') return super.run(c);
  const plan = this.mode === 'reject' ? { workitems: [], rationale: '空计划' } : PLAN;
  const tree = { header: { type: 'session', version: 3, id: c.manifest.attempt_id, timestamp: new Date().toISOString(), cwd: '/fixture' }, entries: [{ id: `entry-${c.manifest.attempt_id}`, parentId: null, type: 'message', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'plan' }], stopReason: 'stop' } }], active_leaf_id: `entry-${c.manifest.attempt_id}` } as unknown as EngineResult['tree'];
  if (this.mode === 'fail') {
   c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'error' } });
   return { tree, aborted: false, stopReason: 'error', evidence: [] };
  }
  if (this.mode === 'keep_empty') {
   const kept = { reason: '误以为已提交计划' };
   const d = digest(kept);
   c.emit({ kind: 'leader.plan_kept', payload: { ...kept, digest: d } });
   c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'stop' } });
   return { tree, aborted: false, stopReason: 'stop', evidence: [`plan_kept:${d}`] };
  }
  if (this.mode === 'explain_empty') {
   const reply = { mode: 'plan_explanation', message: '我已组队开工，分工如下...', questions: [] };
   const d = digest(reply);
   c.emit({ kind: 'leader.replied', payload: { ...reply, digest: d } });
   c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'stop' } });
   return { tree, aborted: false, stopReason: 'stop', evidence: [`leader_reply:${d}`] };
  }
  c.emit({ kind: 'tool.started', payload: { tool_call_id: 'plan-call', tool: 'propose_plan' } });
  c.emit({ kind: 'plan.proposed', payload: { role: 'leader_decision', workitems: plan.workitems, rationale: plan.rationale, digest: digest(plan) } });
  c.emit({ kind: 'tool.finished', payload: { tool_call_id: 'plan-call', tool: 'propose_plan', outcome: 'accepted' } });
  c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'stop' } });
  return { tree, aborted: false, stopReason: 'stop', evidence: [`plan:${digest(plan)}`] };
 }
}

type Fixture = {
 db: ReturnType<typeof testDatabase>; app: ReturnType<typeof buildHarnessApp>; worker: PiWorker; service: HarnessService; pm: PmFixture;
 /** Submits a command and processes its outbox until the command reaches a terminal status. */
 submit: (input: Parameters<HarnessService['submit']>[2]) => Promise<void>;
};
let fixture: Fixture | undefined;
afterEach(async () => { if (!fixture) return; await fixture.app.close().catch(() => {}); await destroyTestDatabase(fixture.db).catch(() => {}); fixture = undefined; });

/** Production policy shapes: a protected project, or one that was never configured at all. */
type ProjectPolicy = 'full_access' | 'request_approval' | 'unconfigured';

async function start(mode: LeaderEngineMode = 'plan', options: { decisionOnly?: boolean; policy?: ProjectPolicy } = {}): Promise<Fixture> {
 const db = testDatabase(); await db.migrate();
 const pm = new PmFixture();
 const service = new HarnessService({ db, pm, tools: new ToolFixture(), objects: new MemoryObjectFixture(), leaderPlanner: new FixtureLeaderPlanner(), leaderLaneTtlMs: 120000 });
 const actor = { tenant: TENANT, id: 'user', role: 'user' as const, projects: ['*'], canApprove: true };
 const team = await service.repo.createTeam({ tenant: TENANT, actor: 'user', correlation: 'team' }, 'Attempt team');
 const submit = async (input: Parameters<HarnessService['submit']>[2]): Promise<void> => {
  const row = await service.submit(actor, PROJECT, input, `cmd-${Math.random()}`);
  for (let i = 0; i < 100; i++) { const status = String((await db.query('SELECT status FROM commands WHERE id=$1', [row.id])).rows[0]?.status); if (!['accepted', 'awaiting_pm', 'running'].includes(status)) break; if (!(await service.processOne(OWNER))) break; }
  expect(String((await db.query('SELECT status FROM commands WHERE id=$1', [row.id])).rows[0]?.status)).toBe('confirmed');
 };
 await submit({ kind: 'CreateProject', payload: { name: 'Attempt project', team_id: team.teamId, user_choice: 'new' } });
 await service.setPolicy(actor, '*', null, 1, 'global');
 const policy = options.policy ?? 'full_access';
 if (policy !== 'unconfigured') await service.setPolicy(actor, PROJECT, policy, 0, 'project');
 // `decisionOnly` reproduces a confirmed decision: the creation command is the only wake entry.
 if (!options.decisionOnly) await submit({ kind: 'Message', payload: { text: '请拆解交付计划' } });
 const app = buildHarnessApp(service, { worker: { kind: 'worker', tenant: TENANT, id: 'worker' } });
 const url = await app.listen({ host: '127.0.0.1', port: 0 });
 fixture = { db, app, worker: new PiWorker(new HttpHarnessClient(url, 'worker'), new ScriptedLeaderEngine(mode), 'worker'), service, pm, submit };
 return fixture;
}

const attempts = async (f: Fixture): Promise<{ id: string; phase: string; writable: boolean; workitem_id: string; role: string; work_revision: number }[]> =>
 (await f.db.query(`SELECT a.id,a.phase,a.writable,b.workitem_id,b.role,b.work_revision FROM attempts a
  JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation ORDER BY a.epoch`, [])).rows
  .map(row => ({ id: String(row.id), phase: String(row.phase), writable: Boolean(row.writable), workitem_id: String(row.workitem_id), role: String(row.role), work_revision: Number(row.work_revision) }));
/** Binding rows of the reserved planning workitem, newest generation first. */
const leaderBindings = async (f: Fixture): Promise<{ state: string; work_revision: number }[]> =>
 (await f.db.query(`SELECT b.state,b.work_revision FROM bindings b WHERE b.tenant_id=$1 AND b.project_id=$2 AND b.role='leader' ORDER BY b.generation DESC`, [TENANT, PROJECT])).rows
  .map(row => ({ state: String(row.state), work_revision: Number(row.work_revision) }));
const events = async (f: Fixture, kind: string): Promise<Record<string, unknown>[]> =>
 (await f.db.query('SELECT data FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind=$3 ORDER BY seq', [TENANT, PROJECT, kind])).rows.map(row => row.data as Record<string, unknown>);
const lane = async (f: Fixture): Promise<{ mailbox_cursor: string; holder: string | null }> => {
 const row = (await f.db.query('SELECT mailbox_cursor,holder FROM leader_sessions WHERE tenant_id=$1 AND project_id=$2', [TENANT, PROJECT])).rows[0]!;
 return { mailbox_cursor: String(row.mailbox_cursor), holder: row.holder === null ? null : String(row.holder) };
};
const projection = async (f: Fixture): Promise<ProjectProjection> => (await f.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [TENANT, PROJECT])).rows[0]!.data as ProjectProjection;
const mailboxHighwater = async (f: Fixture): Promise<string> => String((await f.db.query('SELECT max(seq) AS seq FROM mailbox WHERE tenant_id=$1 AND project_id=$2', [TENANT, PROJECT])).rows[0]?.seq ?? '0');

test('activation opens one leader_decision attempt; the plan applies after settle and consumes the mailbox', async () => {
 const f = await start();
 const highwater = await mailboxHighwater(f);
 const first = await f.service.tickLeaderAttempts(OWNER, TENANT);
 expect(first.created).toBe(1);
 expect(first.outcomes[0]).toMatchObject({ outcome: 'attempt_created', workitem_id: LEADER_PLAN_WORKITEM_ID, work_revision: 1, epoch: 1 });
 const [attempt] = await attempts(f);
 expect(attempt).toMatchObject({ workitem_id: LEADER_PLAN_WORKITEM_ID, role: 'leader', phase: 'created', writable: true, work_revision: 1 });
 // One live attempt is enough: a second tick neither plans again nor touches the mailbox.
 expect(await f.service.tickLeaderAttempts(OWNER, TENANT)).toMatchObject({ created: 0, outcomes: [{ outcome: 'deferred', reason: 'active_attempt' }] });
 expect(await attempts(f)).toHaveLength(1);
 expect(await lane(f)).toMatchObject({ mailbox_cursor: '0' });

 const settled = await f.worker.runOnce();
 expect(settled?.attempt_id).toBe(attempt!.id);
 expect((await attempts(f))[0]).toMatchObject({ phase: 'succeeded', writable: false });
 const applied = await f.service.settleLeaderAttempts(OWNER, TENANT);
 expect(applied).toMatchObject([{ outcome: 'applied', attempt_id: attempt!.id, idempotent: false }]);
 // The attempt's manifest covers the whole pending batch, so the cursor lands at or past the wake entry.
 const cursor = applied[0]!.outcome === 'applied' ? applied[0]!.mailbox_cursor : '0';
 expect(BigInt(cursor) >= BigInt(highwater)).toBe(true);

 const recorded = await events(f, 'plan.recorded');
 expect(recorded).toHaveLength(1);
 expect(recorded[0]).toMatchObject({ source_attempt_id: attempt!.id });
 expect(await lane(f)).toMatchObject({ mailbox_cursor: cursor, holder: null });
 // The plan landed through RevisePlan and the reserved workitem is carried forward untouched.
 const items = (await projection(f)).workitems;
 expect(items.find(item => item.id === LEADER_PLAN_WORKITEM_ID)).toMatchObject({ title: 'Leader 规划', revision: 1, state: 'ready', accepted: false });
 expect(items.map(item => item.id)).toContain('分析需求');
 expect((await f.db.query("SELECT count(*)::int AS n FROM commands WHERE kind='RevisePlan'")).rows[0]).toMatchObject({ n: 2 });
 // Replaying the same settled attempt applies nothing twice.
 await f.db.query("DELETE FROM project_events WHERE kind='leader_plan_applied'");
 expect(await f.service.settleLeaderAttempts(OWNER, TENANT)).toMatchObject([{ outcome: 'applied', idempotent: true }]);
 expect(await events(f, 'plan.recorded')).toHaveLength(1);
 expect((await projection(f)).workitems.filter(item => item.id === '分析需求')).toHaveLength(1);
 // The reserved workitem is executed by the leader lane only, never dispatched to a member.
 const dispatched = await f.service.tickReadyDispatch(OWNER, TENANT, [PROJECT]);
 expect(dispatched.flatMap(outcome => outcome.dispatched.map(entry => entry.workitem_id))).not.toContain(LEADER_PLAN_WORKITEM_ID);
});

/**
 * Regression (BUG-LEADER-BINDING): the reserved planning workitem is not a business deliverable, so
 * nothing downstream of it — no PM end fact, no leader review, no acceptance — will ever release its
 * binding. A settled leader attempt must therefore release its own occupancy, proven by the terminal
 * attempt plus its settled lease; otherwise every planning run leaks one `active` binding and
 * `active_attempts`/`unreleased_attempt` never return to zero.
 */
test('a settled leader attempt releases its reserved binding, so delivery can become ready', async () => {
 const f = await start();
 const tick = await f.service.tickLeaderAttempts(OWNER, TENANT);
 expect(tick.created).toBe(1);
 const attemptId = tick.outcomes[0]!.outcome === 'attempt_created' ? tick.outcomes[0]!.attempt_id : '';
 expect(await leaderBindings(f)).toEqual([{ state: 'reserved', work_revision: 1 }]);

 await f.worker.runOnce();
 // The release is evidence-backed: the attempt is terminal, its lease is settled, and only then is
 // the binding released — the event records all three facts.
 expect((await attempts(f))[0]).toMatchObject({ id: attemptId, phase: 'succeeded', writable: false });
 expect((await f.db.query('SELECT state FROM execution_leases WHERE tenant_id=$1 AND attempt_id=$2', [TENANT, attemptId])).rows[0]).toMatchObject({ state: 'settled' });
 expect(await leaderBindings(f)).toEqual([{ state: 'released', work_revision: 1 }]);
 expect(await events(f, 'ExecutionSettled')).toMatchObject([{ attempt_id: attemptId, released_binding: true, attempt_phase: 'succeeded', lease_state: 'settled' }]);

 // Landing the plan still works off a released binding: only the occupancy changed.
 expect(await f.service.settleLeaderAttempts(OWNER, TENANT)).toMatchObject([{ outcome: 'applied', attempt_id: attemptId }]);
 const planned = (await projection(f)).workitems.filter(item => item.id !== LEADER_PLAN_WORKITEM_ID);
 expect(planned).toHaveLength(2);

 // The occupancy is gone, but delivery is still gated on real progress: nothing is accepted yet.
 const pending = await runSummary(f.db, TENANT, PROJECT);
 expect(pending.counts).toMatchObject({ workitems_total: 2, workitems_accepted: 0, active_attempts: 0, writable_attempts: 0, released_attempts: 1 });
 expect(pending.release_proof).toBe('all_attempts_released');
 expect(pending.delivery_ready).toBe(false);
 expect(pending.delivery_blockers.map(blocker => blocker.code)).toContain('workitems_incomplete');

 await f.submit({ kind: 'RevisePlan', payload: { workitems: (await projection(f)).workitems.map(item => item.id === LEADER_PLAN_WORKITEM_ID ? item : { ...item, state: 'done' as const, accepted: true }) } });
 const ready = await runSummary(f.db, TENANT, PROJECT);
 expect(ready.progress).toMatchObject({ done: 2, total: 2, percent: 100 });
 expect(ready.counts).toMatchObject({ active_attempts: 0, writable_attempts: 0 });
 expect(ready.release_proof).toBe('all_attempts_released');
 expect(ready.delivery_ready).toBe(true);
 expect(ready.phase).toBe('awaiting_user_acceptance');
});

test('a failed leader attempt keeps the mailbox unconsumed and retries only after the backoff', async () => {
 const f = await start('fail');
 expect((await f.service.tickLeaderAttempts(OWNER, TENANT)).created).toBe(1);
 await f.worker.runOnce();
 const outcomes = await f.service.settleLeaderAttempts(OWNER, TENANT);
 expect(outcomes).toMatchObject([{ outcome: 'failed', code: 'leader_plan_attempt_failed' }]);
 const [failure] = await events(f, 'leader_plan_failed');
 expect(failure).toMatchObject({ attempt_id: outcomes[0]!.attempt_id, retry_count: 1 });
 // Nothing is consumed: no plan, cursor untouched, the wake batch is still pending.
 expect(await events(f, 'plan.recorded')).toHaveLength(0);
 expect(await lane(f)).toMatchObject({ mailbox_cursor: '0' });
 expect(await f.service.tickLeaderAttempts(OWNER, TENANT)).toMatchObject({ created: 0, outcomes: [{ outcome: 'deferred', reason: 'backoff' }] });
 expect(await attempts(f)).toHaveLength(1);
 // Once the backoff deadline passes the same wake batch opens exactly one new attempt.
 await f.db.query("UPDATE project_events SET data=data||jsonb_build_object('retry_after',0) WHERE kind='leader_plan_failed'");
 expect((await f.service.tickLeaderAttempts(OWNER, TENANT)).created).toBe(1);
 expect(await attempts(f)).toHaveLength(2);
});

test('a plan the host rejects creates no downstream workitems and keeps the mailbox unconsumed', async () => {
 const f = await start('reject');
 expect((await f.service.tickLeaderAttempts(OWNER, TENANT)).created).toBe(1);
 await f.worker.runOnce();
 expect(await f.service.settleLeaderAttempts(OWNER, TENANT)).toMatchObject([{ outcome: 'rejected', code: 'leader_plan_empty' }]);
 expect((await events(f, 'leader_plan_rejected')).map(entry => entry.code)).toEqual(['leader_plan_empty']);
 expect((await events(f, 'leader_plan_failed')).map(entry => entry.code)).toEqual(['leader_plan_empty']);
 expect(await events(f, 'plan.recorded')).toHaveLength(0);
 expect((await projection(f)).workitems.map(item => item.id)).toEqual([LEADER_PLAN_WORKITEM_ID]);
 expect(await lane(f)).toMatchObject({ mailbox_cursor: '0' });
 expect((await f.db.query("SELECT count(*)::int AS n FROM outbox WHERE kind='ScheduleAssignment'")).rows[0]).toMatchObject({ n: 0 });
});
/**
 * Regression (BUG-LEADER-PLAN): a confirmed decision only ever writes `UserCommandAccepted/
 * CreateProject` plus the PM's revision echo, and the fresh project has no `plan.recorded`, so that
 * creation entry is the one and only wake the leader will get. The planning attempt must also run
 * when the project policy would gate a real execution (`request_approval`) or is not configured at
 * all: the reserved workitem carries no project effect and must never wait for an approval.
 */
test.each(['request_approval', 'unconfigured'] as const)('a confirmed decision alone opens exactly one leader plan (policy: %s)', async policy => {
 const f = await start('plan', { decisionOnly: true, policy });
 // Nothing else is pending: no Message, no external change, no execution.
 const pending = (await f.db.query("SELECT kind,payload->>'kind' AS command FROM mailbox WHERE tenant_id=$1 AND project_id=$2 ORDER BY seq", [TENANT, PROJECT])).rows
  .map(entry => (entry.kind === 'UserCommandAccepted' ? String(entry.command) : String(entry.kind)));
 expect(pending).toEqual(['CreateProject', 'ProjectRevisionObserved']);
 expect((await projection(f)).workitems).toHaveLength(0);

 const tick = await f.service.tickLeaderAttempts(OWNER, TENANT);
 expect(tick).toMatchObject({ created: 1, outcomes: [{ outcome: 'attempt_created', workitem_id: LEADER_PLAN_WORKITEM_ID, epoch: 1 }] });
 expect(await events(f, 'leader_plan_failed')).toHaveLength(0);

 expect((await f.worker.runOnce())?.attempt_id).toBe(tick.outcomes[0]!.outcome === 'attempt_created' ? tick.outcomes[0]!.attempt_id : '');
 expect(await f.service.settleLeaderAttempts(OWNER, TENANT)).toMatchObject([{ outcome: 'applied' }]);
 const recorded = await events(f, 'plan.recorded');
 expect(recorded).toHaveLength(1);
 expect(Number(recorded[0]!.workitem_count)).toBeGreaterThanOrEqual(1);
 const planned = (await projection(f)).workitems.filter(item => item.id !== LEADER_PLAN_WORKITEM_ID);
 expect(planned.map(item => item.title).sort()).toEqual(['分析需求', '实现方案'].sort());
 expect(await events(f, 'leader_plan_failed')).toHaveLength(0);
});

test('the planning exemption is scoped: a real workitem under request_approval still needs its approval', async () => {
 const f = await start('plan', { decisionOnly: true, policy: 'request_approval' });
 expect((await f.service.tickLeaderAttempts(OWNER, TENANT)).created).toBe(1);
 await f.worker.runOnce();
 expect(await f.service.settleLeaderAttempts(OWNER, TENANT)).toMatchObject([{ outcome: 'applied' }]);
 const planItem = (await projection(f)).workitems.find(item => item.id !== LEADER_PLAN_WORKITEM_ID)!;
 expect(planItem.state).toBe('ready');
 // Same lane, same holder, real workitem: the execution gate is untouched by the planner exemption.
 const a = { tenant: TENANT, actor: 'gate-check', correlation: 'gate-check' };
 const held = await f.service.claimLeader(a, PROJECT, OWNER, 60000, 'direct_execution');
 await expect(f.service.assign(a, PROJECT, { member_id: 'member-gate', workitem_id: planItem.id, work_revision: planItem.revision, holder: OWNER, leader_epoch: Number(held.epoch), request_id: 'gate-check' }))
  .rejects.toMatchObject({ code: 'approval_required' });
});

test('a rejected reserved-workitem command does not wedge the next activation', async () => {
 const f = await start('plan', { decisionOnly: true, policy: 'unconfigured' });
 const key = JSON.stringify([TENANT, PROJECT]), saved = structuredClone(f.pm.projects.get(key)!);
 // The PM rejects the reserved item's RevisePlan (its copy of the project is gone).
 f.pm.projects.delete(key);
 expect(await f.service.tickLeaderAttempts(OWNER, TENANT)).toMatchObject({ created: 0, outcomes: [{ outcome: 'failed', code: 'leader_plan_workitem_failed' }] });
 expect((await f.db.query("SELECT status,unknown_reason FROM commands WHERE kind='RevisePlan'")).rows).toEqual([{ status: 'rejected', unknown_reason: 'project_not_found' }]);
 // The PM recovers: the retry must be a new command, never a replay of the rejected one.
 f.pm.projects.set(key, saved);
 await f.db.query("DELETE FROM project_events WHERE kind='leader_plan_failed'");
 expect((await f.service.tickLeaderAttempts(OWNER, TENANT)).created).toBe(1);
 await f.worker.runOnce();
 expect(await f.service.settleLeaderAttempts(OWNER, TENANT)).toMatchObject([{ outcome: 'applied' }]);
 expect(await events(f, 'plan.recorded')).toHaveLength(1);
 const keys = (await f.db.query("SELECT status FROM commands WHERE kind='RevisePlan' ORDER BY created_at")).rows.map(row => String(row.status));
 expect(keys).toEqual(['rejected', 'confirmed', 'confirmed']);
});

/**
 * BUG-PLAN-CHURN acceptance: ten idle control-loop rounds with no new input must not record a new plan.
 * The rounds are not silent — dispatch keeps writing `RequestApproval` for the gated items and review
 * keeps writing `RecordResult` — so this is the exact feedback loop that grew `plan_revision` in the
 * field. `plan_revision` and the workitem count must stay put.
 */
test('ten idle ticks with only harness-generated traffic record no new plan', async () => {
 const f = await start('plan', { policy: 'request_approval' });
 expect((await f.service.tickLeaderAttempts(OWNER, TENANT)).created).toBe(1);
 await f.worker.runOnce();
 await f.service.settleLeaderAttempts(OWNER, TENANT);
 expect(await events(f, 'plan.recorded')).toHaveLength(1);
 expect((await projection(f)).workitems.filter(item => item.id !== LEADER_PLAN_WORKITEM_ID)).toHaveLength(2);
 // Warm-up round: the first dispatch may reconcile a dependency state once. That is a real state
 // change; everything after it must be silent.
 await f.service.tickReadyDispatch(OWNER, TENANT, [PROJECT]);
 await f.service.tickLeaderAttempts(OWNER, TENANT);
 const planned = await projection(f);
 const plannedCommands = Number((await f.db.query("SELECT count(*)::int AS n FROM commands WHERE kind='RevisePlan'")).rows[0]!.n);

 for (let round = 0; round < 10; round++) {
  // A control-loop round: gate the ready work, settle whatever came back, then activate the leader.
  await f.service.tickReadyDispatch(OWNER, TENANT, [PROJECT]);
  expect((await f.service.tickLeaderAttempts(OWNER, TENANT)).created).toBe(0);
  await f.worker.runOnce().catch(() => {});
  await f.service.settleLeaderAttempts(OWNER, TENANT);
 }

 // The rounds really did generate traffic st the loop would have reacted to before the fix.
 expect(Number((await f.db.query("SELECT count(*)::int AS n FROM commands WHERE kind='RequestApproval'")).rows[0]!.n)).toBeGreaterThan(0);
 expect(Number((await f.db.query("SELECT count(*)::int AS n FROM mailbox WHERE tenant_id=$1 AND project_id=$2 AND kind='UserCommandAccepted'", [TENANT, PROJECT])).rows[0]!.n)).toBeGreaterThan(3);
 // ...and none of it produced a plan revision or a single extra workitem.
 expect(await events(f, 'plan.recorded')).toHaveLength(1);
 const idle = await projection(f);
 expect(idle.plan_revision).toBe(planned.plan_revision);
 expect(idle.workitems).toHaveLength(planned.workitems.length);
 expect(Number((await f.db.query("SELECT count(*)::int AS n FROM commands WHERE kind='RevisePlan'")).rows[0]!.n)).toBe(plannedCommands);
});

/**
 * A settled attempt whose proposal has not been applied yet still owns the plan: opening a second
 * attempt in that window runs the model twice for one batch, and the loser's proposal lands as an extra
 * plan revision.
 */
test('a settled attempt that is not applied yet keeps the lane closed', async () => {
 const f = await start();
 expect((await f.service.tickLeaderAttempts(OWNER, TENANT)).created).toBe(1);
 await f.worker.runOnce();
 expect((await attempts(f))[0]).toMatchObject({ phase: 'succeeded', writable: false });
 expect(await f.service.tickLeaderAttempts(OWNER, TENANT)).toMatchObject({ created: 0, outcomes: [{ outcome: 'deferred', reason: 'active_attempt' }] });
 expect(await attempts(f)).toHaveLength(1);
 expect(await f.service.settleLeaderAttempts(OWNER, TENANT)).toMatchObject([{ outcome: 'applied' }]);
 expect(await events(f, 'plan.recorded')).toHaveLength(1);
 expect(await attempts(f)).toHaveLength(1);
});

/**
 * A model run that failed is not new intent. Once a plan exists, a failure with no pending user/PM
 * input retries nothing: the batch is consumed and `plan_revision` stays put. Re-planning on every
 * transient planner failure is how one project reached a plan revision every fifteen seconds.
 */
test('a failed plan attempt with no new input does not re-plan', async () => {
 const f = await start();
 expect((await f.service.tickLeaderAttempts(OWNER, TENANT)).created).toBe(1);
 await f.worker.runOnce();
 await f.service.settleLeaderAttempts(OWNER, TENANT);
 expect(await events(f, 'plan.recorded')).toHaveLength(1);
 // Real traffic arrives (dispatch writes its bookkeeping and may reconcile a state once), then a
 // planning run of this project fails.
 await f.service.tickReadyDispatch(OWNER, TENANT, [PROJECT]);
 const planned = await projection(f);
 await f.db.query("INSERT INTO project_events(tenant_id,project_id,kind,actor_id,correlation_id,data) VALUES ($1,$2,'leader_plan_failed','loop','test',$3)", [TENANT, PROJECT, JSON.stringify({ attempt_id: 'stray-attempt', code: 'leader_plan_attempt_failed', retry_count: 3, retry_after: 0 })]);
 const tick = await f.service.tickLeaderAttempts(OWNER, TENANT);
 expect(tick.created).toBe(0);
 expect(tick.outcomes).toMatchObject([{ outcome: 'consumed' }]);
 expect(await events(f, 'plan.recorded')).toHaveLength(1);
 const idle = await projection(f);
 expect(idle.plan_revision).toBe(planned.plan_revision);
 expect(idle.workitems.map(item => item.id)).toEqual(planned.workitems.map(item => item.id));
});

/**
 * Regression (DRB-EN #69 planning deadlock): when zero live business workitems exist and no plan
 * was proposed, accepting `keep_current_plan` or an orphan `reply_user(mode="plan_explanation")`
 * and consuming the mailbox permanently strands the project in `phase=planning, done=0/0, active=0`.
 * Settlement MUST reject both with `leader_plan_proposal_missing` and leave the mailbox unconsumed
 * so the Leader is automatically re-awakened after backoff.
 */
test.each(['keep_empty', 'explain_empty'] as const)('settleLeaderAttempts rejects %s when zero live business workitems exist and preserves mailbox for retry', async mode => {
 const f = await start(mode);
 expect((await f.service.tickLeaderAttempts(OWNER, TENANT)).created).toBe(1);
 await f.worker.runOnce();
 expect(await f.service.settleLeaderAttempts(OWNER, TENANT)).toMatchObject([{ outcome: 'rejected', code: 'leader_plan_proposal_missing' }]);
 expect(await events(f, 'leader_plan_applied')).toHaveLength(0);
 expect((await events(f, 'leader_plan_failed')).map(entry => entry.code)).toEqual(['leader_plan_proposal_missing']);
 expect(await lane(f)).toMatchObject({ mailbox_cursor: '0' });
 // Once backoff expires, the unconsumed mailbox re-awakens the Leader automatically.
 await f.db.query("UPDATE project_events SET data=data||jsonb_build_object('retry_after',0) WHERE kind='leader_plan_failed'");
 expect((await f.service.tickLeaderAttempts(OWNER, TENANT)).created).toBe(1);
});
