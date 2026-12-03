#!/usr/bin/env node
/**
 * Full-Stack Plane + Agent Team Harness Single-Host Launcher (`docs/operations/plane-fullstack.md`).
 *
 * Orchestrates:
 *   1. Harness Control Loop (`apps/harness`, `PM_ADAPTER=plane`, shared `VFS_ROOT`)
 *   2. Harness Public API + BFF (`apps/api`, exchanging Plane `session-id` cookie -> short-lived HMAC token)
 *   3. M Worker processes (`apps/worker`, `PI_ENGINE=pi|fixture`, shared `VFS_ROOT` CoW sandbox)
 *   4. Optional Plane Fork Web UI (`$PLANE_FORK_DIR/apps/web`, proxying `/api` & `/auth` -> Plane API `:8000` and `/bff` -> Harness API `:4100`)
 */
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const planeForkWeb = resolve(process.env.PLANE_FORK_DIR ?? resolve(root, '../plane-fork'), 'apps/web');
const dataDir = resolve(process.env.DATA_DIR ?? resolve(root, '.data/plane-fullstack'));
const logDir = resolve(dataDir, 'logs');

const workspaceSlug = process.env.PLANE_WORKSPACE_SLUG ?? 'probe-lab';
const tenant = process.env.HARNESS_TENANT ?? workspaceSlug;
const planeApiUrl = process.env.PLANE_BASE_URL ?? 'http://127.0.0.1:8000';
const patPath = process.env.PLANE_API_KEY_FILE ?? resolve(homedir(), 'plane-selfhost/.pat');
const planeApiKey = process.env.PLANE_API_KEY ?? (existsSync(patPath) ? readFileSync(patPath, 'utf8').trim() : '');

if (!planeApiKey) {
  console.error('Missing PLANE_API_KEY (or ~/plane-selfhost/.pat). Set PLANE_API_KEY before starting fullstack.');
  process.exit(2);
}

const dbUrl = process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55491/harness_dev';
const dbSchema = process.env.DB_SCHEMA ?? 'harness_plane';
const apiPort = Number(process.env.API_PORT ?? 4110);
const harnessPort = Number(process.env.HARNESS_PORT ?? 4210);
const workerBasePort = Number(process.env.WORKER_PORT ?? 4310);
const webPort = Number(process.env.PLANE_WEB_PORT ?? 3100);
const workerCount = Number(process.env.WORKERS ?? 2);

const piEngine = process.env.PI_ENGINE ?? (process.env.PI_MODEL_PROVIDER ? 'pi' : 'fixture');
const piProvider = process.env.PI_MODEL_PROVIDER ?? '';
const piModelId = process.env.PI_MODEL_ID ?? '';
// Superagent runs on a real model whenever one is configured; otherwise it falls back to the deterministic
// rules engine so a model-less `npm run stack:plane` keeps working exactly as before.
const superagentEngine = process.env.SUPERAGENT_ENGINE ?? (piProvider && piModelId ? 'pi' : 'rules');
const superagentModelProvider = process.env.SUPERAGENT_MODEL_PROVIDER ?? '';
const superagentModelId = process.env.SUPERAGENT_MODEL_ID ?? '';

const apiToken = process.env.INTERNAL_API_TOKEN ?? 'fullstack-internal-api-token';
const schedulerToken = process.env.SCHEDULER_TOKEN ?? 'fullstack-scheduler-token';
const bffSigningKey = process.env.BFF_SIGNING_KEY ?? 'plane-harness-local-bff-signing-key-2026';

const workers = Array.from({ length: workerCount }, (_, idx) => ({
  id: `worker-${idx + 1}`,
  port: workerBasePort + idx,
  token: `fullstack-worker-token-${idx + 1}`,
}));

const internalTokens = JSON.stringify({
  [apiToken]: { kind: 'api', tenant, id: 'api' },
  [schedulerToken]: { kind: 'scheduler', tenant, id: 'scheduler' },
  ...Object.fromEntries(workers.map(w => [w.token, { kind: 'worker', tenant, id: w.id }])),
});

const harnessConnections = JSON.stringify({
  [tenant]: { url: `http://127.0.0.1:${harnessPort}`, token: apiToken },
});

await mkdir(logDir, { recursive: true });

const children = new Map();
const restartHistory = new Map();
let shuttingDown = false;

function openBoundedLogStream(name) {
  const logPath = resolve(logDir, `${name}.log`);
  let flags = 'a';
  try {
    if (existsSync(logPath) && statSync(logPath).size > 50 * 1024 * 1024) {
      flags = 'w';
    }
  } catch {
    /* ignore */
  }
  return createWriteStream(logPath, { flags });
}

function startChild(name, cmd, args, cwd, extraEnv) {
  const spawnOnce = () => {
    const logStream = openBoundedLogStream(name);
    const child = spawn(cmd, args, {
      cwd,
      detached: true,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.pipe(logStream);
    child.stderr.pipe(logStream);
    children.set(name, child);
    child.on('exit', code => {
      logStream.end();
      if (shuttingDown) return;
      const now = Date.now();
      const recent = (restartHistory.get(name) ?? []).filter(ts => now - ts < 60_000);
      recent.push(now);
      restartHistory.set(name, recent);
      if (recent.length > 5) {
        console.error(`[plane-fullstack] ${name} crashed ${recent.length} times in 60s (last code ${code}). Shutting down.`);
        void shutdown(1);
        return;
      }
      console.error(`[plane-fullstack] ${name} exited with code ${code}; auto-restarting in 1.5s...`);
      setTimeout(() => {
        if (!shuttingDown) spawnOnce();
      }, 1500);
    });
    return child;
  };
  return spawnOnce();
}

async function waitHttp(url, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* retry */
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children.values()) {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGTERM');
      else child.kill('SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }
  }
  await delay(800);
  process.exit(exitCode);
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));

console.log(`[plane-fullstack] Applying DB migrations on schema "${dbSchema}"...`);
await new Promise((res, rej) => {
  const mig = spawn('npx', ['tsx', 'packages/db/src/cli.ts'], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: dbUrl, DB_SCHEMA: dbSchema },
    stdio: 'inherit',
  });
  mig.on('exit', code => (code === 0 ? res(undefined) : rej(new Error(`db:migrate exited ${code}`))));
});

