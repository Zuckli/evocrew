/**
 * WBS-1.6 unified acceptance runner core.
 *
 * Three outcome semantics, strictly separated:
 * - passed    → exit 0
 * - failed    → exit 1
 * - unverified (missing prerequisite/configuration) → exit 2, never counted as a pass
 *
 * Every run writes an evidence bundle `‹evidence-dir›/‹run_id›/` with manifest.json,
 * summary.json, one `scenario-‹ACT-xx›.json` per scenario and a masked log tail for anything that
 * did not pass. No credential value is ever written: all serialized payloads go through
 * `maskSecrets` and a `selfCheckMasking` pass records the result in the manifest.
 */
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { arch, platform, release } from 'node:os';
import { join, resolve } from 'node:path';
import { GATE_RANK, type ExecResult, type Gate, type ScenarioContext, type ScenarioDefinition, type ScenarioOutcome, type Status } from './registry.js';

export type ExitCode = 0 | 1 | 2;

export interface RunOptions {
  scenarios: ScenarioDefinition[];
  evidenceDir: string;
  scenarioIds?: string[];
  gate?: Gate;
  runId?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  exec?: (argv: string[], options?: { cwd?: string; timeoutMs?: number }) => Promise<ExecResult>;
  log?: (line: string) => void;
  now?: () => Date;
  planSource?: string;
  git?: { commit: string; branch: string; dirty: boolean };
  logTailLines?: number;
}

export interface ScenarioReport {
  id: string;
  title: string;
  requirement: string;
  gate: Gate;
  command: string;
  status: Status;
  duration_ms: number;
  exit_code: number | null;
  reason: string | null;
  evidence: string;
  steps: { step: string; at_ms: number; detail: Record<string, unknown> }[];
  assertions: { assertion: string; ok: boolean; detail: Record<string, unknown> }[];
  data: Record<string, unknown>;
}

export interface Summary {
  schema: 'acceptance-summary/1';
  run_id: string;
  gate: Gate | 'all';
  started_at: string;
  finished_at: string;
  duration_ms: number;
  overall_status: Status;
  exit_code: ExitCode;
  release_blocked: boolean;
  blocking_scenarios: string[];
  counts: { total: number; passed: number; failed: number; unverified: number };
  scenarios: Omit<ScenarioReport, 'steps' | 'assertions' | 'evidence' | 'data'>[];
  evidence_dir: string;
}

export interface RunReport {
  runId: string;
  runDir: string;
  gate: Gate | 'all';
  status: Status;
  exitCode: ExitCode;
  releaseBlocked: boolean;
  blocking: string[];
  summary: Summary;
  scenarios: ScenarioReport[];
}

const SECRET_ENV_KEY = /(^|_)(API_?KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)(_|$)/i;
const HEADER_SECRET_KEYS = new Set(['authorization', 'x-api-key', 'x-auth-token', 'cookie']);

export function isSecretEnvKey(key: string): boolean {
  const lower = key.toLowerCase();
  return HEADER_SECRET_KEYS.has(lower) || SECRET_ENV_KEY.test(key);
}

/** Values that must never appear in an evidence bundle. Only values, never names, are collected. */
export function collectSecrets(env: NodeJS.ProcessEnv): string[] {
  const secrets = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && value.length >= 4 && isSecretEnvKey(key)) secrets.add(value);
  }
  return [...secrets];
}

const MASK = '[REDACTED]';

