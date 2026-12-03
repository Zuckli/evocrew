/**
 * WBS-1.6 acceptance scenario registry.
 *
 * The registry is the single source of truth for ACT-01…ACT-06: id, gate, requirement,
 * prerequisite detector and executor. `PLAN/ACCEPTANCE.md` (when present) only overrides the
 * human-readable title/requirement; the executable contract stays here so a plan edit can never
 * silently change what a scenario actually runs.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export type Gate = 'P0' | 'P1' | 'P2';
export type Status = 'passed' | 'failed' | 'unverified';

/** Lower rank = stricter gate. `--gate P1` includes P0 and P1. */
export const GATE_RANK: Record<Gate, number> = { P0: 0, P1: 1, P2: 2 };

export interface Step {
  step: string;
  at_ms: number;
  detail: Record<string, unknown>;
}

export interface Assertion {
  assertion: string;
  ok: boolean;
  detail: Record<string, unknown>;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface ScenarioContext {
  runId: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  exec: (argv: string[], options?: { cwd?: string; timeoutMs?: number }) => Promise<ExecResult>;
}

export interface ScenarioOutcome {
  status: Status;
  exitCode?: number;
  reason?: string;
  steps?: Step[];
  assertions?: Assertion[];
  data?: Record<string, unknown>;
  stdout?: string;
  stderr?: string;
  durationMs?: number;
}

export interface ScenarioDefinition {
  id: string;
  title: string;
  requirement: string;
  gate: Gate;
  /** Human-readable command shown in the summary table. */
  command: string;
  /** Env vars/conditions that must exist before the scenario can be verified at all. */
  missingPrerequisites?: (env: NodeJS.ProcessEnv) => string[];
  execute: (ctx: ScenarioContext) => Promise<ScenarioOutcome>;
}

/** Uniform exit-code semantics shared by every wrapper script: 0 pass, 2 unverified, else fail. */
export function statusFromExitCode(exitCode: number): Status {
  if (exitCode === 0) return 'passed';
  if (exitCode === 2) return 'unverified';
  return 'failed';
}

const now = (): number => Date.now();

/** Wrap a command spec into an executor that records argv/exit code as steps + assertions. */
function commandExecutor(
  argv: string[] | ((env: NodeJS.ProcessEnv, cwd: string) => string[] | { unverified: string }),
  options: { cwd?: string; timeoutMs?: number } = {},
): ScenarioDefinition['execute'] {
  return async (ctx): Promise<ScenarioOutcome> => {
    const started = now();
    const resolved = typeof argv === 'function' ? argv(ctx.env, ctx.cwd) : argv;
    if (!Array.isArray(resolved)) {
      return {
        status: 'unverified',
        reason: resolved.unverified,
        steps: [{ step: 'prerequisite', at_ms: 0, detail: { reason: resolved.unverified } }],
      };
    }
    const display = resolved.join(' ');
    const result = await ctx.exec(resolved, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
    const status = statusFromExitCode(result.exitCode);
    const steps: Step[] = [
      { step: 'command', at_ms: 0, detail: { argv: display, cwd: options.cwd ?? ctx.cwd } },
      { step: 'completed', at_ms: now() - started, detail: { exit_code: result.exitCode, status } },
    ];
    const assertions: Assertion[] = [
      {
        assertion: 'exit_code_semantics',
        ok: result.exitCode === 0 || result.exitCode === 2 || result.exitCode === 1,
        detail: { exit_code: result.exitCode, mapped_status: status },
      },
    ];
    const data: Record<string, unknown> = {};
    const parsed = extractJsonObject(result.stdout);
    if (parsed !== null) {
      data['reported'] = parsed;
      if (typeof parsed['member_engine'] === 'string') data['member_engine'] = parsed['member_engine'];
      if (typeof parsed['real_model'] === 'boolean') data['real_model'] = parsed['real_model'];
      if (typeof parsed['status'] === 'string') data['reported_status'] = parsed['status'];
      if (typeof parsed['reason'] === 'string') data['reported_reason'] = parsed['reason'];
    }
    const reason = extractReason(result.stderr) ?? extractReason(result.stdout);
    return {
      status,
      exitCode: result.exitCode,
      ...(reason === null ? {} : { reason }),
      steps,
      assertions,
      data,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: result.durationMs,
    };
  };
}

/** Pick the last top-level JSON object printed by a wrapper script. */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  const candidates = [trimmed, ...trimmed.split(/\n(?=\{)/).reverse()];
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // try the next candidate
    }
  }
  const lines = trimmed.split('\n').reverse();
  for (const line of lines) {
    const start = line.indexOf('{');
    const end = line.lastIndexOf('}');
    if (start < 0 || end <= start) continue;
    try {
      const parsed: unknown = JSON.parse(line.slice(start, end + 1));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // keep scanning
    }
  }
  return null;
}

