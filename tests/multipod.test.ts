/**
 * PI-MULTIPOD · two harness instances on one Postgres (docs/operations/multipod.md).
 *
 * Every test here builds a *second* `HarnessService` over the same database and races the two
 * instances. The assertions are about the database, not about what either instance reported: two
 * processes may both think they dispatched, but the library must hold exactly one attempt, one
 * command and one event.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { JobAdapterFixture } from '@harness/adapters';
import type { ProjectProjection } from '@harness/contracts';
import { HarnessService } from '../apps/harness/src/gateway.js';
import { createHarnessFixture, fixtureWork } from '../apps/harness/src/testing.js';
import { JobReconciler } from '../apps/harness/src/job-reconciler.js';

const silent = { info() {}, warn() {}, error() {} };
type Fixture = Awaited<ReturnType<typeof createHarnessFixture>>;

let f: Fixture;
/** Two control loops, two owners, one database — the multi-replica shape. */
let pods: HarnessService[];

beforeEach(async () => {
 f = await createHarnessFixture();
 pods = ['pod-a', 'pod-b'].map(() => new HarnessService({ db: f.db, pm: f.pm, tools: f.tools, objects: f.objects, logger: silent }));
});
afterEach(async () => {
 await Promise.all(pods.map(pod => pod.settleLeaderPlans().catch(() => {})));
 await f.close();
});

const tenant = (): string => f.actor.tenant;
const count = async (sql: string, values: unknown[] = []): Promise<number> =>
 Number((await f.db.query(sql, values)).rows[0]?.n ?? 0);
const work = (id: string): ProjectProjection['workitems'][number] =>
 ({ id, title: `工作项 ${id}`, revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false });

/** Invariant 1: the outbox row is the only claim token; a second instance must never redo the work. */
test('outbox: one row is consumed by exactly one instance (no duplicated command, effect or event)', async () => {
 const keys = Array.from({ length: 6 }, (_, index) => `multipod-msg-${index}`);
 for (const key of keys) await f.service.submit(f.actor, f.projectId, { kind: 'Message', payload: { text: key } }, key);
 const pending = await count("SELECT count(*)::int AS n FROM outbox WHERE state='pending'");
 expect(pending).toBe(keys.length);
 const claims = Array.from({ length: 12 }, (_, index) => pods[index % 2]!.processOne(index % 2 === 0 ? 'pod-a' : 'pod-b'));
 expect((await Promise.all(claims)).filter(Boolean)).toHaveLength(keys.length);
 const commands = (await f.db.query("SELECT id FROM commands WHERE tenant_id=$1 AND idempotency_key=ANY($2::text[])", [tenant(), keys])).rows.map(row => String(row.id));
 expect(commands).toHaveLength(keys.length);
 expect(await count("SELECT count(*)::int AS n FROM commands WHERE tenant_id=$1 AND idempotency_key=ANY($2::text[]) AND status='confirmed'", [tenant(), keys])).toBe(keys.length);
 // One execution per command: the effect, the command event and the PM result each exist exactly once.
 expect(await count("SELECT count(*)::int AS n FROM logical_effects WHERE tenant_id=$1 AND command_id=ANY($2::text[]) AND state='confirmed'", [tenant(), commands])).toBe(keys.length);
 expect(await count("SELECT count(*)::int AS n FROM project_events WHERE tenant_id=$1 AND kind='CommandStatusChanged' AND data->>'command_id'=ANY($2::text[])", [tenant(), commands])).toBe(keys.length);
 expect(await count("SELECT count(*)::int AS n FROM project_events WHERE tenant_id=$1 AND kind='CommandAccepted' AND data->>'command_id'=ANY($2::text[])", [tenant(), commands])).toBe(keys.length);
 // The outbox itself proves single consumption: every job was claimed exactly once and finished.
 expect(await count("SELECT COALESCE(sum(attempt_count),0)::int AS n FROM outbox WHERE tenant_id=$1 AND kind='PMCommand' AND payload->>'command_id'=ANY($2::text[])", [tenant(), commands])).toBe(keys.length);
 expect(await count("SELECT count(*)::int AS n FROM outbox WHERE tenant_id=$1 AND state<>'done' AND payload->>'command_id'=ANY($2::text[])", [tenant(), commands])).toBe(0);
});

/** Invariant 2: the lane row is the single holder; a loser is told the lane is busy, never admitted. */
test('leader lane: concurrent claims from two instances admit exactly one holder', async () => {
 const results = await Promise.all(Array.from({ length: 8 }, (_, index) => {
  const pod = pods[index % 2]!;
  return pod.claimLeader(f.a, f.projectId, `pod-${index % 2}-${index}`, 120_000)
   .then(row => ({ ok: true as const, epoch: Number(row.epoch) }))
   .catch(error => ({ ok: false as const, code: error instanceof Error ? error.message : String(error) }));
 }));
 expect(results.filter(entry => entry.ok)).toHaveLength(1);
 expect(results.filter(entry => !entry.ok).map(entry => (entry as { code: string }).code)).toEqual(Array(7).fill('leader_lane_busy'));
 const lane = (await f.db.query('SELECT holder,epoch,lease_deadline FROM leader_sessions WHERE tenant_id=$1 AND project_id=$2', [tenant(), f.projectId])).rows;
 expect(lane).toHaveLength(1);
 expect(Number(lane[0]!.epoch)).toBe(1);
 expect(new Date(String(lane[0]!.lease_deadline)).getTime()).toBeGreaterThan(Date.now());
});

