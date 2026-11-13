#!/usr/bin/env node
/**
 * DeepResearch Bench II (DRB II) Runner & Official GPT-5.5 Evaluator.
 *
 * Features:
 *   - Isolated benchmark stack (`--spawn-stack`): dedicated ports, PG schema, VFS, and logs
 *     so concurrent benchmark / Plane processes are never disturbed.
 *   - Auto-provisioned `drb2-models.json` (adds `kimi-k3.1-pro` & `thinkingLevelMap` for `max`
 *     thinking without mutating `~/.pi/agent/models.json`).
 *   - Transparent per-task `DRB2_BLOCKED_FILE` hot-swap (tool-layer silent filtering in
 *     `anysearch`, `academic_search`, `deep_read`, and `safeBash`; never injected into prompts).
 *   - Writes official DRB II deliverables to `<out>/report/<run-name>/idx-<n>.md`.
 *   - Runs official `run_evaluation.py` + `aggregate_scores.py` against GPT-5.5 and prints a
 *     detailed per-dimension + `score=0` diagnostic summary.
 *
 * Example (1-2 task smoke test for M1+M2):
 *   npx tsx scripts/bench/drb2.ts --ids 1,10 --model litellm/deepseek-v4.1-flash --thinking max --spawn-stack --eval --out .data/bench/drb2-m2-smoke
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, createConnection } from 'node:net';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Database } from '@harness/db';
import { seedEvolvableResearchTeam } from './drb2-roster.js';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

interface Drb2TaskRow {
  readonly id: string;
  readonly idx: number;
  readonly language: 'zh' | 'en' | string;
  readonly theme: string;
  readonly description?: string;
  readonly prompt: string;
  readonly license?: string;
  readonly content: {
    readonly task: string;
    readonly rubric: {
      readonly info_recall: string[];
      readonly analysis: string[];
      readonly presentation: string[];
    };
    readonly blocked?: {
      readonly title?: string;
      readonly authors?: string[];
      readonly urls?: string[];
    } | null;
  };
}

interface CliOptions {
  arm: 'fanout-warm' | 'fanout';
  ids: number[] | null;
  limit: number | null;
  lang: 'zh' | 'en' | 'all';
  model: string;
  leaderModel: string | null;
  editorModel: string | null;
  reviewModel: string | null;
  thinking: string;
  profile: string;
  seedRoster: boolean;
  runName: string;
  api: string;
  token: string;
  db: string;
  schema: string | null;
  outDir: string;
  drb2Dir: string;
  modelsPath: string | null;
  /** Optional per-task delivery cap. Null means no wall-clock cap (the official benchmark has none). */
  timeoutMin: number | null;
  workers: number;
  harnessReplicas: number;
  blankReserve: number;
  maxCoreRoster: number;
  spawnStack: boolean;
  force: boolean;
  evalAfter: boolean;
  evalOnly: boolean;
  evalModel: string;
  evalMaxWorkers: number;
}

const OUTPUT_CONTRACT_ZH = [
  '【研究报告输出与引用契约】',
  '1. 请严格按照题目要求的结构、分节、时间范围与必含表格撰写一篇结构完整、数据精确、分析深入的正式中文研究报告（Markdown 格式，直接输出完整报告正文）。',
  '2. 正文中涉及的关键统计数据、精确数值、百分比、年份口径、定义全称、机制结论与机构观点，必须在对应句末使用 Markdown 内联链接标注真实可核验来源，格式为 `[来源机构或文献标题](https://真实完整URL)`；严禁编造或臆测未经检索确认的 URL。',
  '3. 报告末尾须附「## 参考来源」章节，按编号列出正文中引用的全部真实来源标题与完整可点击链接。',
  '4. 仅输出面向终端读者的正式研究报告正文与参考来源，不要附加任务复述、过程日志、自我评价或额外寒暄。',
].join('\n');

const OUTPUT_CONTRACT_EN = [
  '[Research Report Output & Citation Contract]',
  '1. Strictly follow every section, sub-question, timeframe, and required table/columns specified in the prompt to write a thorough, data-precise, deeply analytical formal research report in English (Markdown format; output the complete report body directly).',
  '2. Every key fact, exact statistic, percentage, year, formal definition, institutional viewpoint, and analytical conclusion in the main text MUST include an inline Markdown link to a real, verifiable source at the end of the corresponding sentence or clause, formatted as `[Source Organization or Document Title](https://full-verifiable-url)`; NEVER fabricate or guess unverified URLs.',
  '3. Append a `## References` section at the end of the report, listing in numbered order all real source titles and full clickable URLs cited in the body.',
  '4. Output ONLY the formal reader-facing research report body and References section—do NOT include task restatements, process logs, self-evaluations, or conversational filler.',
].join('\n');

function getOutputContract(language: string): string {
  return language === 'en' ? OUTPUT_CONTRACT_EN : OUTPUT_CONTRACT_ZH;
}

function getClarifyingReply(language: string): string {
  return language === 'en'
    ? 'Proceed directly with your best judgment to formulate and execute the research plan; no further clarification needed. Write the final report in English.'
    : '按你的判断直接制定并执行研究计划，不必再问。';
}

function parseIdCsv(raw: string): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const part of raw.split(',')) {
    const n = Number(part.trim());
    if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  if (out.length === 0) throw new Error('--ids requires at least one positive integer idx');
  return out;
}

