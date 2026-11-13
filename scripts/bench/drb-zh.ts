#!/usr/bin/env node
/**
 * DeepResearch Bench (DRB) Chinese Subset Runner & Three-Layer De-shelling Auditor
 * (`docs/acceptance/deepresearch-bench-zh-test-plan.md`).
 *
 * Supports paired & longitudinal evaluation of:
 *   - `fanout-warm` (default primary arm): Persistent evolving team across tasks with full Harness
 *     mechanisms (Living Contracts + `verify_command` shift-left checks, Leader DAG fan-out,
 *     Hermes `worker_reflection`, blank-slate reserve cultivation, and NREM/REM `__team_dream__`
 *     sleep consolidation barrier between consecutive tasks)
 *   - `fanout`: Cold-start isolated team per task -> Leader DAG fan-out -> N concurrent Workers -> Archive
 *   - `pi-single`: Stateless single `pi` CLI session with identical model, `anysearch`, and output contract
 *   - `warm-probe`: `fanout-warm` across all tasks + `pi-single` baseline + cold-start `fanout` ONLY on
 *     selected `--probe-ids` (3-way decomposition without paying 2x full 50-task cost)
 *   - `both`: `fanout-warm` + `pi-single` paired across all tasks
 *   - `cold-both`: Legacy `fanout` + `pi-single` paired across all tasks
 *
 * Curriculum presets (`--preset`):
 *   - `finance-then-hetero`: 1,2,3,4,5 (Finance vertical compounding) -> 8,9,16,25,31 (Cross-domain shift)
 *   - `finance-then-hetero-50`: 1..7 (Finance) -> 8..15 (Science) -> interleaved cross-domain remainder (all 50 zh)
 *   - `interleaved-15`: 3 stratified 5-topic waves (15 tasks)
 *   - `interleaved-50`: All 50 zh tasks interleaved round-robin across topics
 *
 * Examples:
 *   # Run 10-task longitudinal warm curriculum + pi-single + 2 cold anchor probes (#5 finance end, #9 chem shift)
 *   npx tsx scripts/bench/drb-zh.ts --arm warm-probe --preset finance-then-hetero --probe-ids 5,9 --spawn-stack --out .data/bench/p1-warm-evolution
 *
 *   # Regenerate REPORT.md (with 3-way decomposition & paired Bootstrap 95% CI) after RACE/FACT finishes
 *   npx tsx scripts/bench/drb-zh.ts --out .data/bench/p1-warm-evolution --report-only
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { appendFile, copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Database } from '@harness/db';
import { executeAnySearchSingle, resolveAnySearchConfig } from '../../packages/role-extensions/src/anysearch.js';
import {
  aggregateArmLeakage,
  buildMarkdownReport,
  scanDocumentStrict,
  type ArmLeakageReport,
  type EvolutionTaskTelemetry,
  type TaskAuditSummary,
  type TaskRunMetaSummary,
} from './leakage-audit.js';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

/**
 * Word-for-word identical output contract shared by BOTH Harness arms and `pi-single`.
 * Intentionally does NOT mention internal ledger codes (`[F-01]`, etc.) so de-shelling
 * relies strictly on architecture & readability gate rather than prompt coaching.
 */
export const UNIFIED_OUTPUT_CONTRACT = [
  '【研究报告输出与引用契约】',
  '1. 请以中文撰写一篇结构完整、分析深入、论据翔实的正式研究报告（Markdown 格式，直接输出完整报告正文）。',
  '2. 正文中涉及的关键事实、统计数据、机构观点与核心结论，必须在对应句末使用 Markdown 内联链接标注真实可核验来源，格式为 `[来源机构或文献标题](https://真实完整URL)`；严禁编造或臆测未经检索确认的 URL。',
  '3. 报告末尾须附「## 参考来源」章节，按编号列出正文中引用的全部真实来源标题与完整可点击链接（建议不少于 15 条独立权威来源）。',
  '4. 仅输出面向终端读者的正式研究报告正文与参考来源，不要附加任务复述、过程日志、自我评价或额外寒暄。',
].join('\n');

export const UNIFIED_OUTPUT_CONTRACT_EN = [
  '[Research Report Output & Citation Contract]',
  '1. Write a well-structured, deeply analytical, and thoroughly evidenced formal research report in English (Markdown format; output the complete report body directly).',
  '2. Every key fact, statistic, institutional viewpoint, and core conclusion in the main text MUST include an inline Markdown link to a real, verifiable source at the end of the corresponding sentence or clause, formatted as `[Source Organization or Document Title](https://full-verifiable-url)`; NEVER fabricate or guess unverified URLs.',
  '3. Append a `## References` section at the end of the report, listing in numbered order all real source titles and full clickable URLs cited in the body (at least 15 independent authoritative sources recommended).',
  '4. Output ONLY the formal reader-facing research report body and References section—do NOT include task restatements, process logs, self-evaluations, or conversational filler.',
].join('\n');

export function getUnifiedOutputContract(language: string): string {
  return language === 'en' ? UNIFIED_OUTPUT_CONTRACT_EN : UNIFIED_OUTPUT_CONTRACT;
}

const CLARIFYING_FALLBACK_REPLY = '按你的判断直接制定计划，不必再问。';
const CLARIFYING_FALLBACK_REPLY_EN =
  'Proceed directly with your best judgment to formulate the plan; no further clarification needed. Write the final report in English.';

function getClarifyingFallbackReply(language: string): string {
  return language === 'en' ? CLARIFYING_FALLBACK_REPLY_EN : CLARIFYING_FALLBACK_REPLY;
}
const SIMULATED_CONFIRM_DELAY_MS = 3_000;
const SLEEP_CONSOLIDATION_TIMEOUT_MS = 12 * 60_000;

type ArmSelection = 'warm-probe' | 'both' | 'fanout-warm' | 'fanout' | 'pi-single' | 'cold-both';
type ConcreteArm = 'fanout-warm' | 'fanout' | 'pi-single';
type LanguageSelection = 'zh' | 'en' | 'all';
type CurriculumPreset = 'finance-then-hetero' | 'finance-then-hetero-50' | 'interleaved-15' | 'interleaved-50';

interface DrbQueryItem {
  id: number;
  topic?: string;
  language: string;
  prompt: string;
}

interface WarmTeamStateFile {
  team_id: string;
  created_at: string;
  completed_task_ids: number[];
}

interface CliOptions {
  arm: ArmSelection;
  lang: LanguageSelection;
  ids: number[] | null;
  probeIds: number[] | null;
  preset: CurriculumPreset | null;
  limit: number | null;
  api: string;
  token: string;
  db: string;
  schema: string | null;
  model: string;
  outDir: string;
  drbDir: string;
  timeoutMin: number;
  repeat: number;
  workers: number;
  harnessReplicas: number;
  blankReserve: number;
  maxCoreRoster: number;
  spawnStack: boolean;
  force: boolean;
  reportOnly: boolean;
  skipPreflight: boolean;
}

function parseIdCsv(raw: string, flagName: string): number[] {
  const seen = new Set<number>();
  const ordered: number[] = [];
  for (const part of raw.split(',')) {
    const n = Number(part.trim());
    if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      ordered.push(n);
    }
  }
  if (ordered.length === 0) {
    throw new Error(`${flagName} requires at least one positive integer task id`);
  }
  return ordered;
}