/** Redact known secret values plus common credential shapes (headers, query params, JSON fields). */
export function maskSecrets(text: string, secrets: string[]): string {
  let out = text;
  const ordered = [...secrets].filter(secret => secret.length >= 4).sort((a, b) => b.length - a.length);
  for (const secret of ordered) out = out.split(secret).join(MASK);
  out = out.replace(/(x-api-key\s*[:=]\s*["']?)([^\s"',}]+)/gi, `$1${MASK}`);
  out = out.replace(/(authorization\s*[:=]\s*(?:bearer|basic|token)\s+)([^\s"',}]+)/gi, `$1${MASK}`);
  out = out.replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|secret|password|passwd|credential)s?\s*["']?\s*[:=]\s*["']?)([^\s"',}]+)/gi, `$1${MASK}`);
  out = out.replace(/([?&](?:access_token|refresh_token|id_token|token|api_key|apikey|key)=)([^&\s]+)/gi, `$1${MASK}`);
  out = out.replace(/sk-[A-Za-z0-9_-]{8,}/g, `sk-${MASK}`);
  return out;
}

const LEAK_PATTERNS: { name: string; pattern: RegExp }[] = [
  { name: 'x-api-key', pattern: /x-api-key\s*[:=]\s*["']?(?!\[REDACTED\])[^\s"',}]+/i },
  { name: 'authorization', pattern: /authorization\s*[:=]\s*(?:bearer|basic|token)\s+(?!\[REDACTED\])[^\s"',}]+/i },
  { name: 'credential-field', pattern: /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|secret|password|passwd)s?\s*["']?\s*[:=]\s*["']?(?!\[REDACTED\])[^\s"',}]+/i },
  { name: 'sk-prefix', pattern: /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{8,}/ },
];

export interface MaskCheck {
  ok: boolean;
  checked: true;
  rules: string[];
  secrets_scanned: number;
  leaks: string[];
}

/** Mask first, then prove nothing credential-shaped survived. Used on every serialized artifact. */
export function selfCheckMasking(text: string, secrets: string[]): MaskCheck {
  const masked = maskSecrets(text, secrets);
  const leaks: string[] = [];
  for (const secret of secrets) if (secret.length >= 4 && masked.includes(secret)) leaks.push('literal-secret');
  for (const { name, pattern } of LEAK_PATTERNS) if (pattern.test(masked)) leaks.push(name);
  return {
    ok: leaks.length === 0,
    checked: true,
    rules: [...LEAK_PATTERNS.map(item => item.name), 'literal-secret'],
    secrets_scanned: secrets.length,
    leaks: [...new Set(leaks)],
  };
}

export function computeExitCode(statuses: Status[]): ExitCode {
  if (statuses.includes('failed')) return 1;
  if (statuses.includes('unverified')) return 2;
  return 0;
}

export function overallStatus(statuses: Status[]): Status {
  if (statuses.includes('failed')) return 'failed';
  if (statuses.includes('unverified')) return 'unverified';
  return 'passed';
}

export interface ScenarioFilter {
  ids?: string[];
  gate?: Gate;
}

/** `--gate P1` is a threshold: it includes P0 and P1 (stricter or equal). */
export function filterScenarios(scenarios: ScenarioDefinition[], filter: ScenarioFilter = {}): ScenarioDefinition[] {
  const ids = filter.ids ?? [];
  const selectedById = ids.length === 0 || ids.includes('all') ? scenarios : scenarios.filter(scenario => ids.includes(scenario.id));
  if (filter.gate === undefined) return selectedById;
  const rank = GATE_RANK[filter.gate];
  return selectedById.filter(scenario => GATE_RANK[scenario.gate] <= rank);
}

/** Default executor: no shell, bounded buffer, timeout mapped to a failure exit code. */
export function createProcessExecutor(runCwd: string, env: NodeJS.ProcessEnv): (argv: string[], options?: { cwd?: string; timeoutMs?: number }) => Promise<ExecResult> {
  return async (argv, options = {}) => {
    const [command, ...args] = argv;
    if (command === undefined) throw new Error('empty command argv');
    const started = Date.now();
    const child = spawnSync(command, args, {
      cwd: options.cwd ?? runCwd,
      env,
      encoding: 'utf8',
      timeout: options.timeoutMs ?? 20 * 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const durationMs = Date.now() - started;
    const timedOut = child.error !== undefined && (child.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
    const exitCode = child.status ?? (timedOut ? 124 : 1);
    const stderr = [child.stderr ?? '', child.error === undefined ? '' : `${child.error.message}\n`].join('');
    return { exitCode, stdout: child.stdout ?? '', stderr, durationMs };
  };
}

function tail(text: string, lines: number): string {
  if (text.length === 0) return '';
  return text.trimEnd().split('\n').slice(-lines).join('\n');
}

function defaultRunId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${stamp}-${suffix}`;
}

function readGit(cwd: string): { commit: string; branch: string; dirty: boolean } {
  const run = (args: string[]): string => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    return result.status === 0 ? (result.stdout ?? '').trim() : '';
  };
  return {
    commit: run(['rev-parse', 'HEAD']) || 'unknown',
    branch: run(['rev-parse', '--abbrev-ref', 'HEAD']) || 'unknown',
    dirty: (run(['status', '--porcelain'])).length > 0,
  };
}

async function executeScenario(scenario: ScenarioDefinition, options: {
  runId: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  exec: (argv: string[], o?: { cwd?: string; timeoutMs?: number }) => Promise<ExecResult>;
}): Promise<ScenarioOutcome> {
  const missing = scenario.missingPrerequisites?.(options.env) ?? [];
  if (missing.length > 0) {
    return {
      status: 'unverified',
      reason: `missing prerequisite: ${missing.join(', ')}`,
      steps: [{ step: 'prerequisite', at_ms: 0, detail: { missing } }],
      assertions: [{ assertion: 'prerequisite_present', ok: false, detail: { missing } }],
    };
  }
  const ctx: ScenarioContext = { runId: options.runId, cwd: options.cwd, env: options.env, exec: options.exec };
  const started = Date.now();
  try {
    const outcome = await scenario.execute(ctx);
    if (outcome.durationMs === undefined) outcome.durationMs = Date.now() - started;
    return outcome;
  } catch (error) {
    return {
      status: 'failed',
      reason: error instanceof Error ? error.message : String(error),
      steps: [{ step: 'execute', at_ms: Date.now() - started, detail: { error: 'threw' } }],
      assertions: [{ assertion: 'executor_returned', ok: false, detail: { threw: true } }],
      durationMs: Date.now() - started,
    };
  }
}

function table(rows: ScenarioReport[], log: (line: string) => void): void {
  const header = ['SCENARIO', 'GATE', 'STATUS', 'TIME', 'EVIDENCE'];
  const data = rows.map(row => [row.id, row.gate, row.status, `${(row.duration_ms / 1000).toFixed(1)}s`, row.evidence]);
  const widths = header.map((cell, index) => Math.max(cell.length, ...data.map(line => line[index]!.length)));
  const format = (cells: string[]): string => cells.map((cell, index) => cell.padEnd(widths[index]!)).join('  ').trimEnd();
  log(format(header));
  log(widths.map(width => '-'.repeat(width)).join('  '));
  for (const line of data) log(format(line));
}

export async function runAcceptance(options: RunOptions): Promise<RunReport> {
  const log = options.log ?? ((line: string) => console.log(line));
  const clock = options.now ?? (() => new Date());
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const gate = options.gate;
  const selected = filterScenarios(options.scenarios, {
    ...(options.scenarioIds === undefined ? {} : { ids: options.scenarioIds }),
    ...(gate === undefined ? {} : { gate }),
  });
  const startedAt = clock();
  const runId = options.runId ?? defaultRunId(startedAt);
  const runDir = resolve(options.evidenceDir, runId);
  await mkdir(runDir, { recursive: true });
  const secrets = collectSecrets(env);
  const exec = options.exec ?? createProcessExecutor(cwd, env);
  const lines = options.logTailLines ?? 200;

  const reports: ScenarioReport[] = [];
  const artifacts: { name: string; payload: unknown }[] = [];
  const logs: { name: string; text: string }[] = [];

  for (const scenario of selected) {
    log(`[acceptance] ${scenario.id} (${scenario.gate}) → ${scenario.command}`);
    const outcome = await executeScenario(scenario, { runId, cwd, env, exec });
    const fileName = `scenario-${scenario.id}.json`;
    const report: ScenarioReport = {
      id: scenario.id,
      title: scenario.title,
      requirement: scenario.requirement,
      gate: scenario.gate,
      command: scenario.command,
      status: outcome.status,
      duration_ms: outcome.durationMs ?? 0,
      exit_code: outcome.exitCode ?? null,
      reason: outcome.reason ?? null,
      evidence: join(runDir, fileName),
      steps: outcome.steps ?? [],
      assertions: outcome.assertions ?? [],
      data: outcome.data ?? {},
    };
    reports.push(report);
    if (outcome.status !== 'passed') {
      const text = [`# ${scenario.id} ${scenario.title} — ${outcome.status}`, `# reason: ${outcome.reason ?? 'n/a'}`, '', '## stdout (tail)', tail(outcome.stdout ?? '', lines), '', '## stderr (tail)', tail(outcome.stderr ?? '', lines), ''].join('\n');
      logs.push({ name: `scenario-${scenario.id}.log`, text });
    }
    artifacts.push({ name: fileName, payload: { schema: 'acceptance-scenario/1', run_id: runId, ...report } });
  }

  const statuses = reports.map(report => report.status);
  const status = overallStatus(statuses);
  const exitCode = computeExitCode(statuses);
  const blocking = selected
    .map((scenario, index) => ({ scenario, report: reports[index]! }))
    .filter(entry => entry.report.status !== 'passed')
    .map(entry => entry.scenario.id);
  const finishedAt = clock();
  const counts = {
    total: reports.length,
    passed: statuses.filter(item => item === 'passed').length,
    failed: statuses.filter(item => item === 'failed').length,
    unverified: statuses.filter(item => item === 'unverified').length,
  };

  const summary: Summary = {
    schema: 'acceptance-summary/1',
    run_id: runId,
    gate: gate ?? 'all',
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    duration_ms: finishedAt.getTime() - startedAt.getTime(),
    overall_status: status,
    exit_code: exitCode,
    release_blocked: status !== 'passed',
    blocking_scenarios: blocking,
    counts,
    scenarios: reports.map(report => ({
      id: report.id,
      title: report.title,
      requirement: report.requirement,
      gate: report.gate,
      command: report.command,
      status: report.status,
      duration_ms: report.duration_ms,
      exit_code: report.exit_code,
      reason: report.reason,
    })),
    evidence_dir: runDir,
  };

  const git = options.git ?? readGit(cwd);
  const manifest = {
    schema: 'acceptance-manifest/1',
    run_id: runId,
    started_at: summary.started_at,
    finished_at: summary.finished_at,
    duration_ms: summary.duration_ms,
    gate: summary.gate,
    selection: {
      requested_scenarios: options.scenarioIds ?? ['all'],
      executed_scenarios: selected.map(scenario => scenario.id),
      plan_source: options.planSource ?? 'builtin',
    },
    environment: {
      cwd,
      node: process.version,
      platform: `${platform()} ${release()} ${arch()}`,
      configured: {
        superagent_model: Boolean(env['SUPERAGENT_MODEL_PROVIDER'] && env['SUPERAGENT_MODEL_ID']),
        leader_model: Boolean(env['PI_MODEL_PROVIDER'] && env['PI_MODEL_ID']),
        plane: Boolean(env['PLANE_BASE_URL'] && env['PLANE_WORKSPACE_SLUG'] && (env['PLANE_API_KEY'] || env['PLANE_API_KEY_FILE'])),
        plane_fork_dir: env['ACCEPTANCE_PLANE_FORK_DIR'] ?? null,
      },
    },
    git,
    actor: {
      identity: env['ACCEPTANCE_ACTOR'] ?? 'local-operator',
      elevation: 'not-elevated',
      permissions_prerequisites: {
        'ACT-04': 'writable local PostgreSQL test database (TEST_DATABASE_URL or default harness_test)',
        'ACT-05': 'Plane API token scoped to a disposable probe project; write probe cleans up after itself',
        'ACT-06': 'plane-fork checkout with a working e2e:harness script',
      },
    },
    commands: reports.map(report => ({
      scenario: report.id,
      command: report.command,
      exit_code: report.exit_code,
      status: report.status,
      duration_ms: report.duration_ms,
    })),
    masking: { checked: true, rules: [] as string[], secrets_scanned: secrets.length, leaks: [] as string[] },
  };

  // Serialize → mask → self-check, so no credential value can reach disk even via a wrapper script.
  const serialized = [...artifacts.map(item => JSON.stringify(item.payload, null, 2)), JSON.stringify(summary, null, 2), JSON.stringify(manifest, null, 2), ...logs.map(item => item.text)];
  const check = selfCheckMasking(serialized.join('\n'), secrets);
  manifest.masking = { checked: true, rules: check.rules, secrets_scanned: check.secrets_scanned, leaks: check.leaks };
  let finalStatus = status;
  let finalExitCode = exitCode;
  let finalBlocking = blocking;
  if (!check.ok) {
    // A leak invalidates the evidence bundle: the run can never be reported as passed.
    log(`[acceptance] MASKING SELF-CHECK FAILED: ${check.leaks.join(', ')}`);
    manifest.masking.rules = [...manifest.masking.rules, 'self-check-failed'];
    finalStatus = 'failed';
    finalExitCode = 1;
    finalBlocking = [...blocking, 'masking-self-check'];
    summary.overall_status = finalStatus;
    summary.exit_code = finalExitCode;
    summary.release_blocked = true;
    summary.blocking_scenarios = finalBlocking;
  }

  for (const artifact of artifacts) {
    await writeFile(join(runDir, artifact.name), maskSecrets(JSON.stringify(artifact.payload, null, 2), secrets) + '\n', 'utf8');
  }
  for (const logFile of logs) {
    await writeFile(join(runDir, logFile.name), maskSecrets(logFile.text, secrets), 'utf8');
  }
  await writeFile(join(runDir, 'summary.json'), maskSecrets(JSON.stringify(summary, null, 2), secrets) + '\n', 'utf8');
  await writeFile(join(runDir, 'manifest.json'), maskSecrets(JSON.stringify(manifest, null, 2), secrets) + '\n', 'utf8');

  table(reports, log);
  log(`[acceptance] run ${runId} → ${finalStatus} (exit ${finalExitCode}); evidence: ${runDir}`);
  if (gate !== undefined && finalExitCode !== 0) log(`[acceptance] gate ${gate} release blocked by: ${finalBlocking.join(', ')}`);

  return { runId, runDir, gate: gate ?? 'all', status: finalStatus, exitCode: finalExitCode, releaseBlocked: finalStatus !== 'passed', blocking: finalBlocking, summary, scenarios: reports };
}