#!/usr/bin/env node
/**
 * PI-SINGLEHOST · `npm run check:stack` (docs/operations/single-host.md).
 *
 * Starts the real supervisor with 1 API + 2 harness + 2 worker OS processes against a throwaway
 * schema on the dedicated test database, reuses the check:multipod workload as the seed, samples
 * the database while the stack runs, then asserts the single-host invariants:
 *
 *   harness_processes=2, worker_processes=2
 *   max_concurrent_attempts <= MAX_ACTIVE_ATTEMPTS (deployment-wide, not per process)
 *   double_activation=0 (and no epoch reuse, no assignment duplicated, no dead-lettered outbox row)
 *
 * Everything printed is measured: process counts come from the supervisor's own state file,
 * attempt peaks are sampled from Postgres, the rest is SQL. Exit code is non-zero when a stated
 * invariant does not hold, when the stack crashes, or when the seeded workload never activates.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = fileURLToPath(new URL('..', import.meta.url));
const HARNESSES = 2;
const WORKERS = 2;
/** The seeded workload lives in the tenant the stack's workers are bound to (scripts/stack.mjs). */
const TENANT = 'demo';
const MAX_ACTIVE = Number(process.env.MAX_ACTIVE_ATTEMPTS ?? 2);
const RUN_MS = Number(process.env.STACK_CHECK_RUN_MS ?? 25000);
const SAMPLE_MS = 50;

const fail = message => {
  throw new Error(message);
};
const lastLines = (text, count = 40) => text.trimEnd().split('\n').slice(-count);

/** A supervisor child: output is echoed, kept for failure reports, and never restarted here. */
function run(command, args, env, label) {
  const child = spawn(command, args, { cwd: root, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = [];
  const pump = chunk => {
    for (const line of chunk.toString().split('\n')) if (line.trim()) {
      output.push(line);
      if (output.length > 400) output.shift();
      console.log(`[${label}] ${line}`);
    }
  };
  child.stdout.on('data', pump);
  child.stderr.on('data', pump);
  const exited = new Promise(done => child.on('exit', (code, signal) => done({ code, signal })));
  return { child, output, exited };
}

/** Three port blocks: the supervisor derives harness i from base+i-1, so each role needs a run. */
async function freeBlock(size, used) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const start = 20000 + Math.floor(Math.random() * 30000);
    if (start + size > 65535) continue;
    if (Array.from({ length: size }, (_, index) => start + index).some(port => used.has(port))) continue;
    const servers = [];
    try {
      for (let index = 0; index < size; index++) {
        const server = createServer();
        await new Promise((done, reject) => {
          server.once('error', reject);
          server.listen(start + index, '127.0.0.1', done);
        });
        servers.push(server);
      }
      for (let index = 0; index < size; index++) used.add(start + index);
      return start;
    } catch {
      for (let index = 0; index < servers.length; index++) used.delete(start + index);
    } finally {
      await Promise.all(servers.map(server => new Promise(done => server.close(done))));
    }
  }
  throw new Error('could not find free local ports');
}