/**
 * Invariant 3: the budget is a database fact, not a per-process or per-project number. Two replicas
 * serving two projects with `MAX_ACTIVE_ATTEMPTS=2` must still run two attempts in total, because the
 * budget that is now counted per project and per process would be 2 x 2 x 2.
 */
test('concurrency budget: two instances across two projects never exceed the configured 2', async () => {
 const previous = process.env.MAX_ACTIVE_ATTEMPTS;
 process.env.MAX_ACTIVE_ATTEMPTS = '2';
 try {
  const second = 'project-two';
  await f.command({ kind: 'CreateProject', payload: { name: '第二项目', team_id: f.team.teamId, user_choice: 'new' } }, second);
  await f.service.setPolicy(f.actor, second, 'full_access', 0, 'second-policy');
  await f.command({ kind: 'RevisePlan', payload: { workitems: [work('a1'), work('a2')] } }, second);
  await f.plan([work('w1'), work('w2')]);
  const outcomes = await Promise.all(pods.map((pod, index) => pod.tickReadyDispatch(`pod-${index}`, tenant(), [f.projectId, second])));
  const writable = await count('SELECT count(*)::int AS n FROM attempts WHERE tenant_id=$1 AND writable', [tenant()]);
  expect(writable).toBe(2);
  expect(await count('SELECT count(*)::int AS n FROM attempts WHERE tenant_id=$1', [tenant()])).toBe(writable);
  expect(await count('SELECT count(DISTINCT workitem_id)::int AS n FROM bindings WHERE tenant_id=$1', [tenant()])).toBe(writable);
  // Both replicas may report a command they both read; what must never repeat is the work itself.
  expect(outcomes.flatMap(list => list.flatMap(outcome => outcome.dispatched)).length).toBeGreaterThanOrEqual(writable);
  for (const list of outcomes) expect(new Set(list.flatMap(outcome => outcome.dispatched.map(entry => entry.workitem_id))).size).toBe(list.flatMap(outcome => outcome.dispatched).length);
 } finally {
  if (previous === undefined) delete process.env.MAX_ACTIVE_ATTEMPTS; else process.env.MAX_ACTIVE_ATTEMPTS = previous;
 }
});

/** Invariant 4: one ready workitem is assigned once, whatever the tick interleaving. */
test('dispatch: the same ready workitem is never assigned twice by two instances', async () => {
 await f.plan([fixtureWork]);
 const outcomes = await Promise.all(pods.map((pod, index) => pod.tickReadyDispatch(`pod-${index}`, tenant(), [f.projectId])));
 const reported = outcomes.flatMap(list => list.flatMap(outcome => outcome.dispatched));
 expect(reported.map(entry => entry.workitem_id)).toEqual(['work', 'work']);
 expect(new Set(reported.map(entry => entry.command_id)).size).toBe(1);
 expect(await count("SELECT count(*)::int AS n FROM commands WHERE tenant_id=$1 AND kind='AssignWorkItem'", [tenant()])).toBe(1);
 expect(await count('SELECT count(*)::int AS n FROM attempts WHERE tenant_id=$1', [tenant()])).toBe(1);
 expect(await count('SELECT count(*)::int AS n FROM attempts WHERE tenant_id=$1 AND writable', [tenant()])).toBe(1);
 expect(await count("SELECT count(*)::int AS n FROM bindings WHERE tenant_id=$1 AND workitem_id='work'", [tenant()])).toBe(1);
 expect(await count("SELECT count(*)::int AS n FROM project_events WHERE tenant_id=$1 AND kind='AssignmentCreated'", [tenant()])).toBe(1);
});

/**
 * The stale-snapshot window: a replica that read the ready set before its peer committed derives a
 * different binding generation, so its `AssignWorkItem` key differs. The database still holds one
 * attempt for one work revision — the retry adopts the unclaimed assignment instead of superseding it.
 */