startChild('harness', 'npx', ['tsx', 'apps/harness/src/main.ts'], root, {
  PORT: String(harnessPort),
  DATABASE_URL: dbUrl,
  DB_SCHEMA: dbSchema,
  DATA_DIR: dataDir,
  VFS_ROOT: dataDir,
  ADAPTER_MODE: 'fixture',
  PM_ADAPTER: 'plane',
  PLANE_BASE_URL: planeApiUrl,
  PLANE_WORKSPACE_SLUG: workspaceSlug,
  PLANE_API_KEY: planeApiKey,
  PLANE_POLL_INTERVAL_MS: process.env.PLANE_POLL_INTERVAL_MS ?? '3000',
  INTERNAL_TOKENS: internalTokens,
  MAX_ACTIVE_ATTEMPTS: process.env.MAX_ACTIVE_ATTEMPTS ?? '4',
  SUPERAGENT_ENGINE: superagentEngine,
  ...(superagentModelProvider ? { SUPERAGENT_MODEL_PROVIDER: superagentModelProvider } : {}),
  ...(superagentModelId ? { SUPERAGENT_MODEL_ID: superagentModelId } : {}),
  ...(piProvider && piModelId ? { PI_MODEL_PROVIDER: piProvider, PI_MODEL_ID: piModelId } : {}),
});
await waitHttp(`http://127.0.0.1:${harnessPort}/ready`);

startChild('api', 'npx', ['tsx', 'apps/api/src/main.ts'], root, {
  PORT: String(apiPort),
  DEMO_MODE: 'true',
  HARNESS_URL: `http://127.0.0.1:${harnessPort}`,
  HARNESS_CONNECTIONS: harnessConnections,
  INTERNAL_API_TOKEN: apiToken,
  BFF_SIGNING_KEY: bffSigningKey,
  BFF_PLANE_URL: planeApiUrl,
  BFF_TENANT_MAP: `${workspaceSlug}:${tenant}`,
  BFF_ALLOWED_ORIGINS: `http://127.0.0.1:${webPort},http://localhost:${webPort}`,
  WORKER_HEALTH_URL: `http://127.0.0.1:${workers[0].port}/health`,
});
await waitHttp(`http://127.0.0.1:${apiPort}/health`);

    for (const w of workers) {
      startChild(w.id, 'npx', ['tsx', 'apps/worker/src/main.ts'], root, {
        PORT: String(w.port),
        HARNESS_URL: `http://127.0.0.1:${harnessPort}`,
        WORKER_ID: w.id,
        WORKER_TOKEN: w.token,
        DATA_DIR: dataDir,
        VFS_ROOT: dataDir,
        PI_ENGINE: piEngine,
        PI_RUN_TIMEOUT_MS: process.env.PI_RUN_TIMEOUT_MS ?? '600000',
        LEASE_TTL_MS: process.env.LEASE_TTL_MS ?? '300000',
        ...(piProvider && piModelId ? { PI_MODEL_PROVIDER: piProvider, PI_MODEL_ID: piModelId } : {}),
      });
      await waitHttp(`http://127.0.0.1:${w.port}/ready`);
    }

if (process.env.NO_PLANE_WEB !== 'true' && existsSync(planeForkWeb)) {
  startChild('plane-web', 'pnpm', ['dev', '--port', String(webPort)], planeForkWeb, {
    HARNESS_URL: `http://127.0.0.1:${apiPort}`,
    PLANE_API_URL: planeApiUrl,
  });
  await waitHttp(`http://127.0.0.1:${webPort}`);
}

await writeFile(
  resolve(dataDir, 'fullstack.json'),
  JSON.stringify(
    {
      started_at: new Date().toISOString(),
      workspace_slug: workspaceSlug,
      tenant,
      plane_api_url: planeApiUrl,
      plane_web_url: `http://127.0.0.1:${webPort}/${workspaceSlug}/projects/`,
      harness_api_url: `http://127.0.0.1:${apiPort}`,
      harness_url: `http://127.0.0.1:${harnessPort}`,
      pi_engine: piEngine,
      superagent_engine: superagentEngine,
      model: piProvider && piModelId ? `${piProvider}/${piModelId}` : 'fixture',
      workers: workers.map(w => ({ id: w.id, port: w.port })),
    },
    null,
    2,
  ),
);

console.log(
  JSON.stringify(
    {
      status: 'running',
      plane_web: `http://127.0.0.1:${webPort}/${workspaceSlug}/projects/`,
      bff_api: `http://127.0.0.1:${apiPort}`,
      harness: `http://127.0.0.1:${harnessPort}`,
      workers: workers.length,
      pi_engine: piEngine,
      superagent_engine: superagentEngine,
      model: piProvider && piModelId ? `${piProvider}/${piModelId}` : 'fixture',
      logs: logDir,
    },
    null,
    2,
  ),
);