function parseCliArgs(argv: string[]): CliOptions {
  const defaultRunId = `drb-zh-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`;
  const defaultDrbCandidates = [
    resolve(repoRoot, '.data/bench/deep_research_bench'),
    resolve(homedir(), 'Projects/deep_research_bench'),
  ];
  const detectedDrb = defaultDrbCandidates.find(p => existsSync(join(p, 'data/prompt_data/query.jsonl'))) ?? defaultDrbCandidates[0]!;

  const opts: CliOptions = {
    arm: 'warm-probe',
    lang: 'zh',
    ids: null,
    probeIds: null,
    preset: null,
    limit: null,
    api: process.env.DRB_API_URL ?? 'http://127.0.0.1:4100',
    token: process.env.DRB_API_TOKEN ?? 'demo-user-token',
    db: process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55491/harness_dev',
    schema: process.env.DB_SCHEMA ?? null,
    model:
      process.env.PI_MODEL_PROVIDER && process.env.PI_MODEL_ID
        ? `${process.env.PI_MODEL_PROVIDER}/${process.env.PI_MODEL_ID}`
        : 'litellm/deepseek-v4.1-flash',
    outDir: resolve(repoRoot, '.data/bench', defaultRunId),
    drbDir: detectedDrb,
    timeoutMin: 90,
    repeat: 1,
    workers: 6,
    harnessReplicas: 2,
    blankReserve: 0,
    maxCoreRoster: 0,
    spawnStack: false,
    force: false,
    reportOnly: false,
    skipPreflight: false,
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
        const v = nextVal() as ArmSelection;
        if (!['warm-probe', 'both', 'fanout-warm', 'fanout', 'pi-single', 'cold-both'].includes(v)) {
          throw new Error(`--arm must be warm-probe | both | fanout-warm | fanout | pi-single | cold-both, got: ${v}`);
        }
        opts.arm = v;
        break;
      }
      case '--lang': {
        const v = nextVal() as LanguageSelection;
        if (!['zh', 'en', 'all'].includes(v)) {
          throw new Error(`--lang must be zh | en | all, got: ${v}`);
        }
        opts.lang = v;
        break;
      }
      case '--ids':
        opts.ids = parseIdCsv(nextVal(), '--ids');
        break;
      case '--probe-ids':
        opts.probeIds = parseIdCsv(nextVal(), '--probe-ids');
        break;
      case '--preset': {
        const v = nextVal() as CurriculumPreset;
        if (!['finance-then-hetero', 'finance-then-hetero-50', 'interleaved-15', 'interleaved-50'].includes(v)) {
          throw new Error(
            `--preset must be finance-then-hetero | finance-then-hetero-50 | interleaved-15 | interleaved-50, got: ${v}`,
          );
        }
        opts.preset = v;
        break;
      }
      case '--limit':
        opts.limit = Math.max(1, Number.parseInt(nextVal(), 10));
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
      case '--model':
        opts.model = nextVal();
        break;
      case '--out':
        opts.outDir = resolve(process.cwd(), nextVal());
        break;
      case '--drb-dir':
        opts.drbDir = resolve(process.cwd(), nextVal());
        break;
      case '--timeout-min':
        opts.timeoutMin = Math.max(1, Number(nextVal()));
        break;
      case '--repeat':
        opts.repeat = Math.max(1, Number.parseInt(nextVal(), 10));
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
      case '--report-only':
        opts.reportOnly = true;
        break;
      case '--skip-preflight':
        opts.skipPreflight = true;
        break;
      case '--help':
      case '-h':
        console.log(
          [
            'Usage: npx tsx scripts/bench/drb-zh.ts [options]',
            '',
            '  --arm <warm-probe|both|fanout-warm|fanout|pi-single|cold-both>  (default: warm-probe)',
            '  --lang <zh|en|all>                         Query subset language (default: zh)',
            '  --preset <finance-then-hetero|finance-then-hetero-50|interleaved-15|interleaved-50>',
            '  --ids <1,2,3,...>                          Ordered task IDs (1..100; preserves given order!)',
            '  --probe-ids <5,9,...>                      Subset of IDs to run cold-start `fanout` in warm-probe mode',
            '  --limit <n>                                Cap number of Chinese tasks',
            '  --blank-reserve <n>                        Optional pre-seeded blank-slate reserve workers on warm team (default: 0; on-demand hiring is unlimited)',
            '  --max-core-roster <n>                      Optional cap on active specialists when topping up reserve (0=uncapped natural 4-tier roster, default: 0)',
            '  --spawn-stack                              Auto-spawn isolated 1 API + 2 Harness + N Workers stack',
            '  --workers <n>                              Worker processes & MAX_ACTIVE_ATTEMPTS (default: 6)',
            '  --api <url>                                Existing API URL if not using --spawn-stack',
            '  --token <token>                            Bearer token (default: demo-user-token)',
            '  --model <provider/id>                      Model (default: litellm/deepseek-v4.1-flash)',
            '  --out <dir>                                Output directory (.data/bench/<run-id>)',
            '  --drb-dir <dir>                            Cloned deep_research_bench path',
            '  --timeout-min <min>                        Per-task timeout in minutes (default: 90)',
            '  --repeat <k>                               Repetitions per task (default: 1)',
            '  --force                                    Re-run even if task output already exists',
            '  --report-only                              Rebuild audit JSON + REPORT.md from existing outputs',
          ].join('\n'),
        );
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${raw}`);
    }
  }
  return opts;
}

function buildSingleLangCurriculum(langItems: DrbQueryItem[], lang: 'zh' | 'en', preset: CurriculumPreset | null): DrbQueryItem[] {
  const offset = lang === 'en' ? 50 : 0;
  const byId = new Map(langItems.map(t => [t.id, t]));
  const pickOrdered = (ids: number[]): DrbQueryItem[] =>
    ids.map(id => byId.get(id + offset)).filter((t): t is DrbQueryItem => Boolean(t));

  if (preset === 'finance-then-hetero') {
    return pickOrdered([1, 2, 3, 4, 5, 8, 9, 16, 25, 31]);
  }

  if (preset === 'interleaved-15') {
    return pickOrdered([1, 8, 16, 25, 31, 2, 9, 17, 26, 33, 3, 14, 19, 27, 45]);
  }

  const interleaveByTopic = (items: DrbQueryItem[]): DrbQueryItem[] => {
    const buckets = new Map<string, DrbQueryItem[]>();
    for (const item of items) {
      const k = item.topic ?? 'General';
      const arr = buckets.get(k) ?? [];
      arr.push(item);
      buckets.set(k, arr);
    }
    const keys = [...buckets.keys()];
    const out: DrbQueryItem[] = [];
    let progress = true;
    while (progress) {
      progress = false;
      for (const k of keys) {
        const next = buckets.get(k)?.shift();
        if (next) {
          out.push(next);
          progress = true;
        }
      }
    }
    return out;
  };

  if (preset === 'finance-then-hetero-50') {
    const head = pickOrdered([1, 2, 3, 4, 5, 6, 7]);
    const stem = pickOrdered([8, 9, 10, 11, 14, 15]);
    const used = new Set([...head, ...stem].map(t => t.id));
    const tail = interleaveByTopic(langItems.filter(t => !used.has(t.id)));
    return [...head, ...stem, ...tail];
  }

  if (preset === 'interleaved-50') {
    return interleaveByTopic(langItems);
  }

  return langItems;
}

function buildCurriculumOrder(allQueries: DrbQueryItem[], opts: CliOptions): DrbQueryItem[] {
  if (opts.ids) {
    const byId = new Map(allQueries.map(t => [t.id, t]));
    return opts.ids.map(id => byId.get(id)).filter((t): t is DrbQueryItem => Boolean(t));
  }

  const zhItems = allQueries.filter(q => q.language === 'zh');
  const enItems = allQueries.filter(q => q.language === 'en');

  if (opts.lang === 'zh') {
    return buildSingleLangCurriculum(zhItems, 'zh', opts.preset);
  }
  if (opts.lang === 'en') {
    return buildSingleLangCurriculum(enItems, 'en', opts.preset);
  }
  // opts.lang === 'all': all 50 zh curriculum tasks followed by all 50 en curriculum tasks
  return [
    ...buildSingleLangCurriculum(zhItems, 'zh', opts.preset),
    ...buildSingleLangCurriculum(enItems, 'en', opts.preset),
  ];
}

function splitModelSpec(spec: string): { provider: string; modelId: string } {
  const slashIdx = spec.indexOf('/');
  if (slashIdx <= 0 || slashIdx === spec.length - 1) {
    throw new Error(`--model must be formatted as <provider>/<modelId>, got: ${spec}`);
  }
  return {
    provider: spec.slice(0, slashIdx),
    modelId: spec.slice(slashIdx + 1),
  };
}

function sanitizeSchemaSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return `harness_drb_${cleaned || 'run'}`;
}

async function allocateFreePorts(count: number): Promise<number[]> {
  const servers: ReturnType<typeof createServer>[] = [];
  const ports: number[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const srv = createServer();
      await new Promise<void>((resolveListen, rejectListen) => {
        srv.once('error', rejectListen);
        srv.listen(0, '127.0.0.1', () => resolveListen());
      });
      const addr = srv.address();
      if (!addr || typeof addr === 'string') throw new Error('Failed to allocate loopback TCP port');
      servers.push(srv);
      ports.push(addr.port);
    }
    return ports;
  } finally {
    await Promise.all(
      servers.map(
        s =>
          new Promise<void>(r => {
            s.close(() => r());
          }),
      ),
    );
  }
}

interface ManagedStack {
  apiUrl: string;
  schema: string;
  dataDir: string;
  stop: () => Promise<void>;
}

async function waitHttpReady(url: string, child: ChildProcess, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${label} exited prematurely during startup (code=${child.exitCode}, signal=${child.signalCode})`);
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