function parseCliArgs(argv: string[]): CliOptions {
  const defaultRunId = `drb2-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
  const opts: CliOptions = {
    arm: 'fanout-warm',
    ids: null,
    limit: null,
    lang: 'all',
    model: 'litellm/deepseek-v4.1-flash',
    leaderModel: 'litellm/kimi-k3.1-pro',
    editorModel: 'litellm/kimi-k3.1-pro',
    reviewModel: null,
    thinking: 'max',
    profile: 'deep_research_v2',
    seedRoster: true,
    runName: 'harness-drb2',
    api: process.env.DRB_API_URL ?? 'http://127.0.0.1:4100',
    token: process.env.DRB_API_TOKEN ?? 'demo-user-token',
    db: process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55491/harness_dev',
    schema: process.env.DB_SCHEMA ?? null,
    outDir: resolve(repoRoot, '.data/bench', defaultRunId),
    drb2Dir: resolve(repoRoot, '.data/bench/DeepResearch-Bench-II'),
    modelsPath: null,
    timeoutMin: null,
    workers: 6,
    harnessReplicas: 2,
    blankReserve: 2,
    maxCoreRoster: 0,
    spawnStack: false,
    force: false,
    evalAfter: false,
    evalOnly: false,
    evalModel: 'gpt-5.5',
    evalMaxWorkers: 6,
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    const eqIdx = raw.indexOf('=');
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const nextVal = (): string => {
      if (eqIdx >= 0) return raw.slice(eqIdx + 1);
      const v = argv[++i];
      if (!v) throw new Error(`${flag} requires a value`);
      return v;
    };

    switch (flag) {
      case '--arm': {
        const v = nextVal();
        if (v !== 'fanout-warm' && v !== 'fanout') throw new Error(`Invalid --arm: ${v}`);
        opts.arm = v;
        break;
      }
      case '--ids':
        opts.ids = parseIdCsv(nextVal());
        break;
      case '--limit':
        opts.limit = Math.max(1, Number.parseInt(nextVal(), 10));
        break;
      case '--lang': {
        const v = nextVal();
        if (v !== 'zh' && v !== 'en' && v !== 'all') throw new Error(`Invalid --lang: ${v}`);
        opts.lang = v;
        break;
      }
      case '--model':
        opts.model = nextVal();
        break;
      case '--leader-model': {
        const v = nextVal();
        opts.leaderModel = v === 'same' || v === 'none' ? null : v;
        break;
      }
      case '--editor-model': {
        const v = nextVal();
        opts.editorModel = v === 'same' || v === 'none' ? null : v;
        break;
      }
      case '--review-model': {
        const v = nextVal();
        opts.reviewModel = v === 'same' || v === 'none' ? null : v;
        break;
      }
      case '--thinking':
        opts.thinking = nextVal();
        break;
      case '--profile':
        opts.profile = nextVal();
        break;
      case '--seed-roster':
        opts.seedRoster = true;
        break;
      case '--no-seed-roster':
        opts.seedRoster = false;
        break;
      case '--run-name':
        opts.runName = nextVal();
        break;
      case '--api':
        opts.api = nextVal().replace(/\/+$/, '');
        break;
      case '--token':
        opts.token = nextVal();
        break;
      case '--db':
        opts.db = nextVal();
        break;
      case '--schema':
        opts.schema = nextVal();
        break;
      case '--out':
        opts.outDir = resolve(process.cwd(), nextVal());
        break;
      case '--drb2-dir':
        opts.drb2Dir = resolve(process.cwd(), nextVal());
        break;
      case '--models-path':
        opts.modelsPath = resolve(process.cwd(), nextVal());
        break;
      case '--timeout-min':
        opts.timeoutMin = Math.max(1, Number(nextVal()));
        break;
      case '--workers':
        opts.workers = Math.max(1, Math.min(16, Number.parseInt(nextVal(), 10)));
        break;
      case '--harness':
        opts.harnessReplicas = Math.max(1, Math.min(8, Number.parseInt(nextVal(), 10)));
        break;
      case '--blank-reserve':
        opts.blankReserve = Math.max(0, Math.min(4, Number.parseInt(nextVal(), 10)));
        break;
      case '--max-core-roster': {
        const parsed = Number.parseInt(nextVal(), 10);
        opts.maxCoreRoster = parsed <= 0 ? 0 : Math.max(3, Math.min(50, parsed));
        break;
      }
      case '--spawn-stack':
        opts.spawnStack = true;
        break;
      case '--force':
        opts.force = true;
        break;
      case '--eval':
        opts.evalAfter = true;
        break;
      case '--eval-only':
        opts.evalOnly = true;
        opts.evalAfter = true;
        break;
      case '--eval-model':
        opts.evalModel = nextVal();
        break;
      case '--eval-workers':
        opts.evalMaxWorkers = Math.max(1, Number.parseInt(nextVal(), 10));
        break;
      case '--help':
      case '-h':
        console.log(
          [
            'Usage: npx tsx scripts/bench/drb2.ts [options]',
            '  --ids 1,10                Exact DRB II task idx list (1..132)',
            '  --lang zh|en|all          Filter by language when --ids is omitted',
            '  --limit N                 Limit number of tasks',
            '  --arm fanout-warm|fanout  Persistent warm team (default) or cold start per task',
            '  --model <provider/id>        Worker research model (default: litellm/deepseek-v4.1-flash)',
            '  --leader-model <p/id|same>   Leader/Dream model (default: litellm/kimi-k3.1-pro)',
            '  --editor-model <p/id|same>   Final-delivery editor model (default: litellm/kimi-k3.1-pro)',
            '  --review-model <p/id|same>   Leader reviewer model (default: follows --leader-model)',
            '  --thinking <level>           Default: max (off|minimal|low|medium|high|xhigh|max)',
            '  --profile <name>             Default: deep_research_v2',
            '  --seed-roster / --no-seed-roster  Seed 4 evolvable specialists + blank reserve (default: on)',
            '  --run-name <slug>         Subdir name under <out>/report/<run-name>/',
            '  --spawn-stack             Spawn isolated API + Harness + Workers + PG schema',
            '  --workers N               Worker count (default: 6)',
            '  --out <dir>               Output directory',
            '  --timeout-min N           Optional per-task delivery cap in minutes (default: no cap)',
            '  --eval                    Run official DRB II GPT-5.5 evaluation after generation',
            '  --eval-only               Skip generation; only run official evaluation on existing reports',
          ].join('\n'),
        );
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${raw}`);
    }
  }
  return opts;
}

function splitModelSpec(spec: string): { provider: string; modelId: string } {
  const slashIdx = spec.indexOf('/');
  if (slashIdx <= 0 || slashIdx === spec.length - 1) {
    throw new Error(`--model must be formatted as <provider>/<modelId>, got: ${spec}`);
  }
  return { provider: spec.slice(0, slashIdx), modelId: spec.slice(slashIdx + 1) };
}

