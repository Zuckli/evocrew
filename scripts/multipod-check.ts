/**
 * PI-MULTIPOD · cross-process check (docs/operations/multipod.md).
 *
 * Two OS processes, one Postgres schema, ~30 seconds of ordinary control loops. The parent seeds a
 * project, then forks two workers that each drain the outbox, dispatch the ready set and take the
 * leader lane as fast as they can. Everything printed below is measured from the database, not from
 * what the processes believe: the only way two replicas stay safe is that the database is the
 * arbiter.
 *
 *   npm run check:multipod
 *
 * Exit code is non-zero when a stated invariant does not hold.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Database } from '@harness/db';
import type { AdapterCommand, AdapterResult, Approval, CapabilityProfile, PmAdapter, ToolAdapter } from '@harness/adapters';
import { FilePmFixture, FileToolFixture } from '@harness/adapters';
import { MemoryObjectFixture } from '../packages/adapters/src/fixtures.js';
import type { Actor, CommandInput, ProjectProjection } from '@harness/contracts';
import { HarnessService } from '../apps/harness/src/gateway.js';

/** `MULTIPOD_TENANT` lets the single-host check seed the tenant its workers are bound to. */
const TENANT = process.env.MULTIPOD_TENANT ?? 'tenant';
/** Two projects on purpose: a per-project budget would multiply by two, a per-process one by four. */
const PROJECTS = ['project', 'project-two'] as const;
const PROJECT = PROJECTS[0];
const OWNER_PREFIX = 'multipod';
const WORKITEMS = 3;
const MESSAGES = 12;
const RUN_SECONDS = 30;
const BUDGET = 2;
const silent = { info() {}, warn() {}, error() {} };
const sleep = (ms: number): Promise<void> => new Promise(done => setTimeout(done, ms));
const a = { tenant: TENANT, actor: 'check', correlation: 'multipod-check' };
const actor: Actor = { tenant: TENANT, id: 'check', role: 'user', projects: ['*'], canApprove: true };

/**
 * The fixture adapters persist through a single-writer lock file, which is exactly what a real
 * remote PM does not have. Two replicas can collide on it, so the check retries the *fixture*
 * contention; the harness never sees it, and it must not be read as a harness conflict.
 */
const locked = (error: unknown): boolean => /fixture_state_locked/.test(error instanceof Error ? error.message : String(error));
async function retryLocked<T>(run: () => Promise<T>): Promise<T> {
 for (let attempt = 0; ; attempt++) {
  try { return await run(); } catch (error) { if (!locked(error) || attempt > 200) throw error; await sleep(2 + Math.random() * 12); }
 }
}
class RetryPm implements PmAdapter {
 readonly profile: CapabilityProfile;
 constructor(readonly inner: PmAdapter) { this.profile = inner.profile; }
 readProject(tenant: string, projectId: string) { return retryLocked(() => this.inner.readProject(tenant, projectId)); }
 readPolicy(tenant: string, scope: string) { return retryLocked(() => this.inner.readPolicy(tenant, scope)); }
 execute(command: AdapterCommand) { return retryLocked(() => this.inner.execute(command)); }
 reconcile(command: AdapterCommand): Promise<AdapterResult | { status: 'not_found' }> { return retryLocked(() => this.inner.reconcile(command)); }
 setPolicy(input: { tenant: string; scope: string; mode: Parameters<PmAdapter['setPolicy']>[0]['mode']; expectedVersion: number; actor: string; requestKey: string }) { return retryLocked(() => this.inner.setPolicy(input)); }
 recordApproval(input: { tenant: string; projectId: string; approval: Approval; actor: string; requestKey: string }) { return retryLocked(() => this.inner.recordApproval(input)); }
}
class RetryTools implements ToolAdapter {
 readonly profile: CapabilityProfile;
 constructor(readonly inner: ToolAdapter) { this.profile = inner.profile; }
 execute(input: Parameters<ToolAdapter['execute']>[0]) { return retryLocked(() => this.inner.execute(input)); }
 reconcile(input: Parameters<ToolAdapter['execute']>[0]) { return retryLocked(() => this.inner.reconcile(input)); }
}

const migrations = (): string => resolve(process.cwd(), 'packages/db/migrations');