async function startIsolatedBenchmarkStack(input: {
  dbUrl: string;
  schema: string;
  outDir: string;
  provider: string;
  modelId: string;
  harnessCount: number;
  workerCount: number;
  userToken: string;
  blankReserve: number;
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
  const apiInternalToken = 'drb-internal-api-token';
  const schedulerToken = 'drb-internal-scheduler-token';
  const workers = workerPorts.map((port, idx) => ({
    id: `worker-${idx + 1}`,
    port,
    token: `drb-worker-token-${idx + 1}`,
  }));

  const internalTokens = JSON.stringify({
    [apiInternalToken]: { kind: 'api', tenant, id: 'api' },
    [schedulerToken]: { kind: 'scheduler', tenant, id: 'scheduler' },
    ...Object.fromEntries(workers.map(w => [w.token, { kind: 'worker', tenant, id: w.id }])),
  });

  const authTokens = JSON.stringify({
    [input.userToken]: {
      tenant,
      id: 'drb-bench-user',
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
        PI_MODEL_PROVIDER: input.provider,
        PI_MODEL_ID: input.modelId,
        DEFAULT_MODEL_PROVIDER: input.provider,
        DEFAULT_MODEL_ID: input.modelId,
        TEAM_DREAM_ALWAYS_POST_MORTEM: process.env.TEAM_DREAM_ALWAYS_POST_MORTEM ?? '1',
        ...envExtra,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout?.pipe(logStream);
    proc.stderr?.pipe(logStream);
    children.push({ name, proc });
    return proc;
  };

  // Pre-migrate target benchmark schema cleanly without DEMO_MODE's bootstrapDemo project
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
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGTERM');
      }
    }
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && children.some(c => c.proc.exitCode === null && c.proc.signalCode === null)) {
      await delay(100);
    }
    for (const { proc } of children) {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGKILL');
      }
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
    console.log(
      `[stack] Ready: 1 API (${apiUrl}) + ${harnessPorts.length} Harness + ${workers.length} Workers | schema=${input.schema} | logs=${logDir}`,
    );
    return { apiUrl, schema: input.schema, dataDir: stackDataDir, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

function isRetryableTransportError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message} ${String((err as { cause?: unknown }).cause ?? '')}` : String(err);
  return /fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|UND_ERR_|TimeoutError|AbortError|socket hang up/i.test(msg);
}

async function apiJson<T>(
  apiUrl: string,
  token: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  idempotencyKey?: string,
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const maxAttempts = method === 'GET' || Boolean(idempotencyKey) ? 4 : 1;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(`${apiUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(45_000),
      });
      const text = await res.text();
      if (!res.ok) {
        if (attempt < maxAttempts && (res.status === 502 || res.status === 503 || res.status === 504)) {
          await delay(1_000 * 2 ** (attempt - 1));
          continue;
        }
        throw new Error(`HTTP ${res.status} ${method} ${path}: ${text.slice(0, 400)}`);
      }
      return (text ? JSON.parse(text) : {}) as T;
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts && isRetryableTransportError(err)) {
        const waitMs = 1_000 * 2 ** (attempt - 1);
        console.warn(`  [apiJson retry ${attempt}/${maxAttempts - 1}] ${method} ${path}: ${err instanceof Error ? err.message : String(err)} (wait ${waitMs}ms)`);
        await delay(waitMs);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function downloadProjectAssetBytes(
  apiUrl: string,
  token: string,
  projectId: string,
  assetId: string,
): Promise<Buffer> {
  const ticket = await apiJson<{ download_url: string }>(
    apiUrl,
    token,
    'GET',
    `/v1/projects/${encodeURIComponent(projectId)}/assets/${encodeURIComponent(assetId)}/download`,
  );
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(`${apiUrl}${ticket.download_url}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) {
        if (attempt < 4 && (res.status === 502 || res.status === 503 || res.status === 504)) {
          await delay(1_000 * 2 ** (attempt - 1));
          continue;
        }
        throw new Error(`Asset download HTTP ${res.status} for ${assetId}`);
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastErr = err;
      if (attempt < 4 && isRetryableTransportError(err)) {
        await delay(1_000 * 2 ** (attempt - 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

interface TeamSnapshot {
  specialistsCount: number;
  blankSlatesCount: number;
  coreCount: number;
  ephemeralForksCount: number;
  skillsCount: number;
  playbookChars: number;
  sharedAssetsCount: number;
  specialistMemberIds: Set<string>;
  blankMemberIds: Set<string>;
}

async function queryTeamSnapshot(
  pool: pg.Pool | null,
  schema: string | null,
  teamId: string,
): Promise<TeamSnapshot> {
  const empty: TeamSnapshot = {
    specialistsCount: 0,
    blankSlatesCount: 0,
    coreCount: 0,
    ephemeralForksCount: 0,
    skillsCount: 0,
    playbookChars: 0,
    sharedAssetsCount: 0,
    specialistMemberIds: new Set(),
    blankMemberIds: new Set(),
  };
  if (!pool || !schema) return empty;
  const client = await pool.connect();
  try {
    await client.query(`SET search_path TO "${schema}", public`);
    const membersRes = await client.query(
      `SELECT m.id, COALESCE(p.is_blank_slate, true) AS is_blank_slate, COALESCE(p.roster_tier, 'reserve') AS roster_tier
       FROM members m
       LEFT JOIN member_profiles p ON p.tenant_id=m.tenant_id AND p.member_id=m.id
       WHERE m.team_id=$1 AND m.role='member' AND m.lifecycle='active'`,
      [teamId],
    );
    const specialistMemberIds = new Set<string>();
    const blankMemberIds = new Set<string>();
    let coreCount = 0;
    let ephemeralForksCount = 0;
    for (const r of membersRes.rows) {
      const mid = String(r.id);
      if (r.is_blank_slate || r.roster_tier === 'reserve') blankMemberIds.add(mid);
      else specialistMemberIds.add(mid);
      if (r.roster_tier === 'ephemeral_fork') ephemeralForksCount += 1;
      else if (r.roster_tier === 'core' || r.roster_tier === 'probationary') coreCount += 1;
    }

    const activeMemberIds = [...specialistMemberIds, ...blankMemberIds];
    let skillsCount = 0;
    if (activeMemberIds.length > 0) {
      skillsCount = Number(
        (
          await client.query(
            `SELECT count(*)::int AS n FROM member_skills WHERE member_id = ANY($1::text[]) AND status='active'`,
            [activeMemberIds],
          )
        ).rows[0]?.n ?? 0,
      );
    }

    const pbRow = (
      await client.query(`SELECT playbook_md, shared_assets FROM team_playbooks WHERE team_id=$1`, [teamId])
    ).rows[0];
    const playbookChars = String(pbRow?.playbook_md ?? '').length;
    const sharedAssetsObj = pbRow?.shared_assets && typeof pbRow.shared_assets === 'object' ? pbRow.shared_assets : {};
    const sharedAssetsCount = Object.keys(sharedAssetsObj as Record<string, unknown>).length;

    return {
      specialistsCount: specialistMemberIds.size,
      blankSlatesCount: blankMemberIds.size,
      coreCount,
      ephemeralForksCount,
      skillsCount,
      playbookChars,
      sharedAssetsCount,
      specialistMemberIds,
      blankMemberIds,
    };
  } catch (err) {
    console.warn(`[snapshot] Failed querying team ${teamId}:`, err instanceof Error ? err.message : String(err));
    return empty;
  } finally {
    client.release();
  }
}

async function waitProjectSleepConsolidation(input: {
  pool: pg.Pool | null;
  schema: string | null;
  projectId: string;
  teamId: string;
  timeoutMs?: number;
}): Promise<{ dreamOutcome: string; sleepMs: number }> {
  const { pool, schema, projectId, teamId, timeoutMs = SLEEP_CONSOLIDATION_TIMEOUT_MS } = input;
  if (!pool || !schema) return { dreamOutcome: 'no_db_telemetry', sleepMs: 0 };

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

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
        const pendingReflections = Number(
          (
            await client.query(
              `SELECT count(*)::int AS n FROM project_events e
               WHERE e.project_id=$1 AND e.kind='leader_review' AND e.data->>'decision'='accept'
                 AND NOT EXISTS (
                   SELECT 1 FROM project_events r
                   WHERE r.project_id=e.project_id
                     AND r.kind IN ('worker_reflection_scheduled', 'worker_reflection_skipped')
                     AND r.data->>'source_attempt_id'=e.data->>'attempt_id'
                 )`,
              [projectId],
            )
          ).rows[0]?.n ?? 0,
        );

        const openTeamBindings = Number(
          (
            await client.query(
              `SELECT count(*)::int AS n
               FROM bindings b
               JOIN members m ON m.tenant_id=b.tenant_id AND m.id=b.member_id
               WHERE m.team_id=$1 AND b.state<>'released'`,
              [teamId],
            )
          ).rows[0]?.n ?? 0,
        );

        const writableTeamAttempts = Number(
          (
            await client.query(
              `SELECT count(*)::int AS n
               FROM attempts a
               JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
               JOIN members m ON m.tenant_id=b.tenant_id AND m.id=b.member_id
               WHERE m.team_id=$1 AND a.writable`,
              [teamId],
            )
          ).rows[0]?.n ?? 0,
        );

        const pendingMergeGroups = Number(
          (
            await client.query(
              `SELECT count(*)::int AS n
               FROM member_merge_groups
               WHERE team_id=$1 AND status IN ('pending', 'running')`,
              [teamId],
            )
          ).rows[0]?.n ?? 0,
        );

        if (pendingReflections === 0 && pendingMergeGroups === 0 && openTeamBindings === 0 && writableTeamAttempts === 0) {
          return {
            dreamOutcome: String(dreamRow.kind),
            sleepMs: Date.now() - startedAt,
          };
        }
      }
    } finally {
      client.release();
    }
    await delay(1_500);
  }

  return { dreamOutcome: 'sleep_barrier_timeout', sleepMs: Date.now() - startedAt };
}

interface DbProjectTelemetry {
  attemptsCount: number;
  publishCalls: number;
  gateRejections: number;
  gateIssues: string[];
  truncatedAttempts: number;
  reworkCount: number;
  contractsDeclaredCount: number;
  contractRefsDeclaredCount: number;
  verifyCommandsDeclaredCount: number;
  verifyRunsCount: number;
  failureReflectionsCount: number;
  skillViewCalls: number;
  reflectionSkillViewCalls: number;
  skillsCreatedOrPatched: number;
  specialistReusedWorkitems: number;
  blankCultivatedWorkitems: number;
  forkedWorkitems: number;
  dreamHarmonizeCount: number;
  dreamPlaybookUpdates: number;
  dreamForkMerges: number;
  dreamForkPromotes: number;
  dreamReserveMoves: number;
}

async function queryDbProjectTelemetry(input: {
  pool: pg.Pool | null;
  schema: string | null;
  projectId: string;
  preSnapshot: TeamSnapshot;
}): Promise<DbProjectTelemetry> {
  const empty: DbProjectTelemetry = {
    attemptsCount: 0,
    publishCalls: 0,
    gateRejections: 0,
    gateIssues: [],
    truncatedAttempts: 0,
    reworkCount: 0,
    contractsDeclaredCount: 0,
    contractRefsDeclaredCount: 0,
    verifyCommandsDeclaredCount: 0,
    verifyRunsCount: 0,
    failureReflectionsCount: 0,
    skillViewCalls: 0,
    reflectionSkillViewCalls: 0,
    skillsCreatedOrPatched: 0,
    specialistReusedWorkitems: 0,
    blankCultivatedWorkitems: 0,
    forkedWorkitems: 0,
    dreamHarmonizeCount: 0,
    dreamPlaybookUpdates: 0,
    dreamForkMerges: 0,
    dreamForkPromotes: 0,
    dreamReserveMoves: 0,
  };
  if (!input.pool || !input.schema) return empty;
  const client = await input.pool.connect();
  try {
    await client.query(`SET search_path TO "${input.schema}", public`);
    const attemptsRes = await client.query(
      `SELECT a.id, b.workitem_id, b.member_id, b.role, COALESCE(p.roster_tier, 'core') AS roster_tier
       FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       LEFT JOIN member_profiles p ON p.tenant_id=b.tenant_id AND p.member_id=b.member_id
       WHERE b.project_id=$1
       ORDER BY a.created_at ASC`,
      [input.projectId],
    );
    const attemptIds = attemptsRes.rows.map(r => String(r.id));
    const reflectionAttemptIds = new Set(
      attemptsRes.rows
        .filter(r => {
          const wid = String(r.workitem_id ?? '');
          return (
            wid.startsWith('__reflect__:') ||
            wid.startsWith('__fail_reflect__:') ||
            wid.startsWith('__merge__:') ||
            wid === '__team_dream__'
          );
        })
        .map(r => String(r.id)),
    );

    const firstBusinessMemberByWorkitem = new Map<string, { memberId: string; rosterTier: string }>();
    for (const r of attemptsRes.rows) {
      const wid = String(r.workitem_id ?? '');
      if (String(r.role) !== 'member' || wid.startsWith('__')) continue;
      if (!firstBusinessMemberByWorkitem.has(wid)) {
        firstBusinessMemberByWorkitem.set(wid, {
          memberId: String(r.member_id),
          rosterTier: String(r.roster_tier ?? 'core'),
        });
      }
    }

    let specialistReusedWorkitems = 0;
    let blankCultivatedWorkitems = 0;
    let forkedWorkitems = 0;
    for (const { memberId, rosterTier } of firstBusinessMemberByWorkitem.values()) {
      if (input.preSnapshot.specialistMemberIds.has(memberId)) {
        specialistReusedWorkitems += 1;
      } else if (input.preSnapshot.blankMemberIds.has(memberId)) {
        blankCultivatedWorkitems += 1;
      } else if (rosterTier === 'ephemeral_fork') {
        forkedWorkitems += 1;
      } else {
        blankCultivatedWorkitems += 1;
      }
    }

    let publishCalls = 0;
    let gateRejections = 0;
    let truncatedAttempts = 0;
    let skillViewCalls = 0;
    let reflectionSkillViewCalls = 0;
    let verifyRunsCount = 0;
    const gateIssues: string[] = [];

    if (attemptIds.length > 0) {
      const evts = await client.query(
        `SELECT attempt_id, kind, payload
         FROM worker_events
         WHERE attempt_id = ANY($1::text[])
           AND (
             (kind = 'tool.finished' AND payload->>'tool' = 'publish_project_delivery')
             OR (kind = 'engine.warning' AND payload->>'code' IN ('output_truncated', 'max_tokens'))
             OR kind = 'skill.viewed'
             OR (kind = 'tool.finished' AND payload->>'tool' = 'submit_deliverable')
           )
         ORDER BY observed_at ASC, local_seq ASC`,
        [attemptIds],
      );

      for (const row of evts.rows) {
        const p = (row.payload ?? {}) as Record<string, unknown>;
        if (row.kind === 'tool.finished' && p.tool === 'publish_project_delivery') {
          publishCalls += 1;
          if (p.outcome === 'readability_gate_rejected') {
            gateRejections += 1;
            if (Array.isArray(p.issues)) {
              for (const iss of p.issues) gateIssues.push(String(iss));
            }
          }
        } else if (row.kind === 'engine.warning') {
          truncatedAttempts += 1;
        } else if (row.kind === 'skill.viewed') {
          if (reflectionAttemptIds.has(String(row.attempt_id))) {
            reflectionSkillViewCalls += 1;
          } else {
            skillViewCalls += 1;
          }
        } else if (row.kind === 'tool.finished' && p.tool === 'submit_deliverable') {
          if (p.outcome === 'contract_verification_failed' || typeof p.exit_code === 'number') {
            verifyRunsCount += 1;
          }
        }
      }

      const verifiedSubs = Number(
        (
          await client.query(
            `SELECT count(*)::int AS n FROM worker_events
             WHERE attempt_id = ANY($1::text[])
               AND kind = 'deliverable.submitted'
               AND payload ? 'verification'`,
            [attemptIds],
          )
        ).rows[0]?.n ?? 0,
      );
      if (verifiedSubs > verifyRunsCount) verifyRunsCount = verifiedSubs;
    }

    const projRow = (
      await client.query(`SELECT data FROM project_projections WHERE id=$1`, [input.projectId])
    ).rows[0];
    const workitemsArr = Array.isArray((projRow?.data as { workitems?: unknown[] } | undefined)?.workitems)
      ? ((projRow!.data as { workitems: Array<{ id?: string; meta?: { contract_refs?: unknown[]; verify_command?: string } }> }).workitems)
      : [];
    const businessWorkitemsArr = workitemsArr.filter(w => !String(w.id ?? '').startsWith('__'));
    const contractRefsDeclaredCount = businessWorkitemsArr.filter(
      w => Array.isArray(w.meta?.contract_refs) && w.meta!.contract_refs.length > 0,
    ).length;
    const verifyCommandsDeclaredCount = businessWorkitemsArr.filter(
      w => Boolean(w.meta?.verify_command && String(w.meta.verify_command).trim()),
    ).length;
    const contractsDeclaredCount = businessWorkitemsArr.filter(
      w =>
        (Array.isArray(w.meta?.contract_refs) && w.meta!.contract_refs.length > 0) ||
        Boolean(w.meta?.verify_command && String(w.meta.verify_command).trim()),
    ).length;

    const reworkCount = Number(
      (
        await client.query(
          `SELECT count(*)::int AS n FROM project_events
           WHERE project_id=$1 AND kind='leader_review' AND data->>'decision'='rework'`,
          [input.projectId],
        )
      ).rows[0]?.n ?? 0,
    );

    const failureReflectionsCount = Number(
      (
        await client.query(
          `SELECT count(*)::int AS n FROM project_events
           WHERE project_id=$1 AND kind='worker_failure_reflection_completed'`,
          [input.projectId],
        )
      ).rows[0]?.n ?? 0,
    );

    const skillsCreatedOrPatched = Number(
      (
        await client.query(
          `SELECT count(*)::int AS n FROM member_skill_ledger
           WHERE source_project_id=$1 AND action IN ('create', 'patch', 'rewrite', 'write_file')`,
          [input.projectId],
        )
      ).rows[0]?.n ?? 0,
    );

    const dreamLedgerRows = (
      await client.query(
        `SELECT action FROM team_dream_ledger WHERE project_id=$1`,
        [input.projectId],
      )
    ).rows;
    let dreamHarmonizeCount = 0;
    let dreamPlaybookUpdates = 0;
    let dreamForkMerges = 0;
    let dreamForkPromotes = 0;
    let dreamReserveMoves = 0;
    for (const r of dreamLedgerRows) {
      const act = String(r.action);
      if (act === 'skill_harmonize') dreamHarmonizeCount += 1;
      else if (act === 'playbook_update' || act === 'team_asset_write' || act === 'team_asset_remove' || act === 'leader_lesson_update') {
        dreamPlaybookUpdates += 1;
      } else if (
        act === 'fork_merge_retire' ||
        act === 'member_merge_retire' ||
        act === 'merge_group_completed' ||
        act === 'probation_retire' ||
        act === 'member_retire'
      ) {
        dreamForkMerges += 1;
      } else if (act === 'fork_promote' || act === 'probation_promote' || act === 'member_promoted_to_core') {
        dreamForkPromotes += 1;
      } else if (act === 'member_moved_to_reserve') {
        dreamReserveMoves += 1;
      }
    }

    return {
      attemptsCount: attemptIds.length,
      publishCalls,
      gateRejections,
      gateIssues,
      truncatedAttempts,
      reworkCount,
      contractsDeclaredCount,
      contractRefsDeclaredCount,
      verifyCommandsDeclaredCount,
      verifyRunsCount,
      failureReflectionsCount,
      skillViewCalls,
      reflectionSkillViewCalls,
      skillsCreatedOrPatched,
      specialistReusedWorkitems,
      blankCultivatedWorkitems,
      forkedWorkitems,
      dreamHarmonizeCount,
      dreamPlaybookUpdates,
      dreamForkMerges,
      dreamForkPromotes,
      dreamReserveMoves,
    };
  } catch (err) {
    console.warn(`[telemetry] DB telemetry query failed for ${input.projectId}:`, err instanceof Error ? err.message : String(err));
    return empty;
  } finally {
    client.release();
  }
}

interface RunSummaryDto {
  phase: string;
  progress: { done: number; accepted: number; total: number; plan_revision: number };
  counts: {
    workitems_total: number;
    workitems_accepted: number;
    active_attempts: number;
    writable_attempts: number;
    unreleased_attempts?: number;
    blocked: number;
  };
  plan_confirmation?: {
    awaiting_confirmation: boolean;
    confirmed: boolean;
    plan_revision: number;
    confirmed_revision: number;
    awaiting_clarification?: boolean;
  };
}

interface AssetItemDto {
  asset_id: string;
  name: string;
  bytes: number;
  sha256: string;
  verified: boolean;
  version: number;
  workitem_id: string | null;
}

async function runArmFanoutTask(input: {
  arm: 'fanout' | 'fanout-warm';
  orderIndex: number;
  task: DrbQueryItem;
  rep: number;
  runSlug: string;
  apiUrl: string;
  token: string;
  timeoutMs: number;
  taskOutDir: string;
  warmTeamIdRef: { current: string | null };
  warmCompletedIds: Set<number>;
  warmStatePath: string;
  blankReserve: number;
  maxCoreRoster: number;
  dbPool: pg.Pool | null;
  dbSchema: string | null;
}): Promise<{ article: string; meta: Record<string, unknown> }> {
  const { arm, orderIndex, task, rep, runSlug, apiUrl, token, timeoutMs, taskOutDir, warmTeamIdRef } = input;
  const startedAt = Date.now();
  await mkdir(join(taskOutDir, 'drafts'), { recursive: true });

  let teamId = arm === 'fanout-warm' ? warmTeamIdRef.current : null;
  if (!teamId) {
    const createdTeam = await apiJson<{ id?: string; teamId?: string }>(apiUrl, token, 'POST', '/v1/teams', {
      name: arm === 'fanout-warm' ? `fanout-warm-${runSlug.slice(-12)}` : `${arm}-zh-${task.id}-r${rep}-${runSlug.slice(-8)}`,
    });
    teamId = createdTeam.id ?? createdTeam.teamId ?? null;
    if (!teamId) {
      throw new Error(`POST /v1/teams returned neither id nor teamId: ${JSON.stringify(createdTeam)}`);
    }
    if (arm === 'fanout-warm') {
      warmTeamIdRef.current = teamId;
      await writeFile(
        input.warmStatePath,
        `${JSON.stringify(
          {
            team_id: teamId,
            created_at: new Date().toISOString(),
            completed_task_ids: [...input.warmCompletedIds],
          } satisfies WarmTeamStateFile,
          null,
          2,
        )}\n`,
        'utf8',
      );
    }
  }

  let preSnap = await queryTeamSnapshot(input.dbPool, input.dbSchema, teamId);
  let hiredBlankReserve = false;

  // In warm mode, keep at least `blankReserve` active reserve blank-slate worker seats available
  // before intake so new domains can organically cultivate fresh specialists (natural 4-tier roster;
  // only apply maxCoreRoster cap if explicitly configured > 0).
  const underOptionalRosterCap = input.maxCoreRoster <= 0 || preSnap.coreCount < input.maxCoreRoster;
  if (
    arm === 'fanout-warm' &&
    input.blankReserve > 0 &&
    preSnap.specialistsCount + preSnap.blankSlatesCount > 0 &&
    preSnap.blankSlatesCount < input.blankReserve &&
    underOptionalRosterCap
  ) {
    const reserveGap = input.blankReserve - preSnap.blankSlatesCount;
    const needed = input.maxCoreRoster > 0 ? Math.min(reserveGap, input.maxCoreRoster - preSnap.coreCount) : reserveGap;
    for (let k = 0; k < needed; k++) {
      try {
        await apiJson(
          apiUrl,
          token,
          'POST',
          `/v1/teams/${encodeURIComponent(teamId)}/members`,
          {},
          `drb-blank-reserve-${teamId}-seq-${orderIndex}-${k + 1}`,
        );
        hiredBlankReserve = true;
      } catch (err) {
        console.warn(`  [fanout-warm#${task.id}] Blank-slate reserve top-up skipped:`, err instanceof Error ? err.message : String(err));
      }
    }
    if (hiredBlankReserve) {
      preSnap = await queryTeamSnapshot(input.dbPool, input.dbSchema, teamId);
      console.log(
        `  [fanout-warm#${task.id}] Replenished blank-slate reserve -> pre-roster: ${preSnap.specialistsCount} specialists / ${preSnap.blankSlatesCount} blank slates`,
      );
    }
  }

  const planeProjectId = `${arm}-${task.id}-r${rep}-${runSlug.slice(-12)}`;
  const langTag = task.language === 'en' ? 'EN' : 'ZH';
  const fullDescription = `${task.prompt}\n\n${getUnifiedOutputContract(task.language)}`;
  const intake = await apiJson<{ project_id: string; team_id: string }>(
    apiUrl,
    token,
    'POST',
    '/v1/pm/plane-projects/intake',
    {
      plane_project_id: planeProjectId,
      name: `DRB-${langTag} #${task.id} (${task.topic ?? 'General'})`,
      description: fullDescription,
      preferred_team_id: teamId,
      auto_start_planning: true,
    },
    `drb-intake-${planeProjectId}`,
  );
  const projectId = intake.project_id;
  if (intake.team_id && intake.team_id !== teamId) {
    teamId = intake.team_id;
    if (arm === 'fanout-warm') warmTeamIdRef.current = teamId;
  }

  // On task #1 of a brand-new team, intake's `ensureMinimumWorkers` seeds 3 blank workers after team creation.
  if (preSnap.specialistsCount + preSnap.blankSlatesCount === 0) {
    preSnap = await queryTeamSnapshot(input.dbPool, input.dbSchema, teamId);
  }

  let concurrencyPeak = 0;
  let confirmLatencyMs: number | null = null;
  let firstDispatchAt: number | null = null;
  let confirmedRevision = 0;
  let clarificationsSent = 0;
  let lastClarifySentAt = 0;
  let workitemsTotal = 0;
  let deliveryAsset: AssetItemDto | null = null;
  let allAssets: AssetItemDto[] = [];

  const deadline = startedAt + timeoutMs;
  let pollSeq = 0;

  while (Date.now() < deadline) {
    pollSeq += 1;
    const summary = await apiJson<RunSummaryDto>(
      apiUrl,
      token,
      'GET',
      `/v1/projects/${encodeURIComponent(projectId)}/run-summary`,
    );
    const active = summary.counts?.active_attempts ?? 0;
    if (active > concurrencyPeak) concurrencyPeak = active;
    workitemsTotal = summary.counts?.workitems_total ?? summary.progress?.total ?? workitemsTotal;

    const isClarifying =
      (summary.phase === 'clarifying' || summary.plan_confirmation?.awaiting_clarification === true) &&
      active === 0;
    if (isClarifying && clarificationsSent < 3 && Date.now() - lastClarifySentAt > 12_000) {
      clarificationsSent += 1;
      lastClarifySentAt = Date.now();
      console.log(`  [${arm}#${task.id}] Leader requested clarification -> sending deterministic fallback (#${clarificationsSent})`);
      await apiJson(
        apiUrl,
        token,
        'POST',
        `/v1/projects/${encodeURIComponent(projectId)}/leader/messages`,
        { text: getClarifyingFallbackReply(task.language) },
        `drb-clarify-${projectId}-${clarificationsSent}`,
      );
    }

    if (
      summary.plan_confirmation?.awaiting_confirmation === true &&
      summary.plan_confirmation.plan_revision > confirmedRevision
    ) {
      const targetRev = summary.plan_confirmation.plan_revision;
      const gateDetectedAt = Date.now();
      await delay(SIMULATED_CONFIRM_DELAY_MS);
      await apiJson(
        apiUrl,
        token,
        'POST',
        `/v1/projects/${encodeURIComponent(projectId)}/plan/confirm`,
        {},
        `drb-confirm-${projectId}-rev-${targetRev}`,
      );
      confirmLatencyMs = (confirmLatencyMs ?? 0) + (Date.now() - gateDetectedAt);
      confirmedRevision = targetRev;
      if (firstDispatchAt === null) firstDispatchAt = Date.now();
      console.log(
        `  [${arm}#${task.id}] Confirmed plan rev=${targetRev} (${summary.progress.total} workitems)`,
      );
    }

    const assetPage = await apiJson<{ items: AssetItemDto[] }>(
      apiUrl,
      token,
      'GET',
      `/v1/projects/${encodeURIComponent(projectId)}/assets?limit=100`,
    );
    const foundReport = assetPage.items.find(a => a.name === 'DELIVERY_REPORT.md' && a.verified);
    if (foundReport) {
      deliveryAsset = foundReport;
      allAssets = assetPage.items;
      break;
    }

    if (pollSeq % 6 === 0) {
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      console.log(
        `  [${arm}#${task.id}] ${elapsedSec}s | phase=${summary.phase} | done=${summary.progress.done}/${summary.progress.total} | active=${active} (peak=${concurrencyPeak})`,
      );
    }
    await delay(3_000);
  }

  if (!deliveryAsset) {
    throw new Error(`Timed out after ${Math.round(timeoutMs / 60_000)} min waiting for DELIVERY_REPORT.md on ${projectId}`);
  }

  const deliveredAt = Date.now();
  const articleBytes = await downloadProjectAssetBytes(apiUrl, token, projectId, deliveryAsset.asset_id);
  const article = articleBytes.toString('utf8').trim();
  await writeFile(join(taskOutDir, 'article.md'), `${article}\n`, 'utf8');

  // Download intermediate workitem deliverables for L0 white-box leakage intensity audit
  const draftItems = allAssets.filter(a => a.verified && a.name !== 'DELIVERY_REPORT.md' && a.workitem_id !== null);
  const savedDrafts: string[] = [];
  for (const dItem of draftItems) {
    try {
      const buf = await downloadProjectAssetBytes(apiUrl, token, projectId, dItem.asset_id);
      const safeName = `${String(dItem.workitem_id).replace(/[^\p{L}\p{N}_-]+/gu, '_')}__${basename(dItem.name)}`;
      await writeFile(join(taskOutDir, 'drafts', safeName), buf);
      savedDrafts.push(safeName);
    } catch {
      /* non-fatal draft fetch */
    }
  }

  // Nighttime Sleep Consolidation Barrier: wait for post-delivery reflections + NREM/REM `__team_dream__`
  // + binding releases to settle BEFORE starting the next task or archiving cold-start teams.
  const sleepResult = await waitProjectSleepConsolidation({
    pool: input.dbPool,
    schema: input.dbSchema,
    projectId,
    teamId,
  });

  // Close completed project cleanly (`lifecycle = 'accepted'`) after sleep consolidation so active-project scans stay O(1) across 50+ sequential runs
  await apiJson(
    apiUrl,
    token,
    'POST',
    `/v1/projects/${encodeURIComponent(projectId)}/commands`,
    { kind: 'AcceptProject', payload: { evidence: [`delivery-${deliveryAsset.asset_id}`] } },
    `drb-accept-project-${projectId}`,
  ).catch(() => {});

  if (arm === 'fanout-warm') {
    input.warmCompletedIds.add(task.id);
    await writeFile(
      input.warmStatePath,
      `${JSON.stringify(
        {
          team_id: teamId,
          created_at: new Date(startedAt).toISOString(),
          completed_task_ids: [...input.warmCompletedIds],
        } satisfies WarmTeamStateFile,
        null,
        2,
      )}\n`,
      'utf8',
    );
  } else {
    for (let waitIdx = 0; waitIdx < 10; waitIdx++) {
      try {
        await apiJson(
          apiUrl,
          token,
          'POST',
          `/v1/teams/${encodeURIComponent(teamId)}/archive`,
          { reason: `DRB benchmark cold-start isolation after task ${task.id}` },
          `drb-archive-${teamId}`,
        );
        break;
      } catch {
        await delay(2_000);
      }
    }
  }

  const postSnap = await queryTeamSnapshot(input.dbPool, input.dbSchema, teamId);
  const dbTelemetry = await queryDbProjectTelemetry({
    pool: input.dbPool,
    schema: input.dbSchema,
    projectId,
    preSnapshot: preSnap,
  });

  const newlyGraduatedSpecialists = [...postSnap.specialistMemberIds].filter(
    mid => !preSnap.specialistMemberIds.has(mid),
  ).length;

  const evolution: EvolutionTaskTelemetry = {
    orderIndex,
    id: task.id,
    topic: task.topic ?? 'General',
    wallClockMs: deliveredAt - startedAt,
    sleepConsolidationMs: sleepResult.sleepMs,
    reworkCount: dbTelemetry.reworkCount,
    workitemsTotal,
    contractsDeclaredCount: dbTelemetry.contractsDeclaredCount,
    contractRefsDeclaredCount: dbTelemetry.contractRefsDeclaredCount,
    verifyCommandsDeclaredCount: dbTelemetry.verifyCommandsDeclaredCount,
    verifyRunsCount: dbTelemetry.verifyRunsCount,
    failureReflectionsCount: dbTelemetry.failureReflectionsCount,
    preSpecialists: preSnap.specialistsCount,
    preBlankSlates: preSnap.blankSlatesCount,
    preSkillsCount: preSnap.skillsCount,
    prePlaybookChars: preSnap.playbookChars,
    preSharedAssetsCount: preSnap.sharedAssetsCount,
    hiredBlankReserve,
    specialistReusedWorkitems: dbTelemetry.specialistReusedWorkitems,
    blankCultivatedWorkitems: dbTelemetry.blankCultivatedWorkitems,
    forkedWorkitems: dbTelemetry.forkedWorkitems,
    skillViewCalls: dbTelemetry.skillViewCalls,
    reflectionSkillViewCalls: dbTelemetry.reflectionSkillViewCalls,
    skillsCreatedOrPatched: dbTelemetry.skillsCreatedOrPatched,
    newlyGraduatedSpecialists,
    dreamOutcome: sleepResult.dreamOutcome,
    dreamHarmonizeCount: dbTelemetry.dreamHarmonizeCount,
    dreamPlaybookUpdates: dbTelemetry.dreamPlaybookUpdates,
    dreamForkMerges: dbTelemetry.dreamForkMerges,
    dreamForkPromotes: dbTelemetry.dreamForkPromotes,
    dreamReserveMoves: dbTelemetry.dreamReserveMoves,
    postPlaybookChars: postSnap.playbookChars,
    postSharedAssetsCount: postSnap.sharedAssetsCount,
  };

  console.log(
    `  [${arm}#${task.id}] Sleep=${(sleepResult.sleepMs / 1000).toFixed(1)}s (${sleepResult.dreamOutcome}) | reuse=${evolution.specialistReusedWorkitems} blank=${evolution.blankCultivatedWorkitems} fork=${evolution.forkedWorkitems} | +${newlyGraduatedSpecialists} specs | playbook=${postSnap.playbookChars} chars`,
  );

  const meta = {
    id: task.id,
    order_index: orderIndex,
    topic: task.topic ?? null,
    arm,
    repeat: rep,
    project_id: projectId,
    team_id: teamId,
    wall_clock_ms: deliveredAt - startedAt,
    sleep_consolidation_ms: sleepResult.sleepMs,
    exec_only_ms: firstDispatchAt ? deliveredAt - firstDispatchAt : null,
    confirm_latency_ms: confirmLatencyMs,
    clarifications_sent: clarificationsSent,
    workitems_total: workitemsTotal,
    rework_count: dbTelemetry.reworkCount,
    concurrency_peak: concurrencyPeak,
    attempts_count: dbTelemetry.attemptsCount,
    publish_calls: dbTelemetry.publishCalls,
    gate_rejections: dbTelemetry.gateRejections,
    gate_issues: dbTelemetry.gateIssues,
    truncated_length: dbTelemetry.truncatedAttempts > 0,
    article_bytes: articleBytes.byteLength,
    article_chars: article.length,
    draft_files: savedDrafts,
    evolution,
    completed_at: new Date(deliveredAt).toISOString(),
  };
  await writeFile(join(taskOutDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  return { article, meta };
}

async function findLargestMarkdownInDir(dirPath: string): Promise<{ path: string; content: string } | null> {
  let best: { path: string; content: string } | null = null;
  const walk = async (cur: string): Promise<void> => {
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
      } else if (ent.isFile() && /\.(?:md|markdown|txt)$/i.test(ent.name)) {
        const st = await stat(full).catch(() => null);
        if (st && st.size > 0 && st.size <= 2_000_000) {
          const text = (await readFile(full, 'utf8')).trim();
          if (!best || text.length > best.content.length) {
            best = { path: full, content: text };
          }
        }
      }
    }
  };
  await walk(dirPath);
  return best;
}

