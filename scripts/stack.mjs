#!/usr/bin/env node
/**
 * PI-SINGLEHOST · single-host, multi-process stack supervisor (docs/operations/single-host.md).
 *
 * One host, one Postgres, many ordinary OS processes: 1 API + N harness replicas + M workers.
 * The replicas share DATABASE_URL/DB_SCHEMA and are safe together because the database is the
 * arbiter (see docs/operations/multipod.md); this script only assigns ports, ids and data dirs.
 *
 *   npm run stack                                   # 1 api + 1 harness + 1 worker
 *   npm run stack -- --harness 2 --workers 2        # 1 api + 2 harness + 2 workers
 *   npm run stack -- --no-api --harness 2           # harvesting only
 *
 * Startup order is fixed: probe the database, start the API, start each harness and wait for
 * `/ready`, then each worker and wait for `/ready`, then print the process table. A child that
 * exits on its own is *not* restarted: its last stdout lines are printed and the stack stops with
 * a non-zero exit code, so a crash is never hidden behind a silent restart loop.
 */
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = fileURLToPath(new URL('..', import.meta.url));
/** The fixture/demo profile is single-tenant; a real deployment maps tenants in HARNESS_CONNECTIONS. */
const TENANT = 'demo';
const DEMO_ACTOR = { tenant: TENANT, id: 'demo-user', role: 'user', projects: ['*'], canApprove: true };
const TAIL_LINES = 40;
const FORCE_AFTER_MS = 10000;

const usage = `usage: node scripts/stack.mjs [options]

  --harness <n>        harness processes (default 1, 1..16)
  --workers <m>        worker processes (default 1, 1..16)
  --api | --no-api     start the API process (default: on)
  --db <url>           Postgres URL (default: $DATABASE_URL or harness_dev)
  --data-dir <dir>     fixture/object/workspace root (default: $DATA_DIR or .data/stack)
  --api-port <port>    API port, base for the single API process (default 4100)
  --harness-port <p>   base harness port; harness i uses p+i-1 (default 4200)
  --worker-port <p>    base worker port; worker i uses p+i-1 (default 4300)
  --help               this text

DB_SCHEMA, MAX_ACTIVE_ATTEMPTS, ADAPTER_MODE, PI_ENGINE and the rest of the environment are
passed through to every child. The stack owns the fixture tokens: INTERNAL_TOKENS is generated
for tenant "demo" so that each worker's WORKER_ID matches its service identity.`;

function fail(message) {
  throw new Error(message);
}
function integer(flag, raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 16) fail(`${flag} must be an integer between 1 and 16`);
  return value;
}
function tcpPort(flag, raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1024 || value > 65535) fail(`${flag} must be a TCP port between 1024 and 65535`);
  return value;
}
function parseArgs(argv) {
  const options = {
    harness: 1,
    workers: 1,
    api: true,
    db: process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55491/harness_dev',
    dataDir: process.env.DATA_DIR ?? '.data/stack',
    apiPort: 4100,
    harnessPort: 4200,
    workerPort: 4300,
  };
  for (let index = 0; index < argv.length; index++) {
    const [flag, inline] = argv[index].split('=');
    const value = () => (inline ?? argv[++index] ?? fail(`${flag} needs a value`));
    if (flag === '--harness') options.harness = integer(flag, value());
    else if (flag === '--workers') options.workers = integer(flag, value());
    else if (flag === '--api') options.api = true;
    else if (flag === '--no-api') options.api = false;
    else if (flag === '--db') options.db = value();
    else if (flag === '--data-dir') options.dataDir = value();
    else if (flag === '--api-port') options.apiPort = tcpPort(flag, value());
    else if (flag === '--harness-port') options.harnessPort = tcpPort(flag, value());
    else if (flag === '--worker-port') options.workerPort = tcpPort(flag, value());
    else if (flag === '--help' || flag === '-h') {
      console.log(usage);
      process.exit(0);
    } else fail(`unknown argument ${argv[index]}`);
  }
  const ports = [];
  if (options.api) ports.push(options.apiPort);
  for (let index = 0; index < options.harness; index++) ports.push(options.harnessPort + index);
  for (let index = 0; index < options.workers; index++) ports.push(options.workerPort + index);
  if (ports.some(port => port > 65535)) fail('a derived port exceeds 65535; lower the base port');
  if (new Set(ports).size !== ports.length) fail('service ports must be distinct');
  options.dataDir = resolve(options.dataDir);
  return options;
}
/** Passwords never reach the console or the state file. */
const redact = value => String(value).replace(/\/\/([^:/@]+):[^@]*@/, '//$1:***@');
const alive = record => record.child.exitCode === null && record.child.signalCode === null;