/** One worker process: an ordinary harness replica with its own pool, owner id and adapters. */
async function worker(): Promise<void> {
 const url = process.env.MULTIPOD_URL!, schema = process.env.MULTIPOD_SCHEMA!, dir = process.env.MULTIPOD_DIR!, owner = process.env.MULTIPOD_OWNER!;
 const db = new Database(url, schema, 8, migrations());
 const service = new HarnessService({
  db,
  pm: new RetryPm(new FilePmFixture(join(dir, 'fixture-pm.json'))),
  tools: new RetryTools(new FileToolFixture(join(dir, 'fixture-tools.json'))),
  objects: new MemoryObjectFixture(),
  logger: silent,
  maxActiveAttempts: BUDGET,
 });
 const stats = { owner, peak: 0, processed: 0, reclaims: 0, dispatches: 0, conflicts: 0, lane_acquisitions: 0 };
 const deadline = Date.now() + RUN_SECONDS * 1000;
 while (Date.now() < deadline) {
  try {
   for (let step = 0; step < 3; step++) if (await service.processOne(owner)) stats.processed++;
   // Sampled, so the parent reports a measured peak rather than a claim.
   stats.peak = Math.max(stats.peak, Number((await db.query('SELECT count(*)::int AS n FROM attempts WHERE tenant_id=$1 AND writable', [TENANT])).rows[0]?.n ?? 0));
   stats.reclaims += (await service.tickExpiredLeases(TENANT)).length;
   for (const outcome of await service.tickReadyDispatch(owner, TENANT, [...PROJECTS])) stats.dispatches += outcome.dispatched.length;
   // A pure lane probe: whoever wins holds it for a moment, everyone else must be refused.
   try {
    const lane = await service.claimLeader(a, PROJECT, owner, 5000, 'decision');
    stats.lane_acquisitions++;
    await service.finishLeader(a, PROJECT, owner, Number(lane.epoch), String(lane.mailbox_cursor));
   } catch (error) {
    if ((error instanceof Error ? error.message : String(error)) === 'leader_lane_busy') stats.conflicts++;
   }
  } catch (error) {
   // A tick may legitimately fail (project missing during seeding); the loop must survive it.
   if (!(error instanceof Error)) throw error;
  }
  await sleep(15 + Math.random() * 20);
 }
 const path = join(dir, `worker-${owner}.json`);
 (await import('node:fs')).writeFileSync(path, JSON.stringify(stats));
 await db.close();
}

/** Seeds a project the workers can actually dispatch: team, policy, plan and a queue of jobs. */
async function seed(db: Database, dir: string): Promise<{ commands: number }> {
 const service = new HarnessService({
  db,
  pm: new RetryPm(new FilePmFixture(join(dir, 'fixture-pm.json'))),
  tools: new RetryTools(new FileToolFixture(join(dir, 'fixture-tools.json'))),
  objects: new MemoryObjectFixture(),
  logger: silent,
  maxActiveAttempts: BUDGET,
 });
 const team = await service.repo.createTeam(a, 'Multipod team');
 const drain = async (row: { id: unknown }): Promise<void> => {
  for (let step = 0; step < 100; step++) {
   const status = String((await db.query('SELECT status FROM commands WHERE tenant_id=$1 AND id=$2', [TENANT, row.id])).rows[0]?.status ?? '');
   if (!['accepted', 'awaiting_pm', 'running'].includes(status)) return;
   if (!(await service.processOne('seed'))) return;
  }
 };
 // A seed command that does not confirm would make every later number meaningless.
 const submit = async (input: CommandInput, key: string, projectId: string = PROJECT): Promise<void> => {
  const row = await service.submit(actor, projectId, input, key);
  await drain(row);
  const status = String((await db.query('SELECT status,unknown_reason FROM commands WHERE tenant_id=$1 AND id=$2', [TENANT, row.id])).rows[0]?.status ?? '');
  if (status !== 'confirmed') throw new Error(`seed ${input.kind} for ${projectId} ended ${status}`);
 };
 await submit({ kind: 'CreateProject', payload: { name: 'Multipod check', team_id: team.teamId, user_choice: 'new' } }, PROJECT);
 await service.setPolicy(actor, '*', null, 1, 'check:global-policy');
 for (const projectId of PROJECTS) {
  if (projectId !== PROJECT) await submit({ kind: 'CreateProject', payload: { name: 'Multipod check two', team_id: team.teamId, user_choice: 'new' } }, `check:project:${projectId}`, projectId);
  await service.setPolicy(actor, projectId, 'full_access', 0, `check:policy:${projectId}`);
  const workitems: ProjectProjection['workitems'] = Array.from({ length: WORKITEMS }, (_, index) => ({
   id: `w${index + 1}`, title: `检查工作项 ${index + 1}`, revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false,
   actions: [{ step_id: 'save', generation: 1, action: 'save', target: `job${index + 1}`, args: { step: index } }],
  }));
  await submit({ kind: 'RevisePlan', payload: { workitems } }, `check:plan:${projectId}`, projectId);
 }
 // Queued, not drained: the workers must race for these rows, which is what invariant 1 measures.
 for (let index = 0; index < MESSAGES; index++) await service.submit(actor, PROJECT, { kind: 'Message', payload: { text: `multipod message ${index}` } }, `check:message-${index}`);
 return { commands: MESSAGES + 2 + PROJECTS.length };
}