async function runArmPiSingleTask(input: {
  task: DrbQueryItem;
  rep: number;
  provider: string;
  modelId: string;
  timeoutMs: number;
  taskOutDir: string;
}): Promise<{ article: string; meta: Record<string, unknown> }> {
  const { task, rep, provider, modelId, timeoutMs, taskOutDir } = input;
  const workspaceDir = join(taskOutDir, 'workspace');
  const sessionDir = join(taskOutDir, 'session-tmp');
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(sessionDir, { recursive: true });

  const piBin = resolve(repoRoot, 'node_modules/.bin/pi');
  const extPath = resolve(repoRoot, 'scripts/bench/anysearch-extension.ts');
  const args = [
    '-p',
    '--mode',
    'json',
    '--no-session',
    '--session-dir',
    sessionDir,
    '--no-extensions',
    '--no-prompt-templates',
    '--provider',
    provider,
    '--model',
    modelId,
    '-e',
    extPath,
    '--append-system-prompt',
    getUnifiedOutputContract(task.language),
    '--',
    task.prompt,
  ];

  const startedAt = Date.now();
  let lastAssistantText = '';
  let lastStopReason: string | null = null;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalTokens = 0;
  let assistantTurns = 0;
  let anysearchCalls = 0;
  let toolCalls = 0;
  let stderrTail = '';

  await new Promise<void>((resolveRun, rejectRun) => {
    const child = spawn(piBin, args, {
      cwd: workspaceDir,
      env: { ...process.env, HOME: homedir() },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
      rejectRun(new Error(`pi-single timed out after ${Math.round(timeoutMs / 60_000)} min on task ${task.id}`));
    }, timeoutMs);

    let lineBuf = '';
    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      try {
        const evt = JSON.parse(trimmed) as Record<string, unknown>;
        if (evt.type === 'tool_execution_start') {
          toolCalls += 1;
          if (evt.toolName === 'anysearch') anysearchCalls += 1;
        } else if (evt.type === 'message_end') {
          const msg = (evt.message ?? {}) as Record<string, unknown>;
          if (msg.role === 'assistant') {
            assistantTurns += 1;
            if (typeof msg.stopReason === 'string') lastStopReason = msg.stopReason;
            const usage = (msg.usage ?? {}) as Record<string, unknown>;
            totalInputTokens += Number(usage.input ?? 0);
            totalOutputTokens += Number(usage.output ?? 0);
            totalTokens += Number(usage.totalTokens ?? 0);
            const parts = Array.isArray(msg.content) ? (msg.content as Array<Record<string, unknown>>) : [];
            const text = parts
              .filter(p => p.type === 'text' && typeof p.text === 'string')
              .map(p => String(p.text))
              .join('')
              .trim();
            if (text.length > 0) lastAssistantText = text;
          }
        }
      } catch {
        /* ignore non-JSON stdout lines */
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      lineBuf += chunk.toString('utf8');
      let nlIdx = lineBuf.indexOf('\n');
      while (nlIdx >= 0) {
        const line = lineBuf.slice(0, nlIdx);
        lineBuf = lineBuf.slice(nlIdx + 1);
        handleLine(line);
        nlIdx = lineBuf.indexOf('\n');
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2_000);
    });

    child.on('error', err => {
      clearTimeout(timer);
      rejectRun(err);
    });

    child.on('close', code => {
      clearTimeout(timer);
      if (lineBuf.trim()) handleLine(lineBuf);
      if (code !== 0) {
        rejectRun(new Error(`pi-single exited with code ${code}: ${stderrTail}`));
        return;
      }
      resolveRun();
    });
  });

  const finishedAt = Date.now();
  let article = lastAssistantText;
  let articleSource: 'assistant_text' | 'workspace_file' = 'assistant_text';

  const diskMd = await findLargestMarkdownInDir(workspaceDir);
  if (diskMd && article.length < 1_200 && diskMd.content.length > article.length) {
    article = diskMd.content;
    articleSource = 'workspace_file';
  }
  if (!article.trim()) {
    throw new Error(`pi-single produced an empty article for task ${task.id}`);
  }

  await writeFile(join(taskOutDir, 'article.md'), `${article}\n`, 'utf8');
  const meta = {
    id: task.id,
    topic: task.topic ?? null,
    arm: 'pi-single',
    repeat: rep,
    wall_clock_ms: finishedAt - startedAt,
    exec_only_ms: finishedAt - startedAt,
    confirm_latency_ms: null,
    workitems_total: 1,
    concurrency_peak: 1,
    attempts_count: 1,
    assistant_turns: assistantTurns,
    tool_calls: toolCalls,
    anysearch_calls: anysearchCalls,
    stop_reason: lastStopReason,
    truncated_length: lastStopReason === 'length',
    input_tokens: totalInputTokens,
    output_tokens: totalOutputTokens,
    total_tokens: totalTokens,
    article_source: articleSource,
    article_bytes: Buffer.byteLength(article, 'utf8'),
    article_chars: article.length,
    completed_at: new Date(finishedAt).toISOString(),
  };
  await writeFile(join(taskOutDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  return { article, meta };
}

async function rebuildAuditAndReport(outDir: string, drbDir: string, model: string): Promise<void> {
  const runsRoot = join(outDir, 'runs');
  const auditDir = join(outDir, 'audit');
  await mkdir(auditDir, { recursive: true });

  const armDirs = (await readdir(runsRoot, { withFileTypes: true }).catch(() => []))
    .filter(d => d.isDirectory())
    .map(d => d.name);

  const leakageByArm: Record<string, ArmLeakageReport> = {};
  const gateByArm: Record<string, Array<Record<string, unknown>>> = {};
  const metasByArm: Record<string, TaskRunMetaSummary[]> = {};

  for (const arm of armDirs) {
    const taskDirs = (await readdir(join(runsRoot, arm), { withFileTypes: true }).catch(() => []))
      .filter(d => d.isDirectory())
      .map(d => d.name)
      .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));

    const taskAudits: TaskAuditSummary[] = [];
    const gateEntries: Array<Record<string, unknown>> = [];
    const metaSummaries: TaskRunMetaSummary[] = [];

    for (const tFolder of taskDirs) {
      const tPath = join(runsRoot, arm, tFolder);
      const articlePath = join(tPath, 'article.md');
      const metaPath = join(tPath, 'meta.json');
      if (!existsSync(articlePath) || !existsSync(metaPath)) continue;

      const article = await readFile(articlePath, 'utf8');
      const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Record<string, unknown>;
      const idNum = Number(meta.id ?? Number.parseInt(tFolder, 10));

      const draftDir = join(tPath, 'drafts');
      const draftNames = (await readdir(draftDir).catch(() => [])).filter(n => !n.startsWith('.'));
      let draftsWithHits = 0;
      let l0Hits = 0;
      const l0Samples: string[] = [];
      for (const dn of draftNames) {
        const dContent = await readFile(join(draftDir, dn), 'utf8').catch(() => '');
        const scan = scanDocumentStrict(dContent);
        if (scan.hasLeakage) {
          draftsWithHits += 1;
          l0Hits += scan.totalHits;
          for (const r of scan.byRule) {
            for (const s of r.samples) {
              if (l0Samples.length < 15) l0Samples.push(`${r.rule}:${s}`);
            }
          }
        }
      }

      const l2 = scanDocumentStrict(article);
      const publishCalls = Number(meta.publish_calls ?? 0);
      const gateRejections = Number(meta.gate_rejections ?? 0);
      const gateIssues = Array.isArray(meta.gate_issues) ? meta.gate_issues.map(String) : [];

      taskAudits.push({
        id: idNum,
        arm,
        l0DraftFilesCount: draftNames.length,
        l0DraftsWithHits: draftsWithHits,
        l0TotalHits: l0Hits,
        l0Samples,
        l1PublishCalls: publishCalls,
        l1GateRejections: gateRejections,
        l1GateIssues: gateIssues,
        l2Article: l2,
      });

      gateEntries.push({
        id: idNum,
        publish_calls: publishCalls,
        gate_rejections: gateRejections,
        gate_issues: gateIssues,
        l2_has_leakage: l2.hasLeakage,
        l2_total_hits: l2.totalHits,
      });

      metaSummaries.push({
        id: idNum,
        arm,
        completedAt: typeof meta.completed_at === 'string' ? meta.completed_at : null,
        wallClockMs: Number(meta.wall_clock_ms ?? 0),
        sleepConsolidationMs: typeof meta.sleep_consolidation_ms === 'number' ? meta.sleep_consolidation_ms : null,
        execOnlyMs: typeof meta.exec_only_ms === 'number' ? meta.exec_only_ms : null,
        confirmLatencyMs: typeof meta.confirm_latency_ms === 'number' ? meta.confirm_latency_ms : null,
        reworkCount: typeof meta.rework_count === 'number' ? meta.rework_count : null,
        ...(typeof meta.workitems_total === 'number' ? { workitemsTotal: meta.workitems_total } : {}),
        ...(typeof meta.attempts_count === 'number' ? { attemptsCount: meta.attempts_count } : {}),
        ...(typeof meta.concurrency_peak === 'number' ? { concurrencyPeak: meta.concurrency_peak } : {}),
        articleChars: l2.chars,
        truncatedLength: Boolean(meta.truncated_length),
        totalTokens: typeof meta.total_tokens === 'number' ? meta.total_tokens : null,
        evolution: (meta.evolution as EvolutionTaskTelemetry | undefined) ?? null,
      });
    }

    leakageByArm[arm] = aggregateArmLeakage(arm, taskAudits);
    gateByArm[arm] = gateEntries;
    metasByArm[arm] = metaSummaries;
  }

  await writeFile(join(auditDir, 'leakage.json'), `${JSON.stringify(leakageByArm, null, 2)}\n`, 'utf8');
  await writeFile(join(auditDir, 'gate.json'), `${JSON.stringify(gateByArm, null, 2)}\n`, 'utf8');

  const reportMd = buildMarkdownReport({
    runId: basename(outDir),
    model,
    outDir,
    leakageByArm,
    metasByArm,
  });
  await writeFile(join(outDir, 'REPORT.md'), reportMd, 'utf8');

  const runIdSlug = basename(outDir).replace(/[^a-zA-Z0-9_-]/g, '-');
  const evalSh = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `REPO_ROOT=${JSON.stringify(repoRoot)}`,
    `DRB_DIR=${JSON.stringify(drbDir)}`,
    `BENCH_OUT=${JSON.stringify(outDir)}`,
    `RUN_ID=${JSON.stringify(runIdSlug)}`,
    'N_PROC="${N_TOTAL_PROCESS:-2}"',
    '',
    '# If neither OPENROUTER_API_KEY nor OPENAI_API_KEY is set, fall back to internal LiteLLM judge for relative A/B comparison',
    'if [ -z "${OPENROUTER_API_KEY:-}" ] && [ -z "${OPENAI_API_KEY:-}" ]; then',
    '  echo "[judge] No official OPENROUTER_API_KEY / OPENAI_API_KEY set; falling back to local LiteLLM judge (internal relative comparison only)."',
    '  export LLM_BACKEND="openai"',
    '  export OPENAI_API_KEY="$("$REPO_ROOT/node_modules/.bin/pi" auth print-api-key --provider litellm)"',
    '  export OPENAI_BASE_URL="$(node -e \'console.log(JSON.parse(require("fs").readFileSync(require("os").homedir()+"/.pi/agent/models.json","utf8")).providers.litellm.baseUrl)\')"',
    '  export RACE_MODEL="${RACE_MODEL:-gpt-6.1-terra}"',
    '  export CLEAN_MODEL="${CLEAN_MODEL:-gpt-6.1-terra}"',
    '  export FACT_MODEL="${FACT_MODEL:-gpt-6.1-terra}"',
    '  export MAX_OUTPUT_TOKENS="${MAX_OUTPUT_TOKENS:-32768}"',
    'fi',
    '',
    'cd "$DRB_DIR"',
    'PY_BIN="python3"',
    'if [ -x "$DRB_DIR/.venv/bin/python" ]; then PY_BIN="$DRB_DIR/.venv/bin/python"; fi',
    'mkdir -p data/test_data/raw_data data/test_data/cleaned_data',
    '',
    'for ARM_FILE in "$BENCH_OUT"/raw/*.jsonl; do',
    '  [ -e "$ARM_FILE" ] || continue',
    '  ARM="$(basename "$ARM_FILE" .jsonl)"',
    '  TARGET_NAME="${RUN_ID}-${ARM}"',
    '  cp "$ARM_FILE" "data/test_data/raw_data/${TARGET_NAME}.jsonl"',
    '  if [ "${PREFILL_CLEANED_FROM_RAW:-0}" = "1" ]; then',
    '    cp "$ARM_FILE" "data/test_data/cleaned_data/${TARGET_NAME}.jsonl"',
    '  fi',
    '  mkdir -p "$BENCH_OUT/out/race/${ARM}" "$BENCH_OUT/out/fact/${ARM}"',
    '',
    '  LANG_FLAGS=()',
    '  HAS_ZH=$("$PY_BIN" -c "import json,sys; ids=[json.loads(l).get(\'id\',0) for l in open(sys.argv[1],encoding=\'utf-8\') if l.strip()]; print(1 if any(1<=i<=50 for i in ids) else 0)" "$ARM_FILE")',
    '  HAS_EN=$("$PY_BIN" -c "import json,sys; ids=[json.loads(l).get(\'id\',0) for l in open(sys.argv[1],encoding=\'utf-8\') if l.strip()]; print(1 if any(51<=i<=100 for i in ids) else 0)" "$ARM_FILE")',
    '  if [ "$HAS_ZH" = "1" ] && [ "$HAS_EN" = "0" ]; then LANG_FLAGS=(--only_zh); fi',
    '  if [ "$HAS_ZH" = "0" ] && [ "$HAS_EN" = "1" ]; then LANG_FLAGS=(--only_en); fi',
    '  echo "=== [RACE ${LANG_FLAGS[*]:-all_100}] Evaluating ${TARGET_NAME} -> $BENCH_OUT/out/race/${ARM} ==="',
    '  "$PY_BIN" -u deepresearch_bench_race.py "${TARGET_NAME}" \\',
    '    "${LANG_FLAGS[@]}" \\',
    '    --raw_data_dir data/test_data/raw_data \\',
    '    --query_file data/prompt_data/query.jsonl \\',
    '    --output_dir "$BENCH_OUT/out/race/${ARM}" \\',
    '    --max_workers "$N_PROC"',
    '',
    '  echo "=== [FACT Stage 1-2: Extract & Deduplicate] ${TARGET_NAME} ==="',
    '  "$PY_BIN" -u -m utils.extract --raw_data_path "data/test_data/raw_data/${TARGET_NAME}.jsonl" --output_path "$BENCH_OUT/out/fact/${ARM}/extracted.jsonl" --query_data_path data/prompt_data/query.jsonl --n_total_process "$N_PROC"',
    '  "$PY_BIN" -u -m utils.deduplicate --raw_data_path "$BENCH_OUT/out/fact/${ARM}/extracted.jsonl" --output_path "$BENCH_OUT/out/fact/${ARM}/deduplicated.jsonl" --query_data_path data/prompt_data/query.jsonl --n_total_process "$N_PROC"',
    '',
    '  if [ -n "${JINA_API_KEY:-}" ]; then',
    '    echo "=== [FACT Stage 3-5: Jina Scrape & Validate] ${TARGET_NAME} ==="',
    '    "$PY_BIN" -u -m utils.scrape --raw_data_path "$BENCH_OUT/out/fact/${ARM}/deduplicated.jsonl" --output_path "$BENCH_OUT/out/fact/${ARM}/scraped.jsonl" --n_total_process "$N_PROC"',
    '    "$PY_BIN" -u -m utils.validate --raw_data_path "$BENCH_OUT/out/fact/${ARM}/scraped.jsonl" --output_path "$BENCH_OUT/out/fact/${ARM}/validated.jsonl" --query_data_path data/prompt_data/query.jsonl --n_total_process "$N_PROC"',
    '    "$PY_BIN" -u -m utils.stat --input_path "$BENCH_OUT/out/fact/${ARM}/validated.jsonl" --output_path "$BENCH_OUT/out/fact/${ARM}/fact_result.txt"',
    '  else',
    '    echo "Skipping FACT Stage 3-5 (Jina web scrape & support check) for ${ARM}: set JINA_API_KEY to enable."',
    '  fi',
    'done',
    '',
    'cd "$REPO_ROOT"',
    `npx tsx scripts/bench/drb-zh.ts --out "$BENCH_OUT" --drb-dir "$DRB_DIR" --model ${JSON.stringify(model)} --report-only`,
  ].join('\n');
  await writeFile(join(outDir, 'run-official-eval.sh'), `${evalSh}\n`, { mode: 0o755 });
}