const options = parseArgs(process.argv.slice(2));
const schema = process.env.DB_SCHEMA ?? 'harness';
const dataDir = options.dataDir;
const logDir = resolve(dataDir, 'logs');
const stateFile = resolve(dataDir, 'stack.json');
const harnessUrl = index => `http://127.0.0.1:${options.harnessPort + index}`;

const apiToken = process.env.INTERNAL_API_TOKEN ?? 'fixture-api-token';
const schedulerToken = process.env.SCHEDULER_TOKEN ?? 'fixture-scheduler-token';
const workerIdentities = Array.from({ length: options.workers }, (_, index) => ({ id: `worker-${index + 1}`, token: `stack-worker-token-${index + 1}` }));
/** The harness maps a bearer token to a service identity; a worker's identity id is its WORKER_ID. */
const internalTokens = JSON.stringify({
  [apiToken]: { kind: 'api', tenant: TENANT, id: 'api' },
  [schedulerToken]: { kind: 'scheduler', tenant: TENANT, id: 'scheduler' },
  ...Object.fromEntries(workerIdentities.map(worker => [worker.token, { kind: 'worker', tenant: TENANT, id: worker.id }])),
});
const webDist = resolve(root, 'apps/web/dist');

const children = [];
let stopping = false;
let requestedExitCode = 0;
let shutdownPromise = null;
let stateSequence = 0;

const tail = (record, chunk) => {
  for (const line of chunk.toString().split('\n')) if (line.trim()) record.tail.push(line);
  if (record.tail.length > TAIL_LINES) record.tail.splice(0, record.tail.length - TAIL_LINES);
};
const state = async label => {
  const body = {
    state: label,
    supervisor_pid: process.pid,
    database: redact(options.db),
    schema,
    data_dir: dataDir,
    updated_at: new Date().toISOString(),
    children: children.map(record => ({ name: record.name, role: record.role, port: record.port, pid: record.pid, status: record.status, ready: record.status === 'ready', exit_code: record.exitCode, signal: record.signal, log: record.log })),
  };
  const temp = `${stateFile}.${process.pid}.${++stateSequence}.tmp`;
  await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`);
  await rename(temp, stateFile);
};

function start(role, name, script, env, port) {
  const log = resolve(logDir, `${name}.log`);
  const stream = createWriteStream(log, { flags: 'a' });
  const child = spawn(process.execPath, ['--import', 'tsx', script], { cwd: root, env: { ...process.env, DEMO_MODE: process.env.DEMO_MODE ?? 'true', HOST: process.env.HOST ?? '127.0.0.1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const record = { name, role, port, pid: child.pid, status: 'starting', exitCode: null, signal: null, log, tail: [], child };
  children.push(record);
  const pump = (chunk, target) => {
    const text = chunk.toString();
    for (const line of text.split('\n')) if (line) target.write(`[${name}] ${line}\n`);
    stream.write(text);
    tail(record, text);
  };
  child.stdout.on('data', chunk => pump(chunk, process.stdout));
  child.stderr.on('data', chunk => pump(chunk, process.stderr));
  child.on('exit', (code, signal) => {
    record.exitCode = code;
    record.signal = signal;
    record.status = 'exited';
    stream.end();
    void state('running').catch(() => {});
    if (stopping) return;
    // No automatic restart: a crash must surface, not turn into a silent loop.
    console.error(`\n${name} exited unexpectedly (exit=${code ?? 'null'} signal=${signal ?? 'none'}); last ${Math.min(record.tail.length, 20)} output line(s):`);
    for (const line of record.tail.slice(-20)) console.error(`  ${name}| ${line}`);
    requestedExitCode = code && code !== 0 ? code : 1;
    void shutdown('child-exited').then(() => process.exit(requestedExitCode));
  });
  void state('running').catch(() => {});
  return record;
}

async function waitReady(record, timeoutMs = 60000) {
  const url = `http://127.0.0.1:${record.port}/ready`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!alive(record)) throw new Error(`${record.name} exited during startup`);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        record.status = 'ready';
        await state('running');
        return;
      }
    } catch {
      // Not listening yet; the next probe decides.
    }
    await delay(200);
  }
  throw new Error(`readiness timed out after ${timeoutMs}ms: ${url}`);
}