interface Stats { owner: string; peak: number; processed: number; reclaims: number; dispatches: number; conflicts: number; lane_acquisitions: number }

async function main(): Promise<void> {
 const url = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55491/harness_test';
 // A throwaway schema on the test database only: this check must never touch a real deployment.
 if (new URL(url).pathname !== '/harness_test') throw new Error('multipod check only runs against harness_test');
 const schema = `multipod_${randomUUID().replaceAll('-', '')}`;
 const dir = mkdtempSync(join(tmpdir(), 'multipod-check-'));
 const db = new Database(url, schema, 8, migrations());
 const cleanup = new Database(url, 'public', 1, migrations());
 try {
  await db.migrate();
  const seeded = await seed(db, dir);
  for (const projectId of PROJECTS) if (!(await db.query('SELECT 1 FROM project_projections WHERE tenant_id=$1 AND id=$2', [TENANT, projectId])).rowCount) throw new Error(`project ${projectId} was not created`);
  const started = Date.now();
  const children = [1, 2].map(index => spawn(process.execPath, ['--import', 'tsx', 'scripts/multipod-check.ts'], {
   stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, MULTIPOD_ROLE: 'worker', MULTIPOD_URL: url, MULTIPOD_SCHEMA: schema, MULTIPOD_DIR: dir, MULTIPOD_OWNER: `${OWNER_PREFIX}-${index}` },
  }));
  // Live load: the workers must also drain commands submitted while they are running.
  const client = new HarnessService({
   db, pm: new RetryPm(new FilePmFixture(join(dir, 'fixture-pm.json'))), tools: new RetryTools(new FileToolFixture(join(dir, 'fixture-tools.json'))),
   objects: new MemoryObjectFixture(), logger: silent, maxActiveAttempts: BUDGET,
  });
  let live = 0;
  const load = (async () => {
   while (Date.now() < started + RUN_SECONDS * 1000 - 4000) {
    try { await client.submit(actor, PROJECT, { kind: 'Message', payload: { text: `live message ${live + 1}` } }, `check:live-${live + 1}`); live++; } catch { /* the project may still be settling */ }
    await sleep(700);
   }
  })();
  const exits = await Promise.all(children.map(child => new Promise<number | null>(done => child.on('exit', code => done(code)))));
  await load;
  const stats = readdirSync(dir).filter(name => name.startsWith('worker-')).map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')) as Stats);
  const one = async (sql: string, values: unknown[] = []): Promise<number> => Number((await db.query(sql, values)).rows[0]?.n ?? 0);
  const outboxDone = await one("SELECT count(*)::int AS n FROM outbox WHERE state='done'");
  const outboxOpen = await one("SELECT count(*)::int AS n FROM outbox WHERE state<>'done'");
  const assignCommands = await one("SELECT count(*)::int AS n FROM commands WHERE kind='AssignWorkItem'");
  // Invariant 4 is about commands: one ready workitem may attract one command, never one per replica.
  const assignWorkitems = await one("SELECT count(DISTINCT (project_id, payload->>'workitem_id'))::int AS n FROM commands WHERE tenant_id=$1 AND kind='AssignWorkItem'", [TENANT]);
  const attemptWorkitems = await one(`SELECT count(DISTINCT (b.project_id, b.workitem_id))::int AS n FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation WHERE a.tenant_id=$1`, [TENANT]);
  const outboxDead = await one("SELECT count(*)::int AS n FROM outbox WHERE state='dead'");
  const peak = Math.max(0, ...stats.map(entry => entry.peak));
  const probeConflicts = stats.reduce((sum, entry) => sum + entry.conflicts, 0);
  const dispatchConflicts = await one("SELECT count(*)::int AS n FROM project_events WHERE tenant_id=$1 AND kind='AssignmentWaiting' AND data->>'reason'='leader_lane_busy'", [TENANT]);
  const leaderConflicts = probeConflicts + dispatchConflicts;
  // A double activation would leave two live attempts on one binding; the database forbids it.
  const doubleActivation = await one('SELECT count(*)::int AS n FROM (SELECT binding_id FROM attempts WHERE tenant_id=$1 AND writable GROUP BY binding_id HAVING count(*)>1) doubled', [TENANT]);
  const epochReuse = await one('SELECT count(*)::int AS n FROM (SELECT binding_id,epoch FROM attempts WHERE tenant_id=$1 GROUP BY binding_id,epoch HAVING count(*)>1) reused', [TENANT]);
  const reclaimed = stats.reduce((sum, entry) => sum + entry.reclaims, 0);
  const lines = [
   `elapsed_ms=${Date.now() - started} workers=${children.length} exit=${exits.join(',')}`,
   `outbox_done=${outboxDone} outbox_open=${outboxOpen} outbox_dead=${outboxDead} seeded_commands=${seeded.commands} live_commands=${live}`,
   `assign_commands=${assignCommands} unique_workitems=${assignWorkitems} attempt_workitems=${attemptWorkitems} plan_workitems=${WORKITEMS * PROJECTS.length}`,
   `max_concurrent_attempts=${peak} max_active_attempts=${BUDGET}`,
   `leader_conflicts=${leaderConflicts} (probe=${probeConflicts} dispatch=${dispatchConflicts}) lane_acquisitions=${stats.reduce((sum, entry) => sum + entry.lane_acquisitions, 0)}`,
   `double_activation=${doubleActivation} epoch_reuse=${epochReuse} reclaimed_leases=${reclaimed}`,
   `processed_jobs=${stats.reduce((sum, entry) => sum + entry.processed, 0)} reported_dispatches=${stats.reduce((sum, entry) => sum + entry.dispatches, 0)}`,
  ];
  for (const line of lines) console.log(line);
  const failures: string[] = [];
  if (exits.some(code => code !== 0)) failures.push(`a worker exited with ${exits.join(',')}`);
  if (peak > BUDGET) failures.push(`max_concurrent_attempts=${peak} exceeds ${BUDGET}`);
  if (assignCommands !== assignWorkitems) failures.push(`assign_commands=${assignCommands} != unique_workitems=${assignWorkitems}`);
  if (doubleActivation !== 0 || epochReuse !== 0) failures.push('the database holds a double activation');
  // Pending is legitimate: a job refused for lack of budget retries when capacity frees. Dead is not.
  if (outboxDead !== 0) failures.push(`outbox dead-lettered ${outboxDead} job(s)`);
  if (failures.length) { for (const failure of failures) console.error(`FAIL ${failure}`); process.exitCode = 1; }
  else console.log('OK all invariants hold');
 } finally {
  await db.close().catch(() => {});
  await cleanup.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
  await cleanup.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
 }
}

/** Seed only: lets the single-host stack check (scripts/stack-check.mjs) reuse this exact workload. */
async function seedOnly(): Promise<void> {
 const db = new Database(process.env.MULTIPOD_URL!, process.env.MULTIPOD_SCHEMA!, 8, migrations());
 try {
  await db.migrate();
  const seeded = await seed(db, process.env.MULTIPOD_DIR!);
  console.log(JSON.stringify({ seeded_commands: seeded.commands }));
 } finally {
  await db.close();
 }
}

if (process.env.MULTIPOD_ROLE === 'worker') await worker();
else if (process.env.MULTIPOD_ROLE === 'seed') await seedOnly();
else await main();