function sanitizeSchemaSlug(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 36);
  return `harness_drb2_${cleaned || 'run'}`;
}

/**
 * Generates an isolated models.json copy with `thinkingLevelMap` enabled for `max` thinking
 * on both `deepseek-v4.1-flash` and `kimi-k3.1-pro`, leaving `~/.pi/agent/models.json` untouched.
 */
async function ensureDrb2ModelsJson(outPath: string): Promise<string> {
  const basePath = join(homedir(), '.pi/agent/models.json');
  const raw = JSON.parse(readFileSync(basePath, 'utf8')) as {
    providers?: Record<string, { models?: Array<Record<string, unknown>> }>;
  };
  const litellmModels = raw.providers?.litellm?.models;
  if (Array.isArray(litellmModels)) {
    const thinkingLevelMap = { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
    const ds = litellmModels.find(m => m.id === 'deepseek-v4.1-flash');
    if (ds) {
      ds.reasoning = true;
      ds.thinkingLevelMap = thinkingLevelMap;
      ds.compat = {
        ...((ds.compat as Record<string, unknown> | undefined) ?? {}),
        thinkingFormat: 'deepseek',
        supportsReasoningEffort: true,
      };
    }
    const kimiSpec = {
      id: 'kimi-k3.1-pro',
      name: 'kimi-k3.1-pro',
      reasoning: true,
      thinkingLevelMap,
      input: ['text'],
      contextWindow: 256000,
      maxTokens: 65536,
      compat: {
        thinkingFormat: 'deepseek',
        supportsReasoningEffort: true,
      },
    };
    const kimiIdx = litellmModels.findIndex(m => m.id === 'kimi-k3.1-pro');
    if (kimiIdx >= 0) litellmModels[kimiIdx] = kimiSpec;
    else litellmModels.push(kimiSpec);
  }
  await mkdir(resolve(outPath, '..'), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  return outPath;
}

async function allocateFreePorts(count: number): Promise<number[]> {
  const servers: ReturnType<typeof createServer>[] = [];
  const ports: number[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const srv = createServer();
      await new Promise<void>((res, rej) => {
        srv.once('error', rej);
        srv.listen(0, '127.0.0.1', () => res());
      });
      const addr = srv.address();
      if (!addr || typeof addr === 'string') throw new Error('Failed allocating port');
      servers.push(srv);
      ports.push(addr.port);
    }
    return ports;
  } finally {
    await Promise.all(servers.map(s => new Promise<void>(r => s.close(() => r()))));
  }
}

async function waitHttpReady(url: string, child: ChildProcess, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${label} exited prematurely (code=${child.exitCode}, signal=${child.signalCode})`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return;
    } catch {
      /* retry */
    }
    await delay(250);
  }
  throw new Error(`Readiness timed out for ${label} at ${url}`);
}

interface ManagedStack {
  apiUrl: string;
  schema: string;
  dataDir: string;
  stop: () => Promise<void>;
}

async function startIsolatedStack(input: {
  dbUrl: string;
  schema: string;
  outDir: string;
  provider: string;
  modelId: string;
  leaderModel: { provider: string; modelId: string } | null;
  editorModel: { provider: string; modelId: string } | null;
  reviewModel: { provider: string; modelId: string } | null;
  thinkingLevel: string;
  profile: string;
  modelsPath: string;
  blockedFilePath: string;
  harnessCount: number;
  workerCount: number;
  blankReserve: number;
  maxCoreRoster: number;
  userToken: string;
}): Promise<ManagedStack> {
  const stackDataDir = resolve(input.outDir, 'stack-data');
  const logDir = resolve(stackDataDir, 'logs');
  await mkdir(logDir, { recursive: true });
  await mkdir(resolve(stackDataDir, 'pi-workspaces'), { recursive: true });

  const totalPorts = 1 + input.harnessCount + input.workerCount;
  const ports = await allocateFreePorts(totalPorts);
  const apiPort = ports[0]!;
  const harnessPorts = ports.slice(1, 1 + input.harnessCount);
  const workerPorts = ports.slice(1 + input.harnessCount);

  const tenant = 'demo';
  const apiInternalToken = 'drb2-internal-api-token';
  const schedulerToken = 'drb2-internal-scheduler-token';
  const workers = workerPorts.map((port, idx) => ({
    id: `worker-${idx + 1}`,
    port,
    token: `drb2-worker-token-${idx + 1}`,
  }));

  const internalTokens = JSON.stringify({
    [apiInternalToken]: { kind: 'api', tenant, id: 'api' },
    [schedulerToken]: { kind: 'scheduler', tenant, id: 'scheduler' },
    ...Object.fromEntries(workers.map(w => [w.token, { kind: 'worker', tenant, id: w.id }])),
  });

  const authTokens = JSON.stringify({
    [input.userToken]: {
      tenant,
      id: 'drb2-bench-user',
      role: 'user',
      projects: ['*'],
      canApprove: true,
      canCreateProjects: true,
    },
  });

  const children: Array<{ name: string; proc: ChildProcess }> = [];
  const spawnRole = (name: string, scriptRel: string, envExtra: Record<string, string>): ChildProcess => {
    const logStream = createWriteStream(resolve(logDir, `${name}.log`), { flags: 'a' });
    const proc = spawn(process.execPath, ['--import', 'tsx', scriptRel], {
      cwd: repoRoot,
      env: {
        ...process.env,
        DEMO_MODE: 'false',
        HOST: '127.0.0.1',
        DATA_DIR: stackDataDir,
        VFS_ROOT: stackDataDir,
        MAX_ACTIVE_ATTEMPTS: String(input.workerCount),
        PI_ENGINE: 'pi',
        PI_MODELS_PATH: input.modelsPath,
        PI_MODEL_PROVIDER: input.provider,
        PI_MODEL_ID: input.modelId,
        ...(input.leaderModel
          ? {
              PI_LEADER_MODEL_PROVIDER: input.leaderModel.provider,
              PI_LEADER_MODEL_ID: input.leaderModel.modelId,
              PI_LEADER_THINKING_LEVEL: input.thinkingLevel,
            }
          : {}),
        ...(input.editorModel
          ? {
              PI_EDITOR_MODEL_PROVIDER: input.editorModel.provider,
              PI_EDITOR_MODEL_ID: input.editorModel.modelId,
              PI_EDITOR_THINKING_LEVEL: input.thinkingLevel,
            }
          : {}),
        ...(input.reviewModel
          ? {
              PI_REVIEW_MODEL_PROVIDER: input.reviewModel.provider,
              PI_REVIEW_MODEL_ID: input.reviewModel.modelId,
              PI_REVIEW_THINKING_LEVEL: input.thinkingLevel,
            }
          : {}),
        PI_DEFAULT_THINKING_LEVEL: input.thinkingLevel,
        DEFAULT_MODEL_PROVIDER: input.provider,
        DEFAULT_MODEL_ID: input.modelId,
        TEAM_BLANK_RESERVE: String(input.blankReserve),
        TEAM_MIN_RESERVE_SEATS: String(input.blankReserve),
        TEAM_MAX_CORE_ROSTER: String(input.maxCoreRoster),
        TEAM_DREAM_ALWAYS_POST_MORTEM: process.env.TEAM_DREAM_ALWAYS_POST_MORTEM ?? '1',
        HARNESS_RESEARCH_PROFILE: input.profile,
        DRB2_BLOCKED_FILE: input.blockedFilePath,
        ...envExtra,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout?.pipe(logStream);
    proc.stderr?.pipe(logStream);
    children.push({ name, proc });
    return proc;
  };

  const migDb = new Database(input.dbUrl, input.schema, 2, resolve(repoRoot, 'packages/db/migrations'));
  try {
    await migDb.migrate();
  } finally {
    await migDb.close();
  }

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    for (const { proc } of [...children].reverse()) {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM');
    }
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && children.some(c => c.proc.exitCode === null && c.proc.signalCode === null)) {
      await delay(100);
    }
    for (const { proc } of children) {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    }
  };

  try {
    const primaryHarnessUrl = `http://127.0.0.1:${harnessPorts[0]!}`;
    const apiProc = spawnRole('api', 'apps/api/src/main.ts', {
      PORT: String(apiPort),
      HARNESS_CONNECTIONS: JSON.stringify({ [tenant]: { url: primaryHarnessUrl, token: apiInternalToken } }),
      AUTH_TOKENS: authTokens,
    });

    for (let idx = 0; idx < harnessPorts.length; idx++) {
      const hPort = harnessPorts[idx]!;
      const hProc = spawnRole(`harness-${idx + 1}`, 'apps/harness/src/main.ts', {
        PORT: String(hPort),
        POD_NAME: `harness-${idx + 1}`,
        DATABASE_URL: input.dbUrl,
        DB_SCHEMA: input.schema,
        ADAPTER_MODE: 'fixture',
        AUTO_MIGRATE: 'false',
        INTERNAL_TOKENS: internalTokens,
      });
      await waitHttpReady(`http://127.0.0.1:${hPort}/ready`, hProc, `harness-${idx + 1}`);
    }

    for (const w of workers) {
      const wProc = spawnRole(w.id, 'apps/worker/src/main.ts', {
        PORT: String(w.port),
        HARNESS_URL: primaryHarnessUrl,
        WORKER_TOKEN: w.token,
        WORKER_ID: w.id,
        PI_WORKSPACE_ROOT: resolve(stackDataDir, 'pi-workspaces', w.id),
      });
      await waitHttpReady(`http://127.0.0.1:${w.port}/ready`, wProc, w.id);
    }

    await waitHttpReady(`http://127.0.0.1:${apiPort}/ready`, apiProc, 'api');
    const apiUrl = `http://127.0.0.1:${apiPort}`;
    const routeSummary = [
      `worker=${input.provider}/${input.modelId}`,
      `leader=${input.leaderModel ? `${input.leaderModel.provider}/${input.leaderModel.modelId}` : 'same'}`,
      `editor=${input.editorModel ? `${input.editorModel.provider}/${input.editorModel.modelId}` : 'same'}`,
      `review=${input.reviewModel ? `${input.reviewModel.provider}/${input.reviewModel.modelId}` : input.leaderModel ? `${input.leaderModel.provider}/${input.leaderModel.modelId}` : 'same'}`,
    ].join(', ');
    console.log(
      `[drb2-stack] Ready: API=${apiUrl} | ${harnessPorts.length} Harness | ${workers.length} Workers | ${routeSummary} (thinking=${input.thinkingLevel}) | profile=${input.profile} | schema=${input.schema}`,
    );
    return { apiUrl, schema: input.schema, dataDir: stackDataDir, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

async function apiJson<T>(
  apiUrl: string,
  token: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  idempotencyKey?: string,
): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${apiUrl}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(45_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${method} ${path}: ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

async function downloadAsset(apiUrl: string, token: string, projectId: string, assetId: string): Promise<Buffer> {
  const ticket = await apiJson<{ download_url: string }>(
    apiUrl,
    token,
    'GET',
    `/v1/projects/${encodeURIComponent(projectId)}/assets/${encodeURIComponent(assetId)}/download`,
  );
  const res = await fetch(`${apiUrl}${ticket.download_url}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Asset download HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function waitSleepConsolidation(pool: pg.Pool, schema: string, projectId: string, teamId: string): Promise<string> {
  const deadline = Date.now() + 8 * 60_000;
  while (Date.now() < deadline) {
    const client = await pool.connect();
    try {
      await client.query(`SET search_path TO "${schema}", public`);
      const dreamRow = (
        await client.query(
          `SELECT kind FROM project_events
           WHERE project_id=$1 AND kind IN ('team_dream_completed', 'team_dream_skipped', 'team_dream_failed')
           ORDER BY seq DESC LIMIT 1`,
          [projectId],
        )
      ).rows[0];
      if (dreamRow) {
        const openBindings = Number(
          (
            await client.query(
              `SELECT count(*)::int AS n FROM bindings b JOIN members m ON m.tenant_id=b.tenant_id AND m.id=b.member_id
               WHERE m.team_id=$1 AND b.state<>'released'`,
              [teamId],
            )
          ).rows[0]?.n ?? 0,
        );
        if (openBindings === 0) return String(dreamRow.kind);
      }
    } finally {
      client.release();
    }
    await delay(1_500);
  }
  return 'sleep_timeout';
}

async function queryToolTelemetry(
  pool: pg.Pool,
  schema: string,
  projectId: string,
): Promise<{
  workitems: number;
  attempts: number;
  anysearchCalls: number;
  academicSearchCalls: number;
  deepReadFetchCalls: number;
  deepReadSearchCalls: number;
  deepReadReadCalls: number;
  deepReadResolveCalls: number;
  reworkCount: number;
  routedModels: Record<string, number>;
}> {
  const client = await pool.connect();
  try {
    await client.query(`SET search_path TO "${schema}", public`);
    const attemptsRes = await client.query(
      `SELECT a.id, b.workitem_id FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       WHERE b.project_id=$1`,
      [projectId],
    );
    const attemptIds = attemptsRes.rows.map(r => String(r.id));
    const bizWorkitems = new Set(
      attemptsRes.rows.map(r => String(r.workitem_id ?? '')).filter(id => id && !id.startsWith('__')),
    );

    let anysearchCalls = 0;
    let academicSearchCalls = 0;
    let deepReadFetchCalls = 0;
    let deepReadSearchCalls = 0;
    let deepReadReadCalls = 0;
    let deepReadResolveCalls = 0;
    const routedModels: Record<string, number> = {};

    if (attemptIds.length > 0) {
      const evts = await client.query(
        `SELECT kind, payload FROM worker_events
         WHERE attempt_id = ANY($1::text[])
           AND kind IN ('tool.started', 'tool_execution_start', 'tool.finished', 'model.routed')`,
        [attemptIds],
      );
      for (const r of evts.rows) {
        const p = (r.payload ?? {}) as Record<string, unknown>;
        if (r.kind === 'model.routed') {
          const key = `${String(p.role ?? 'unknown')}:${String(p.model_id ?? 'unknown')}@${String(p.thinking_level ?? '')}`;
          routedModels[key] = (routedModels[key] ?? 0) + 1;
          continue;
        }
        if (r.kind !== 'tool.started' && r.kind !== 'tool_execution_start') continue;
        const name = String(p.tool ?? p.toolName ?? '');
        if (name === 'anysearch') anysearchCalls += 1;
        else if (name === 'academic_search') academicSearchCalls += 1;
        else if (name === 'deep_read') {
          const action = String((p.args as { action?: unknown } | undefined)?.action ?? '');
          if (action === 'search') deepReadSearchCalls += 1;
          else if (action === 'read') deepReadReadCalls += 1;
          else if (action === 'resolve_urls') deepReadResolveCalls += 1;
          else deepReadFetchCalls += 1;
        }
      }
    }

    const reworkCount = Number(
      (
        await client.query(
          `SELECT count(*)::int AS n FROM project_events WHERE project_id=$1 AND kind='leader_review' AND data->>'decision'='rework'`,
          [projectId],
        )
      ).rows[0]?.n ?? 0,
    );

    return {
      workitems: bizWorkitems.size,
      attempts: attemptIds.length,
      anysearchCalls,
      academicSearchCalls,
      deepReadFetchCalls,
      deepReadSearchCalls,
      deepReadReadCalls,
      deepReadResolveCalls,
      reworkCount,
      routedModels,
    };
  } finally {
    client.release();
  }
}

async function detectLocalProxy(): Promise<string | null> {
  for (const [host, port] of [
    ['127.0.0.1', 7890],
    ['127.0.0.1', 7891],
  ] as const) {
    const ok = await new Promise<boolean>(res => {
      const sock = createConnection({ host, port, timeout: 400 }, () => {
        sock.destroy();
        res(true);
      });
      sock.on('error', () => res(false));
      sock.on('timeout', () => {
        sock.destroy();
        res(false);
      });
    });
    if (ok) return `http://${host}:${port}`;
  }
  return null;
}

async function canReachOpenAiDirectly(apiKey: string): Promise<boolean> {
  try {
    const res = await fetch('https://api.openai.com/v1/models', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(8_000),
    });
    return res.status === 200 || res.status === 401 || res.status === 403;
  } catch {
    return false;
  }
}

async function runOfficialEvaluation(opts: CliOptions, reportRoot: string): Promise<void> {
  const keyFile = join(homedir(), '.openai_drb_key');
  const apiKey = process.env.OPENAI_API_KEY?.trim() || (existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() : '');
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY or ~/.openai_drb_key is required for official GPT-5.5 evaluation');
  }

  const evalDir = resolve(opts.outDir, 'eval');
  await mkdir(evalDir, { recursive: true });
  const outJsonl = join(evalDir, 'result.jsonl');
  const logFile = join(evalDir, 'run_evaluation.log');

  // Remove stale result.jsonl so re-evaluation on the same outDir does not duplicate rows
  await writeFile(outJsonl, '', 'utf8');

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (!env.HTTPS_PROXY && !env.https_proxy && !env.ALL_PROXY && !env.all_proxy) {
    const directOk = await canReachOpenAiDirectly(apiKey);
    if (directOk) {
      console.log('[drb2-eval] OpenAI API reachable directly (skipping local proxy override).');
    } else {
      const proxy = await detectLocalProxy();
      if (proxy) {
        env.HTTPS_PROXY = proxy;
        env.HTTP_PROXY = proxy;
        env.https_proxy = proxy;
        env.http_proxy = proxy;
        console.log(`[drb2-eval] Direct path failed; using local proxy: ${proxy}`);
      }
    }
  }

  const tasksJsonl = join(opts.drb2Dir, 'tasks_and_rubrics.jsonl');
  const runEvalPy = join(opts.drb2Dir, 'run_evaluation.py');
  const aggPy = join(opts.drb2Dir, 'aggregate_scores.py');

  console.log(`[drb2-eval] Running official DRB II evaluator (model=${opts.evalModel}, pdf_dir=${reportRoot})...`);
  const evalProc = spawnSync(
    'python3',
    [
      runEvalPy,
      '--pdf_dir',
      reportRoot,
      '--out_jsonl',
      outJsonl,
      '--tasks_jsonl',
      tasksJsonl,
      '--model',
      opts.evalModel,
      '--token',
      apiKey,
      '--max_workers',
      String(opts.evalMaxWorkers),
      '--log_file',
      logFile,
    ],
    { cwd: opts.drb2Dir, env, stdio: 'inherit' },
  );
  if (evalProc.status !== 0) {
    throw new Error(`Official run_evaluation.py failed with exit code ${evalProc.status}`);
  }

  const aggProc = spawnSync(
    'python3',
    [
      aggPy,
      '--input',
      outJsonl,
      '--output-prefix',
      join(evalDir, 'official'),
      '--tasks-file',
      tasksJsonl,
    ],
    { cwd: opts.drb2Dir, env, stdio: 'inherit' },
  );
  if (aggProc.status !== 0) {
    console.warn(`[drb2-eval] aggregate_scores.py returned status ${aggProc.status}`);
  }

  // Generate human-readable diagnostic markdown report including per-dimension & score=0 breakdown
  const lines = (await readFile(outJsonl, 'utf8')).split(/\r?\n/).filter(l => l.trim());
  const reportLines: string[] = [
    `# DeepResearch Bench II Evaluation Summary (${opts.runName})`,
    '',
    `- Evaluator Model: \`${opts.evalModel}\``,
    `- System Model: \`${opts.model}\` (thinking=\`${opts.thinking}\`, profile=\`${opts.profile}\`)`,
    `- Tasks Evaluated: ${lines.length}`,
    '',
    '| idx | Total | InfoRecall | Analysis | Presentation | BlockedRate | +1 / 0 / -1 |',
    '|---:|---:|---:|---:|---:|---:|---:|',
  ];

  let sumOnes = 0;
  let sumZeros = 0;
  let sumNegs = 0;
  const dimTotals = {
    info_recall: { ones: 0, total: 0 },
    analysis: { ones: 0, total: 0 },
    presentation: { ones: 0, total: 0 },
  };
  const perTaskMissed: string[] = [];

  for (const rawLine of lines) {
    const row = JSON.parse(rawLine) as {
      model: string;
      idx: number;
      result: {
        error?: string;
        scores?: Record<string, Record<string, { score: number; reason?: string; evidence?: string }>>;
      };
    };
    const scores = row.result?.scores;
    if (!scores) {
      reportLines.push(`| ${row.idx} | ERR | ERR | ERR | ERR | ERR | ${row.result?.error ?? 'unknown'} |`);
      continue;
    }

    const calc = (dim: 'info_recall' | 'analysis' | 'presentation') => {
      const entries = Object.entries(scores[dim] ?? {});
      let ones = 0;
      let zeros = 0;
      let negs = 0;
      const missed: Array<{ item: string; score: number; reason: string }> = [];
      for (const [k, v] of entries) {
        if (v.score === 1) ones += 1;
        else if (v.score === -1) {
          negs += 1;
          missed.push({ item: k, score: -1, reason: v.reason ?? '' });
        } else {
          zeros += 1;
          missed.push({ item: k, score: 0, reason: v.reason ?? '' });
        }
      }
      dimTotals[dim].ones += ones;
      dimTotals[dim].total += entries.length;
      return { ones, zeros, negs, total: entries.length, pct: entries.length ? (ones / entries.length) * 100 : 0, missed };
    };

    const ir = calc('info_recall');
    const an = calc('analysis');
    const pr = calc('presentation');
    const tOnes = ir.ones + an.ones + pr.ones;
    const tZeros = ir.zeros + an.zeros + pr.zeros;
    const tNegs = ir.negs + an.negs + pr.negs;
    const tAll = ir.total + an.total + pr.total;
    sumOnes += tOnes;
    sumZeros += tZeros;
    sumNegs += tNegs;

    const totalPct = tAll ? (tOnes / tAll) * 100 : 0;
    const blockedPct = tAll ? (tNegs / tAll) * 100 : 0;

    reportLines.push(
      `| idx-${row.idx} | **${totalPct.toFixed(2)}%** | ${ir.pct.toFixed(2)}% (${ir.ones}/${ir.total}) | ${an.pct.toFixed(2)}% (${an.ones}/${an.total}) | ${pr.pct.toFixed(2)}% (${pr.ones}/${pr.total}) | ${blockedPct.toFixed(2)}% | ${tOnes} / ${tZeros} / ${tNegs} |`,
    );

    perTaskMissed.push(`## idx-${row.idx} Missed / Blocked Rubrics (${tZeros} missed, ${tNegs} blocked)`);
    for (const [label, bucket] of [
      ['info_recall', ir.missed],
      ['analysis', an.missed],
      ['presentation', pr.missed],
    ] as const) {
      if (bucket.length === 0) continue;
      perTaskMissed.push(`### ${label} (${bucket.length})`);
      for (const m of bucket.slice(0, 25)) {
        perTaskMissed.push(`- [score=${m.score}] ${m.item}\n  - reason: ${m.reason}`);
      }
      if (bucket.length > 25) perTaskMissed.push(`- ... (+${bucket.length - 25} more)`);
    }
    perTaskMissed.push('');
  }

  const grandTotal = sumOnes + sumZeros + sumNegs;
  if (grandTotal > 0) {
    const pct = (a: number, b: number) => (b > 0 ? `${((a / b) * 100).toFixed(2)}%` : 'N/A');
    reportLines.push(
      `| **Micro Avg** | **${pct(sumOnes, grandTotal)}** | ${pct(dimTotals.info_recall.ones, dimTotals.info_recall.total)} | ${pct(dimTotals.analysis.ones, dimTotals.analysis.total)} | ${pct(dimTotals.presentation.ones, dimTotals.presentation.total)} | ${pct(sumNegs, grandTotal)} | ${sumOnes} / ${sumZeros} / ${sumNegs} |`,
    );
  }

  const summaryMd = `${reportLines.join('\n')}\n\n${perTaskMissed.join('\n')}\n`;
  const summaryPath = join(opts.outDir, 'EVAL_SUMMARY.md');
  await writeFile(summaryPath, summaryMd, 'utf8');
  console.log(`\n${reportLines.join('\n')}\n\n[drb2-eval] Full breakdown written to ${summaryPath}`);
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const tasksPath = join(opts.drb2Dir, 'tasks_and_rubrics.jsonl');
  if (!existsSync(tasksPath)) {
    throw new Error(`DRB II tasks file not found at ${tasksPath}`);
  }

  const allRows: Drb2TaskRow[] = (await readFile(tasksPath, 'utf8'))
    .split(/\r?\n/)
    .filter(l => l.trim())
    .map(l => JSON.parse(l) as Drb2TaskRow);

  let selected: Drb2TaskRow[];
  if (opts.ids) {
    const byIdx = new Map(allRows.map(r => [r.idx, r]));
    selected = opts.ids.map(id => {
      const found = byIdx.get(id);
      if (!found) throw new Error(`DRB II task idx=${id} not found`);
      return found;
    });
  } else {
    selected = allRows.filter(r => r.idx !== 112 && r.idx !== 114 && (opts.lang === 'all' || r.language === opts.lang));
    if (opts.limit) selected = selected.slice(0, opts.limit);
  }

  await mkdir(opts.outDir, { recursive: true });
  const reportRoot = resolve(opts.outDir, 'report');
  const modelReportDir = resolve(reportRoot, opts.runName);
  await mkdir(modelReportDir, { recursive: true });

  if (opts.evalOnly) {
    await runOfficialEvaluation(opts, reportRoot);
    return;
  }

  const { provider, modelId } = splitModelSpec(opts.model);
  const leaderModel = opts.leaderModel ? splitModelSpec(opts.leaderModel) : null;
  const editorModel = opts.editorModel ? splitModelSpec(opts.editorModel) : null;
  const reviewModel = opts.reviewModel ? splitModelSpec(opts.reviewModel) : null;
  const modelsPath = opts.modelsPath ?? (await ensureDrb2ModelsJson(resolve(opts.outDir, 'drb2-models.json')));
  const blockedFilePath = resolve(opts.outDir, 'active-blocked.json');
  await writeFile(blockedFilePath, JSON.stringify({ blocked: null }), 'utf8');

  const runSlug = basename(opts.outDir);
  const schema = opts.schema ?? sanitizeSchemaSlug(runSlug);
  let stack: ManagedStack | null = null;
  let apiUrl = opts.api;

  if (opts.spawnStack) {
    stack = await startIsolatedStack({
      dbUrl: opts.db,
      schema,
      outDir: opts.outDir,
      provider,
      modelId,
      leaderModel,
      editorModel,
      reviewModel,
      thinkingLevel: opts.thinking,
      profile: opts.profile,
      modelsPath,
      blockedFilePath,
      harnessCount: opts.harnessReplicas,
      workerCount: opts.workers,
      blankReserve: opts.blankReserve,
      maxCoreRoster: opts.maxCoreRoster,
      userToken: opts.token,
    });
    apiUrl = stack.apiUrl;
  }

  const dbPool = new pg.Pool({ connectionString: opts.db, max: 4 });
  const rosterDb = opts.seedRoster ? new Database(opts.db, schema, 2, resolve(repoRoot, 'packages/db/migrations')) : null;
  let warmTeamId: string | null = null;
  const telemetryRecords: Array<Record<string, unknown>> = [];

  try {
    for (const [orderIdx, task] of selected.entries()) {
      const reportFile = join(modelReportDir, `idx-${task.idx}.md`);
      if (!opts.force && existsSync(reportFile)) {
        console.log(`[drb2] Skipping idx-${task.idx} (already exists: ${reportFile})`);
        continue;
      }

      // Hot-swap active blocked sources file BEFORE intake (silent tool-layer filtering; never placed in prompts)
      await writeFile(
        blockedFilePath,
        JSON.stringify({ idx: task.idx, blocked: task.content.blocked ?? null }, null, 2),
        'utf8',
      );
      const blockedUrlsCount = task.content.blocked?.urls?.length ?? 0;
      console.log(
        `\n[drb2] (${orderIdx + 1}/${selected.length}) Starting idx-${task.idx} [${task.language} | ${task.theme}] | rubrics=${
          task.content.rubric.info_recall.length + task.content.rubric.analysis.length + task.content.rubric.presentation.length
        } | blocked_urls=${blockedUrlsCount}`,
      );

      let teamId = opts.arm === 'fanout-warm' ? warmTeamId : null;
      if (!teamId) {
        const created = await apiJson<{ id?: string; teamId?: string }>(apiUrl, opts.token, 'POST', '/v1/teams', {
          name: opts.arm === 'fanout-warm' ? `drb2-warm-${runSlug.slice(-10)}` : `drb2-cold-${task.idx}`,
        });
        teamId = created.id ?? created.teamId ?? null;
        if (!teamId) throw new Error('Failed to create team');
        if (opts.arm === 'fanout-warm') warmTeamId = teamId;
        if (rosterDb) {
          const seeded = await seedEvolvableResearchTeam(rosterDb, 'demo', teamId, {
            blankReserve: opts.blankReserve,
          });
          console.log(
            `[drb2] Seeded evolvable research roster for team=${teamId}: specialists=${seeded.seededMemberIds.length} (unlocked/unpinned) + blank_reserve=${seeded.blankReserveMemberIds.length}${seeded.skippedAlreadySeeded ? ' (already seeded)' : ''}`,
          );
        }
      }

      const startedAt = Date.now();
      const planeProjectId = `drb2-${task.idx}-${runSlug.slice(-10)}-${Date.now().toString(36).slice(-4)}`;
      const fullPrompt = `${task.content.task || task.prompt}\n\n${getOutputContract(task.language)}`;
      const intake = await apiJson<{ project_id: string; team_id: string }>(
        apiUrl,
        opts.token,
        'POST',
        '/v1/pm/plane-projects/intake',
        {
          plane_project_id: planeProjectId,
          name: `DRB2-${task.language.toUpperCase()} idx-${task.idx} (${task.theme})`,
          description: fullPrompt,
          preferred_team_id: teamId,
          auto_start_planning: true,
        },
        `drb2-intake-${planeProjectId}`,
      );
      const projectId = intake.project_id;
      if (intake.team_id) {
        teamId = intake.team_id;
        if (opts.arm === 'fanout-warm') warmTeamId = teamId;
      }

      const deadline = opts.timeoutMin === null ? null : startedAt + opts.timeoutMin * 60_000;
      let confirmedRev = 0;
      let clarificationsSent = 0;
      let lastClarifyAt = 0;
      let pollSeq = 0;
      let deliveryAssetId: string | null = null;
      let peakActive = 0;

      while (deadline === null || Date.now() < deadline) {
        pollSeq += 1;
        const summary = await apiJson<{
          phase: string;
          progress: { done: number; accepted: number; total: number; plan_revision: number };
          counts: { active_attempts: number };
          plan_confirmation?: {
            awaiting_confirmation: boolean;
            plan_revision: number;
            awaiting_clarification?: boolean;
          };
        }>(apiUrl, opts.token, 'GET', `/v1/projects/${encodeURIComponent(projectId)}/run-summary`);

        const active = summary.counts?.active_attempts ?? 0;
        if (active > peakActive) peakActive = active;

        const isClarifying =
          (summary.phase === 'clarifying' || summary.plan_confirmation?.awaiting_clarification === true) &&
          active === 0;
        if (isClarifying && clarificationsSent < 3 && Date.now() - lastClarifyAt > 12_000) {
          clarificationsSent += 1;
          lastClarifyAt = Date.now();
          console.log(`  [idx-${task.idx}] Leader requested clarification -> auto-replying (#${clarificationsSent})`);
          await apiJson(
            apiUrl,
            opts.token,
            'POST',
            `/v1/projects/${encodeURIComponent(projectId)}/leader/messages`,
            { text: getClarifyingReply(task.language) },
            `drb2-clarify-${projectId}-${clarificationsSent}`,
          );
        }

        if (summary.plan_confirmation?.awaiting_confirmation && summary.plan_confirmation.plan_revision > confirmedRev) {
          const rev = summary.plan_confirmation.plan_revision;
          await delay(2_000);
          await apiJson(
            apiUrl,
            opts.token,
            'POST',
            `/v1/projects/${encodeURIComponent(projectId)}/plan/confirm`,
            {},
            `drb2-confirm-${projectId}-rev-${rev}`,
          );
          confirmedRev = rev;
          console.log(`  [idx-${task.idx}] Confirmed plan rev=${rev} (${summary.progress.total} workitems)`);
        }

        const assets = await apiJson<{ items: Array<{ asset_id: string; name: string; verified: boolean }> }>(
          apiUrl,
          opts.token,
          'GET',
          `/v1/projects/${encodeURIComponent(projectId)}/assets?limit=100`,
        );
        const found = assets.items.find(a => a.name === 'DELIVERY_REPORT.md' && a.verified);
        if (found) {
          deliveryAssetId = found.asset_id;
          break;
        }

        if (pollSeq % 5 === 0) {
          const sec = Math.round((Date.now() - startedAt) / 1000);
          console.log(
            `  [idx-${task.idx}] ${sec}s | phase=${summary.phase} | done=${summary.progress.done}/${summary.progress.total} | active=${active} (peak=${peakActive})`,
          );
        }
        await delay(3_000);
      }

      if (!deliveryAssetId) {
        throw new Error(`Timed out after ${opts.timeoutMin} min waiting for DELIVERY_REPORT.md on idx-${task.idx}`);
      }

      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      const articleBytes = await downloadAsset(apiUrl, opts.token, projectId, deliveryAssetId);
      const article = articleBytes.toString('utf8').trim();
      await writeFile(reportFile, `${article}\n`, 'utf8');

      // Wait for sleep consolidation so warm team cleanly settles reflections & team dream before next task
      const dreamOutcome = await waitSleepConsolidation(dbPool, schema, projectId, teamId);
      await apiJson(
        apiUrl,
        opts.token,
        'POST',
        `/v1/projects/${encodeURIComponent(projectId)}/commands`,
        { kind: 'AcceptProject', payload: { evidence: [`delivery-${deliveryAssetId}`] } },
        `drb2-accept-${projectId}`,
      ).catch(() => {});

      const toolStats = await queryToolTelemetry(dbPool, schema, projectId);
      const record = {
        idx: task.idx,
        language: task.language,
        theme: task.theme,
        project_id: projectId,
        report_file: reportFile,
        chars: article.length,
        elapsed_sec: elapsedSec,
        peak_active: peakActive,
        dream_outcome: dreamOutcome,
        ...toolStats,
      };
      telemetryRecords.push(record);
      await writeFile(join(opts.outDir, 'telemetry.json'), `${JSON.stringify(telemetryRecords, null, 2)}\n`, 'utf8');

      console.log(
        `[drb2] Completed idx-${task.idx} in ${elapsedSec}s | chars=${article.length} | workitems=${toolStats.workitems} | rework=${toolStats.reworkCount} | anysearch=${toolStats.anysearchCalls} | academic=${toolStats.academicSearchCalls} | deep_read(f/s/r/u)=${toolStats.deepReadFetchCalls}/${toolStats.deepReadSearchCalls}/${toolStats.deepReadReadCalls}/${toolStats.deepReadResolveCalls} | models=${JSON.stringify(toolStats.routedModels)} | dream=${dreamOutcome}`,
      );
    }

    // Clear active blocked file after run
    await writeFile(blockedFilePath, JSON.stringify({ blocked: null }), 'utf8');
  } finally {
    if (rosterDb) await rosterDb.close().catch(() => {});
    await dbPool.end();
    if (stack) {
      console.log('[drb2-stack] Stopping isolated benchmark stack...');
      await stack.stop();
    }
  }

  if (opts.evalAfter) {
    await runOfficialEvaluation(opts, reportRoot);
  }
}

main().catch(err => {
  console.error('[drb2] Fatal error:', err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