function readState(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

async function main() {
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55491/harness_test';
  // Same protection as check:multipod: a throwaway schema on the test database only.
  if (new URL(url).pathname !== '/harness_test') fail('stack check only runs against harness_test');
  if (!Number.isInteger(MAX_ACTIVE) || MAX_ACTIVE < 1 || MAX_ACTIVE > 16) fail('MAX_ACTIVE_ATTEMPTS must be 1..16');
  if (!Number.isFinite(RUN_MS) || RUN_MS < 5000 || RUN_MS > 300000) fail('STACK_CHECK_RUN_MS must be 5000..300000');

  const schema = `stack_${randomUUID().replaceAll('-', '')}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'stack-check-'));
  const stateFile = join(dataDir, 'stack.json');
  let stack = null;
  let stackExit = null;
  let observer = null;
  let cleanup = null;
  const started = Date.now();

  try {
    console.log(`check:stack schema=${schema} harnesses=${HARNESSES} workers=${WORKERS} max_active_attempts=${MAX_ACTIVE} run_ms=${RUN_MS}`);

    // 1. Seed the check:multipod workload through its own seed role: migrations + 2 projects with
    //    ready workitems, policies and queued commands. Same fixture stores the stack will use, and
    //    the demo tenant so the harness replicas and workers actually share the work.
    const seeded = run(process.execPath, ['--import', 'tsx', 'scripts/multipod-check.ts'], {
      MULTIPOD_ROLE: 'seed', MULTIPOD_URL: url, MULTIPOD_SCHEMA: schema, MULTIPOD_DIR: dataDir, MULTIPOD_TENANT: TENANT,
    }, 'seed');
    const seedExit = await seeded.exited;
    if (seedExit.code !== 0) fail(`seeding failed (exit=${seedExit.code} signal=${seedExit.signal})\n${lastLines(seeded.output.join('\n')).join('\n')}`);
    const seedReport = JSON.parse(seeded.output.filter(line => line.startsWith('{')).at(-1) ?? '{}');
    console.log(`seed_commands=${seedReport.seeded_commands ?? 'unknown'} seed_ms=${Date.now() - started}`);

    // 2. Start the real supervisor. Ports are probed here so a local dev stack never collides.
    const used = new Set();
    const apiPort = await freeBlock(1, used);
    const harnessPort = await freeBlock(HARNESSES, used);
    const workerPort = await freeBlock(WORKERS, used);
    const supervisor = run(process.execPath, [
      'scripts/stack.mjs', '--harness', String(HARNESSES), '--workers', String(WORKERS),
      '--db', url, '--data-dir', dataDir,
      '--api-port', String(apiPort), '--harness-port', String(harnessPort), '--worker-port', String(workerPort),
    ], { DB_SCHEMA: schema, MAX_ACTIVE_ATTEMPTS: String(MAX_ACTIVE) }, 'stack');
    stack = supervisor.child;
    supervisor.exited.then(exit => {
      stackExit = exit;
    });

    let snapshot = null;
    const readyDeadline = Date.now() + 120000;
    while (Date.now() < readyDeadline) {
      if (stackExit) fail(`stack exited during startup (exit=${stackExit.code} signal=${stackExit.signal})\n${lastLines(supervisor.output.join('\n')).join('\n')}`);
      const state = readState(stateFile);
      if (state?.state === 'ready' && state.children?.length && state.children.every(child => child.ready)) {
        snapshot = state;
        break;
      }
      await delay(250);
    }
    if (!snapshot) fail(`stack was not ready in time\n${lastLines(supervisor.output.join('\n')).join('\n')}`);
    const harnessProcesses = snapshot.children.filter(child => child.role === 'harness').length;
    const workerProcesses = snapshot.children.filter(child => child.role === 'worker').length;
    console.log(`stack_ready_ms=${Date.now() - started} supervisor_pid=${snapshot.supervisor_pid} ports=api:${apiPort},harness:${harnessPort}+,worker:${workerPort}+`);

    // 3. Sample the database while the replicas work; the peak is a measurement, not a claim.
    observer = new pg.Client({ connectionString: url });
    await observer.connect();
    await observer.query(`SET search_path TO "${schema}", public`);
    let peak = 0;
    let samples = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        try {
          const result = await observer.query('SELECT count(*)::int AS n FROM attempts WHERE writable');
          peak = Math.max(peak, Number(result.rows[0]?.n ?? 0));
          samples++;
        } catch {
          // A sample that races with teardown is not a finding.
        }
        await delay(SAMPLE_MS);
      }
    })();
    const uiStatus = await fetch(`http://127.0.0.1:${apiPort}/`, { signal: AbortSignal.timeout(3000) }).then(response => response.status).catch(() => 0);
    const apiReady = await fetch(`http://127.0.0.1:${apiPort}/ready`, { signal: AbortSignal.timeout(3000) }).then(response => response.ok).catch(() => false);
    await delay(RUN_MS);
    sampling = false;
    await sampler;

    // 4. Stop the supervisor and let it stop the children in reverse order.
    stack.kill('SIGTERM');
    const stopDeadline = Date.now() + 30000;
    while (!stackExit && Date.now() < stopDeadline) await delay(100);
    if (!stackExit) {
      stack.kill('SIGKILL');
      fail('supervisor did not stop within 30s');
    }
    const finalState = readState(stateFile);
    const stoppedCleanly = finalState?.children?.every(child => child.exit_code === 0 && child.signal === null) ?? false;

    // 5. Measure the invariants from the database.
    const one = async (sql, values = []) => Number((await observer.query(sql, values)).rows[0]?.n ?? 0);
    const outboxDone = await one("SELECT count(*)::int AS n FROM outbox WHERE state='done'");
    const outboxDead = await one("SELECT count(*)::int AS n FROM outbox WHERE state='dead'");
    const assignCommands = await one("SELECT count(*)::int AS n FROM commands WHERE tenant_id=$1 AND kind='AssignWorkItem'", [TENANT]);
    const uniqueWorkitems = await one("SELECT count(DISTINCT (project_id,payload->>'workitem_id'))::int AS n FROM commands WHERE tenant_id=$1 AND kind='AssignWorkItem'", [TENANT]);
    const doubleActivation = await one('SELECT count(*)::int AS n FROM (SELECT binding_id FROM attempts WHERE tenant_id=$1 AND writable GROUP BY binding_id HAVING count(*)>1) doubled', [TENANT]);
    const epochReuse = await one('SELECT count(*)::int AS n FROM (SELECT binding_id,epoch FROM attempts WHERE tenant_id=$1 GROUP BY binding_id,epoch HAVING count(*)>1) reused', [TENANT]);
    const attempts = await one('SELECT count(*)::int AS n FROM attempts WHERE tenant_id=$1', [TENANT]);
    const leaseOwners = (await observer.query('SELECT worker_id, count(*)::int AS n FROM execution_leases WHERE worker_id IS NOT NULL GROUP BY worker_id ORDER BY worker_id')).rows;

    const lines = [
      `harness_processes=${harnessProcesses} worker_processes=${workerProcesses} supervisor_exit=${stackExit.code ?? 'null'}`,
      `max_concurrent_attempts=${peak} max_active_attempts=${MAX_ACTIVE} samples=${samples}`,
      `double_activation=${doubleActivation} epoch_reuse=${epochReuse}`,
      `assign_commands=${assignCommands} unique_workitems=${uniqueWorkitems} attempts=${attempts}`,
      `outbox_done=${outboxDone} outbox_dead=${outboxDead}`,
      `worker_lease_owners=${leaseOwners.map(row => `${row.worker_id}:${row.n}`).join(',') || '(none)'}`,
      `api_ready=${apiReady} ui_http_status=${uiStatus} graceful_child_exits=${stoppedCleanly}`,
    ];
    for (const line of lines) console.log(line);

    const failures = [];
    if (harnessProcesses !== HARNESSES) failures.push(`harness_processes=${harnessProcesses} != ${HARNESSES}`);
    if (workerProcesses !== WORKERS) failures.push(`worker_processes=${workerProcesses} != ${WORKERS}`);
    if (peak > MAX_ACTIVE) failures.push(`max_concurrent_attempts=${peak} exceeds MAX_ACTIVE_ATTEMPTS=${MAX_ACTIVE}`);
    if (peak < 1) failures.push('no attempt ever became writable: the stack never did real work');
    if (doubleActivation !== 0 || epochReuse !== 0) failures.push('the database holds a double activation or a reused epoch');
    if (assignCommands !== uniqueWorkitems) failures.push(`assign_commands=${assignCommands} != unique_workitems=${uniqueWorkitems}`);
    if (outboxDead !== 0) failures.push(`outbox dead-lettered ${outboxDead} job(s)`);
    if (stackExit.code !== 0) failures.push(`supervisor exited ${stackExit.code}`);
    if (failures.length) {
      for (const failure of failures) console.error(`FAIL ${failure}`);
      process.exitCode = 1;
    } else {
      console.log('OK single-host invariants hold');
    }
  } finally {
    if (stack && !stackExit) stack.kill('SIGKILL');
    await observer?.end().catch(() => {});
    cleanup = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55491/harness_test' });
    try {
      await cleanup.connect();
      await cleanup.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } catch {
      // The throwaway schema may already be gone; never mask the real result.
    } finally {
      await cleanup.end().catch(() => {});
    }
    rmSync(dataDir, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}