async function probe(url) {
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    await client.query('SELECT 1');
  } catch (error) {
    throw new Error(`cannot reach postgres at ${redact(url)}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await client.end().catch(() => {});
  }
}

async function shutdown(reason) {
  if (shutdownPromise) return shutdownPromise;
  stopping = true;
  await state('stopping').catch(() => {});
  shutdownPromise = (async () => {
    console.log(`\nstopping stack (${reason}) in reverse order: ${[...children].reverse().map(record => record.name).join(' -> ') || '(none)'}`);
    for (const record of [...children].reverse()) if (alive(record)) record.child.kill('SIGTERM');
    const deadline = Date.now() + FORCE_AFTER_MS;
    while (Date.now() < deadline && children.some(alive)) await delay(100);
    const forced = children.filter(alive).map(record => record.name);
    if (forced.length) {
      console.warn(`graceful stop timed out after ${FORCE_AFTER_MS}ms, sending SIGKILL to: ${forced.join(', ')}`);
      for (const record of children) if (alive(record)) record.child.kill('SIGKILL');
    }
    const killDeadline = Date.now() + 3000;
    while (Date.now() < killDeadline && children.some(alive)) await delay(50);
    for (const record of children) console.log(`${record.name} exit=${record.exitCode ?? 'null'} signal=${record.signal ?? 'none'} log=${record.log}`);
    await state('stopped').catch(() => {});
  })();
  return shutdownPromise;
}

function printTable() {
  const rows = [['role', 'name', 'port', 'pid', 'status'], ...children.map(record => [record.role, record.name, String(record.port), String(record.pid), record.status])];
  const widths = rows[0].map((_, column) => Math.max(...rows.map(row => row[column].length)));
  console.log(rows.map(row => row.map((cell, column) => cell.padEnd(widths[column])).join('  ')).join('\n'));
}

async function main() {
  await mkdir(logDir, { recursive: true });
  await mkdir(resolve(dataDir, 'pi-workspaces'), { recursive: true });
  console.log(`stack: 1 api + ${options.harness} harness + ${options.workers} worker(s) on ${redact(options.db)} schema=${schema}`);
  await probe(options.db);

  const web = existsSync(resolve(webDist, 'index.html'));
  if (options.api) {
    start('api', 'api', 'apps/api/src/main.ts', {
      PORT: String(options.apiPort),
      HARNESS_CONNECTIONS: JSON.stringify({ [TENANT]: { url: harnessUrl(0), token: apiToken } }),
      AUTH_TOKENS: process.env.AUTH_TOKENS ?? JSON.stringify({ 'demo-user-token': DEMO_ACTOR }),
      ...(web ? { SERVE_WEB: 'true', WEB_DIST: webDist } : {}),
    }, options.apiPort);
  } else if (!web) {
    console.log('warning: apps/web/dist is missing; run `npm run build` to serve the UI from the API');
  }

  for (let index = 0; index < options.harness; index++) {
    const record = start('harness', `harness-${index + 1}`, 'apps/harness/src/main.ts', {
      PORT: String(options.harnessPort + index),
      POD_NAME: `harness-${index + 1}`,
      DATABASE_URL: options.db,
      DB_SCHEMA: schema,
      DATA_DIR: dataDir,
      ADAPTER_MODE: process.env.ADAPTER_MODE ?? 'fixture',
      // The first harness owns migrations; later replicas wait for them instead of racing.
      AUTO_MIGRATE: index === 0 ? (process.env.AUTO_MIGRATE ?? 'true') : 'false',
      INTERNAL_TOKENS: internalTokens,
    }, options.harnessPort + index);
    await waitReady(record);
  }

  for (let index = 0; index < options.workers; index++) {
    const worker = workerIdentities[index];
    const record = start('worker', worker.id, 'apps/worker/src/main.ts', {
      PORT: String(options.workerPort + index),
      HARNESS_URL: harnessUrl(0),
      WORKER_TOKEN: worker.token,
      WORKER_ID: worker.id,
      PI_WORKSPACE_ROOT: resolve(dataDir, 'pi-workspaces', worker.id),
      ...(process.env.PI_ENGINE ? { PI_ENGINE: process.env.PI_ENGINE } : {}),
    }, options.workerPort + index);
    await waitReady(record);
  }

  if (options.api) await waitReady(children.find(record => record.role === 'api'));
  await state('ready');
  console.log('');
  printTable();
  console.log('');
  if (options.api) console.log(`UI/API: http://127.0.0.1:${options.apiPort} (demo token: demo-user-token${web ? ', web bundle served' : ''})`);
  console.log(`state: ${stateFile}\nlogs: ${logDir}`);
  console.log('Ctrl+C stops every child in reverse order (10s grace, then SIGKILL). Crashes are reported, never restarted.');

  // Keep the supervisor alive; signals and child exits drive shutdown.
  await new Promise(() => {});
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    void shutdown(signal).then(() => process.exit(requestedExitCode));
  });
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  requestedExitCode = 1;
  await shutdown('startup-failed');
  process.exit(1);
}