function extractReason(text: string): string | null {
  const parsed = extractJsonObject(text);
  if (parsed !== null && typeof parsed['reason'] === 'string') return parsed['reason'];
  if (parsed !== null && typeof parsed['error'] === 'string') return parsed['error'];
  return null;
}

const npm = (script: string, args: readonly string[] = []): string[] => ['npm', 'run', script, ...(args.length ? ['--', ...args] : [])];

const modelConfigured = (env: NodeJS.ProcessEnv, providerKey: string, modelKey: string): string[] => {
  const missing: string[] = [];
  if (!env[providerKey]) missing.push(providerKey);
  if (!env[modelKey]) missing.push(modelKey);
  return missing;
};

function buildScenarios(): ScenarioDefinition[] {
  const act01: ScenarioDefinition = {
    id: 'ACT-01',
    title: '单元/集成基线',
    requirement: 'strict typecheck、生产构建与全量测试通过（npm run verify）',
    gate: 'P0',
    command: 'npm run verify',
    execute: commandExecutor(npm('verify'), { timeoutMs: 20 * 60_000 }),
  };

  const act02: ScenarioDefinition = {
    id: 'ACT-02',
    title: 'Superagent 真模型决策',
    requirement: '真实模型经 Pi 引擎调用 propose_decision，理由为中文且不照抄规则模板',
    gate: 'P1',
    command: 'npm run smoke:superagent',
    missingPrerequisites: env => modelConfigured(env, 'SUPERAGENT_MODEL_PROVIDER', 'SUPERAGENT_MODEL_ID'),
    execute: commandExecutor(npm('smoke:superagent'), { timeoutMs: 10 * 60_000 }),
  };

  const act03: ScenarioDefinition = {
    id: 'ACT-03',
    title: 'Leader 真模型规划 + 角色边界',
    requirement: 'leader_decision 只调用 propose_plan，宿主重校验后落库，且从不调用 propose_operation',
    gate: 'P1',
    command: 'npm run smoke:leader-plan',
    missingPrerequisites: env => modelConfigured(env, 'PI_MODEL_PROVIDER', 'PI_MODEL_ID'),
    execute: commandExecutor(npm('smoke:leader-plan'), { timeoutMs: 10 * 60_000 }),
  };

  const act04: ScenarioDefinition = {
    id: 'ACT-04',
    title: '规划→派发→执行→复核闭环',
    requirement: '真实 PG + HTTP 下完成 plan→dispatch→member settle→leader review→accepted，并记录 member_engine',
    gate: 'P0',
    command: 'npm run e2e:closure',
    missingPrerequisites: env => {
      const requested = (env['MEMBER_ENGINE'] ?? '').trim().toLowerCase();
      if (requested !== '' && requested !== 'pi' && requested !== 'fixture') return [`MEMBER_ENGINE=${requested} is not pi|fixture`];
      return [];
    },
    execute: commandExecutor(npm('e2e:closure'), { timeoutMs: 20 * 60_000 }),
  };

  const act05: ScenarioDefinition = {
    id: 'ACT-05',
    title: 'Plane 能力与受保护写',
    requirement: 'Plane 必需能力探测可用，写探测仅限专用 probe 项目且清理完成',
    gate: 'P0',
    command: 'npm run plane:probe',
    missingPrerequisites: env => {
      const missing: string[] = [];
      if (!env['PLANE_BASE_URL']) missing.push('PLANE_BASE_URL');
      if (!env['PLANE_WORKSPACE_SLUG']) missing.push('PLANE_WORKSPACE_SLUG');
      if (!env['PLANE_API_KEY'] && !env['PLANE_API_KEY_FILE']) missing.push('PLANE_API_KEY|PLANE_API_KEY_FILE');
      return missing;
    },
    execute: commandExecutor(npm('plane:probe'), { timeoutMs: 10 * 60_000 }),
  };

  const act06: ScenarioDefinition = {
    id: 'ACT-06',
    title: 'UI 夹具与关键交互',
    requirement: 'plane-fork 的 e2e:harness 关键交互夹具通过（路径由 ACCEPTANCE_PLANE_FORK_DIR 配置）',
    gate: 'P2',
    command: 'plane-fork: npm run e2e:harness',
    execute: commandExecutor((env, cwd) => {
      const dir = env['ACCEPTANCE_PLANE_FORK_DIR'] ?? resolve(cwd, '..', 'plane-fork');
      if (!existsSync(join(dir, 'package.json'))) {
        return { unverified: `plane-fork harness not found at ${dir}; set ACCEPTANCE_PLANE_FORK_DIR` };
      }
      const npmBin = env['ACCEPTANCE_NPM_BIN'] ?? 'npm';
      return [npmBin, '--prefix', dir, 'run', 'e2e:harness'];
    }, { timeoutMs: 20 * 60_000 }),
  };

  const act07: ScenarioDefinition = {
    id: 'ACT-07',
    title: 'Plane 真实写通与清理',
    requirement: '在授权的 workspace 内创建 harness_probe_ 前缀项目与 issue，写后回读确认，并全部删除无残留',
    gate: 'P1',
    command: 'npm run plane:write-e2e -- --apply',
    missingPrerequisites: env => {
      const missing: string[] = [];
      if (env['PLANE_WRITE_OPT_IN'] !== '1') missing.push('PLANE_WRITE_OPT_IN=1');
      if (!env['PLANE_WRITE_WORKSPACE']) missing.push('PLANE_WRITE_WORKSPACE');
      if (!env['PLANE_BASE_URL']) missing.push('PLANE_BASE_URL');
      if (!env['PLANE_API_KEY'] && !env['PLANE_API_KEY_FILE']) missing.push('PLANE_API_KEY|PLANE_API_KEY_FILE');
      return missing;
    },
    execute: commandExecutor(npm('plane:write-e2e', ['--apply']), { timeoutMs: 10 * 60_000 }),
  };

  return [act01, act02, act03, act04, act05, act06, act07];
}