function loadExistingRawIds(rawJsonlPath: string): Set<number> {
  if (!existsSync(rawJsonlPath)) return new Set();
  const ids = new Set<number>();
  for (const line of readFileSync(rawJsonlPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as { id?: unknown };
      if (typeof obj.id === 'number') ids.add(obj.id);
    } catch {
      /* ignore */
    }
  }
  return ids;
}

async function restoreWarmTeamState(outDir: string): Promise<{ teamId: string | null; completedIds: Set<number>; statePath: string }> {
  const statePath = join(outDir, 'warm-team-state.json');
  if (existsSync(statePath)) {
    try {
      const parsed = JSON.parse(await readFile(statePath, 'utf8')) as Partial<WarmTeamStateFile>;
      if (typeof parsed.team_id === 'string' && parsed.team_id.trim()) {
        return {
          teamId: parsed.team_id,
          completedIds: new Set(Array.isArray(parsed.completed_task_ids) ? parsed.completed_task_ids.filter(n => typeof n === 'number') : []),
          statePath,
        };
      }
    } catch {
      /* fall through to meta scan */
    }
  }

  const warmRunsDir = join(outDir, 'runs', 'fanout-warm');
  const dirs = (await readdir(warmRunsDir, { withFileTypes: true }).catch(() => [])).filter(d => d.isDirectory());
  let teamId: string | null = null;
  const completedIds = new Set<number>();
  for (const d of dirs) {
    const mPath = join(warmRunsDir, d.name, 'meta.json');
    if (!existsSync(mPath)) continue;
    try {
      const m = JSON.parse(await readFile(mPath, 'utf8')) as { id?: unknown; team_id?: unknown };
      if (typeof m.team_id === 'string' && m.team_id.trim()) teamId = m.team_id;
      if (typeof m.id === 'number') completedIds.add(m.id);
    } catch {
      /* ignore */
    }
  }
  return { teamId, completedIds, statePath };
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const { provider, modelId } = splitModelSpec(opts.model);

  await mkdir(join(opts.outDir, 'raw'), { recursive: true });
  await mkdir(join(opts.outDir, 'runs'), { recursive: true });
  await mkdir(join(opts.outDir, 'audit'), { recursive: true });

  if (opts.reportOnly) {
    await rebuildAuditAndReport(opts.outDir, opts.drbDir, opts.model);
    console.log(`Rebuilt audit & report at ${join(opts.outDir, 'REPORT.md')}`);
    return;
  }

  const queryFile = join(opts.drbDir, 'data/prompt_data/query.jsonl');
  if (!existsSync(queryFile)) {
    throw new Error(
      `query.jsonl not found at ${queryFile}. Clone https://github.com/Ayanami0730/deep_research_bench.git or pass --drb-dir.`,
    );
  }

  if (!opts.skipPreflight) {
    const searchCfg = await resolveAnySearchConfig();
    const preflight = await executeAnySearchSingle('DeepResearch benchmark verification', {
      maxResults: 1,
      includeContent: false,
      config: searchCfg,
    });
    if (preflight.results.length === 0) {
      throw new Error('AnySearch preflight returned 0 results; check ~/.pi/agent/web-search.json before running DRB');
    }
    console.log(
      `[preflight] AnySearch OK (${searchCfg.apiUrl}, keyPresent=${Boolean(searchCfg.apiKey)}, keyPool=${searchCfg.apiKeys.length})`,
    );
  }

  const allQueries = readFileSync(queryFile, 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => JSON.parse(l) as DrbQueryItem);

  let selectedTasks = buildCurriculumOrder(allQueries, opts);
  if (opts.limit !== null) {
    selectedTasks = selectedTasks.slice(0, opts.limit);
  }
  if (selectedTasks.length === 0) {
    throw new Error(`No matching tasks (lang=${opts.lang}) selected from query.jsonl`);
  }

  const armTasksMap: Record<ConcreteArm, DrbQueryItem[]> = {
    'fanout-warm': [],
    fanout: [],
    'pi-single': [],
  };

  let arms: ConcreteArm[];
  if (opts.arm === 'warm-probe') {
    arms = ['fanout-warm', 'pi-single', 'fanout'];
    armTasksMap['fanout-warm'] = selectedTasks;
    armTasksMap['pi-single'] = selectedTasks;
    if (opts.probeIds && opts.probeIds.length > 0) {
      const probeSet = new Set(opts.probeIds);
      armTasksMap.fanout = selectedTasks.filter(t => probeSet.has(t.id));
    } else if (selectedTasks.length >= 2) {
      const tailCount = Math.max(1, Math.min(3, Math.ceil(selectedTasks.length * 0.3)));
      armTasksMap.fanout = selectedTasks.slice(-tailCount);
    } else {
      armTasksMap.fanout = selectedTasks;
    }
  } else if (opts.arm === 'both') {
    arms = ['fanout-warm', 'pi-single'];
    armTasksMap['fanout-warm'] = selectedTasks;
    armTasksMap['pi-single'] = selectedTasks;
  } else if (opts.arm === 'cold-both') {
    arms = ['fanout', 'pi-single'];
    armTasksMap.fanout = selectedTasks;
    armTasksMap['pi-single'] = selectedTasks;
  } else {
    arms = [opts.arm];
    armTasksMap[opts.arm] = selectedTasks;
  }

  const needsHarnessStack = arms.some(a => a === 'fanout' || a === 'fanout-warm');

  let managedStack: ManagedStack | null = null;
  let dbPool: pg.Pool | null = null;
  let caffeinateChild: ChildProcess | null = null;
  const runSlug = basename(opts.outDir).replace(/[^a-zA-Z0-9_-]/g, '-');
  const effectiveSchema = opts.schema ?? (opts.spawnStack ? sanitizeSchemaSlug(runSlug) : 'harness');

  // Prevent macOS idle/system sleep during multi-hour runs so Worker lease heartbeats never stall.
  if (process.platform === 'darwin' && process.env.DRB_NO_CAFFEINATE !== '1') {
    try {
      caffeinateChild = spawn('caffeinate', ['-dims', '-w', String(process.pid)], {
        stdio: 'ignore',
        detached: false,
      });
      caffeinateChild.unref();
      console.log(`[drb] macOS sleep guard enabled via caffeinate -dims -w ${process.pid}`);
    } catch {
      caffeinateChild = null;
    }
  }

  const cleanup = async () => {
    if (caffeinateChild && !caffeinateChild.killed) {
      try {
        caffeinateChild.kill('SIGTERM');
      } catch {
        // ignore
      }
      caffeinateChild = null;
    }
    await dbPool?.end().catch(() => {});
    await managedStack?.stop().catch(() => {});
  };
  process.once('SIGINT', () => {
    void cleanup().then(() => process.exit(130));
  });
  process.once('SIGTERM', () => {
    void cleanup().then(() => process.exit(143));
  });

  try {
    if (needsHarnessStack && opts.spawnStack) {
      managedStack = await startIsolatedBenchmarkStack({
        dbUrl: opts.db,
        schema: effectiveSchema,
        outDir: opts.outDir,
        provider,
        modelId,
        harnessCount: opts.harnessReplicas,
        workerCount: opts.workers,
        userToken: opts.token,
        blankReserve: opts.blankReserve,
      });
    }

    if (needsHarnessStack) {
      dbPool = new pg.Pool({ connectionString: opts.db, max: 4 });
    }

    const activeApiUrl = managedStack?.apiUrl ?? opts.api;
    const timeoutMs = opts.timeoutMin * 60_000;

    console.log(
      `[drb] Mode=${opts.arm} | lang=${opts.lang} | warm/main=[${selectedTasks.map(t => t.id).join(', ')}] | cold_probes=[${armTasksMap.fanout.map(t => t.id).join(', ')}] | repeat=${opts.repeat} | model=${opts.model}`,
    );

    for (const arm of arms) {
      const armTasks = armTasksMap[arm];
      if (armTasks.length === 0) continue;

      const restoredWarm =
        arm === 'fanout-warm'
          ? await restoreWarmTeamState(opts.outDir)
          : { teamId: null, completedIds: new Set<number>(), statePath: join(opts.outDir, 'warm-team-state.json') };
      const warmTeamIdRef = { current: opts.force ? null : restoredWarm.teamId };
      if (arm === 'fanout-warm' && warmTeamIdRef.current) {
        console.log(
          `[fanout-warm] Resuming persistent team ${warmTeamIdRef.current} (already completed tasks: [${[...restoredWarm.completedIds].join(', ')}])`,
        );
      }

      for (let rep = 1; rep <= opts.repeat; rep++) {
        const armKey = opts.repeat > 1 ? `${arm}-rep${rep}` : arm;
        const rawJsonlPath = join(opts.outDir, 'raw', `${armKey}.jsonl`);
        const completedIds = opts.force ? new Set<number>() : loadExistingRawIds(rawJsonlPath);

        for (let idx = 0; idx < armTasks.length; idx++) {
          const task = armTasks[idx]!;
          const orderIndex = idx + 1;
          if (completedIds.has(task.id)) {
            console.log(`[${armKey}#${task.id}] Already present in ${basename(rawJsonlPath)}, skipping (use --force to re-run)`);
            continue;
          }

          const taskOutDir = join(opts.outDir, 'runs', armKey, String(task.id));
          await mkdir(taskOutDir, { recursive: true });
          if (!opts.skipPreflight) {
            const liveSearchCfg = await resolveAnySearchConfig();
            await executeAnySearchSingle(`DRB quota check ${task.id}`, {
              maxResults: 1,
              includeContent: false,
              config: liveSearchCfg,
            });
          }
          console.log(
            `\n=== [${armKey}#${task.id} (${orderIndex}/${armTasks.length})] Topic: ${task.topic ?? 'N/A'} | Prompt: ${task.prompt.slice(0, 60)}… ===`,
          );

          const result =
            arm === 'pi-single'
              ? await runArmPiSingleTask({
                  task,
                  rep,
                  provider,
                  modelId,
                  timeoutMs,
                  taskOutDir,
                })
              : await runArmFanoutTask({
                  arm,
                  orderIndex,
                  task,
                  rep,
                  runSlug,
                  apiUrl: activeApiUrl,
                  token: opts.token,
                  timeoutMs,
                  taskOutDir,
                  warmTeamIdRef,
                  warmCompletedIds: restoredWarm.completedIds,
                  warmStatePath: restoredWarm.statePath,
                  blankReserve: opts.blankReserve,
                  maxCoreRoster: opts.maxCoreRoster,
                  dbPool,
                  dbSchema: effectiveSchema,
                });

          // CRITICAL: Keep `id` (number) and `prompt` (exact string) byte-for-byte identical to query.jsonl!
          const rawRecord = {
            id: task.id,
            prompt: task.prompt,
            article: result.article,
          };
          await appendFile(rawJsonlPath, `${JSON.stringify(rawRecord)}\n`, 'utf8');

          const drbRawDir = join(opts.drbDir, 'data/test_data/raw_data');
          if (existsSync(drbRawDir)) {
            await copyFile(rawJsonlPath, join(drbRawDir, `${runSlug}-${armKey}.jsonl`)).catch(() => {});
          }

          const l2Quick = scanDocumentStrict(result.article);
          console.log(
            `[${armKey}#${task.id}] Done in ${(Number(result.meta.wall_clock_ms) / 1000).toFixed(1)}s | chars=${l2Quick.chars} | inlineLinks=${l2Quick.citations.inlineMarkdownLinks} | uniqueUrls=${l2Quick.citations.uniqueHttpUrls} | L2_leaks=${l2Quick.totalHits}`,
          );

          await rebuildAuditAndReport(opts.outDir, opts.drbDir, opts.model);
        }
      }
    }

    await rebuildAuditAndReport(opts.outDir, opts.drbDir, opts.model);
    console.log(`\n[drb-zh] Completed! Summary report written to: ${join(opts.outDir, 'REPORT.md')}`);
    console.log(`[drb-zh] Official RACE/FACT evaluation script ready at: ${join(opts.outDir, 'run-official-eval.sh')}`);
  } finally {
    await cleanup();
  }
}

await main();