test('dispatch: a stale-geneneration retry adopts the unclaimed assignment instead of reopening the epoch', async () => {
 await f.plan([fixtureWork]);
 await pods[0]!.tickReadyDispatch('pod-a', tenant(), [f.projectId]);
 const binding = (await f.db.query("SELECT member_id FROM bindings WHERE tenant_id=$1 AND workitem_id='work'", [tenant()])).rows[0]!;
 const lane = await pods[1]!.claimLeader(f.a, f.projectId, 'pod-b', 120_000, 'direct_execution');
 const retried = await pods[1]!.assign({ tenant: tenant(), actor: 'scheduler', correlation: 'pod-b' }, f.projectId,
  { member_id: String(binding.member_id), workitem_id: 'work', work_revision: 1, holder: 'pod-b', leader_epoch: Number(lane.epoch), request_id: 'stale-snapshot-retry' });
 const attempts = (await f.db.query('SELECT id,epoch,phase,writable FROM attempts WHERE tenant_id=$1 ORDER BY epoch', [tenant()])).rows;
 expect(attempts).toHaveLength(1);
 expect(String(retried.id)).toBe(String(attempts[0]!.id));
 expect(attempts[0]).toMatchObject({ epoch: 1, phase: 'created', writable: true });
 expect(await count("SELECT count(*)::int AS n FROM project_events WHERE tenant_id=$1 AND kind='AssignmentCreated'", [tenant()])).toBe(1);
});

/** Invariant 5: the sweep is guarded by its own conditional update, so a second instance is a no-op. */
test('lease reclaim: two instances sweeping the same expired lease reclaim it once', async () => {
 await f.plan([fixtureWork]);
 await pods[0]!.tickReadyDispatch('pod-a', tenant(), [f.projectId]);
 const lease = await pods[0]!.claimExecution(tenant(), 'worker-a', 120_000);
 expect(lease).not.toBeNull();
 await f.db.query("UPDATE execution_leases SET deadline=clock_timestamp()-interval '5 minutes' WHERE tenant_id=$1", [tenant()]);
 const [first, second] = await Promise.all([pods[0]!.tickExpiredLeases(tenant()), pods[1]!.tickExpiredLeases(tenant())]);
 expect(first.length + second.length).toBe(1);
 expect(await count("SELECT count(*)::int AS n FROM project_events WHERE tenant_id=$1 AND kind='execution_lease_reclaimed'", [tenant()])).toBe(1);
 expect(await count("SELECT count(*)::int AS n FROM project_events WHERE tenant_id=$1 AND kind='run.phase_changed' AND data->>'reason_code'='execution_lease_expired'", [tenant()])).toBe(1);
 expect(await count("SELECT count(*)::int AS n FROM attempts WHERE tenant_id=$1 AND writable", [tenant()])).toBe(0);
 expect(await count("SELECT count(*)::int AS n FROM bindings WHERE tenant_id=$1 AND state='released'", [tenant()])).toBe(1);
 // A third sweep, now that the lease is already expired, must not resurrect anything.
 expect(await pods[1]!.tickExpiredLeases(tenant())).toEqual([]);
});
/** Invariant 5, second half: job reconciliation is idempotent, so two watchers record one fact. */
test('job reconcile: two instances observing the same job record one state change', async () => {
 const root = mkdtempSync(joinPath(tmpdir(), 'multipod-jobs-'));
 try {
  const jobs = new JobAdapterFixture(joinPath(root, 'jobs.json'));
  const submitted = await jobs.submit({ tenant: tenant(), requestKey: 'job-key', specDigest: 'spec', leaseId: 'lease-1' });
  await jobs.observeFixtureTransition(tenant(), 'job-key', 'succeeded');
  await f.plan([fixtureWork]);
  await pods[0]!.tickReadyDispatch('pod-a', tenant(), [f.projectId]);
  const attempt = String((await f.db.query('SELECT id FROM attempts WHERE tenant_id=$1 LIMIT 1', [tenant()])).rows[0]!.id);
  await f.db.query(`INSERT INTO job_handles(tenant_id,id,project_id,workitem_id,platform,namespace,external_job_id,request_key,origin_attempt,desired_state,observed_state,observed_at,lease_ref,reconciliation_state,data,actor_id,correlation_id)
   VALUES($1,'job-1',$2,'work','fixture','default',$3,'job-key',$4,'running','running',clock_timestamp(),'lease-1','observed',$5,'job-watcher','correlation')`,
   [tenant(), f.projectId, submitted.externalJobId, attempt, JSON.stringify({ source_revision: 2, lease_state: 'valid' })]);
  const observed = await Promise.all([new JobReconciler(f.db, jobs), new JobReconciler(f.db, jobs)].map(reconciler => reconciler.observeRunning()));
  expect(observed).toEqual([1, 1]);
  expect((await f.db.query('SELECT observed_state,reconciliation_state,external_job_id FROM job_handles WHERE tenant_id=$1', [tenant()])).rows[0])
   .toMatchObject({ observed_state: 'succeeded', reconciliation_state: 'observed', external_job_id: submitted.externalJobId });
  expect(await count("SELECT count(*)::int AS n FROM project_events WHERE tenant_id=$1 AND kind='JobStateObserved'", [tenant()])).toBe(1);
  expect(await count("SELECT count(*)::int AS n FROM mailbox WHERE tenant_id=$1 AND kind='JobStateObserved'", [tenant()])).toBe(1);
 } finally { rmSync(root, { recursive: true, force: true }); }
});