export function builtinScenarios(): ScenarioDefinition[] {
  return buildScenarios();
}

export interface PlanRequirement {
  id: string;
  title: string;
  requirement: string;
}

/**
 * Extract ACT-xx blocks from PLAN/ACCEPTANCE.md. Tolerant by design: the plan is prose, and the
 * runner must still work when the file is absent or has been reworded.
 */
export function parseAcceptancePlan(markdown: string): Map<string, PlanRequirement> {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const found = new Map<string, PlanRequirement>();
  const heading = /^[^\n]*\bACT-(\d{2})\b[^\n]*$/gm;
  const matches = [...normalized.matchAll(heading)];
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]!;
    const id = `ACT-${match[1]}`;
    const start = (match.index ?? 0) + match[0].length;
    const end = index + 1 < matches.length ? (matches[index + 1]!.index ?? normalized.length) : normalized.length;
    const block = normalized.slice(start, end).trim();
    const rawTitle = match[0]
      .replace(/^[#*\s-]+/, '')
      .replace(/^ACT-\d{2}\s*[:：-]?\s*/, '')
      .trim();
    const requirement = block
      .split('\n')
      .map(line => line.replace(/^\s*(?:[-*]|\d+\.)\s*/, '').trim())
      .filter(line => line.length > 0)
      .join(' ')
      .slice(0, 400);
    const title = rawTitle.length > 0 ? rawTitle : id;
    found.set(id, { id, title, requirement: requirement.length > 0 ? requirement : title });
  }
  return found;
}

export interface LoadScenariosOptions {
  cwd?: string;
  planPath?: string;
}

export interface LoadedScenarios {
  scenarios: ScenarioDefinition[];
  planSource: 'PLAN/ACCEPTANCE.md' | 'builtin';
}

/** Merge plan prose (titles/requirements only) into the executable builtin registry. */
export async function loadScenarios(options: LoadScenariosOptions = {}): Promise<LoadedScenarios> {
  const cwd = options.cwd ?? process.cwd();
  const planPath = options.planPath ?? join(cwd, 'PLAN', 'ACCEPTANCE.md');
  const scenarios = builtinScenarios();
  let planText: string | null = null;
  try {
    planText = await readFile(planPath, 'utf8');
  } catch {
    planText = null;
  }
  if (planText === null) return { scenarios, planSource: 'builtin' };
  const requirements = parseAcceptancePlan(planText);
  if (requirements.size === 0) return { scenarios, planSource: 'builtin' };
  return {
    scenarios: scenarios.map(scenario => {
      const planned = requirements.get(scenario.id);
      if (planned === undefined) return scenario;
      return {
        ...scenario,
        title: planned.title.length > 0 ? planned.title : scenario.title,
        requirement: planned.requirement.length > 0 ? planned.requirement : scenario.requirement,
      };
    }),
    planSource: 'PLAN/ACCEPTANCE.md',
  };
}