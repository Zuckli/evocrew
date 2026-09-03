import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  builtinScenarios,
  parseAcceptancePlan,
  statusFromExitCode,
  type Gate,
  type ScenarioDefinition,
  type ScenarioOutcome,
} from '../scripts/acceptance/registry.js';
import {
  computeExitCode,
  filterScenarios,
  maskSecrets,
  runAcceptance,
  selfCheckMasking,
  type RunOptions,
  type RunReport,
} from '../scripts/acceptance/runner.js';

let root = '';
const fixedRunId = 'run-test-0001';
const fixedGit = { commit: 'deadbeef', branch: 'test', dirty: false };
const quiet = (): void => undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'acceptance-runner-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function scenario(id: string, gate: Gate, status: ScenarioOutcome['status'], extra: Partial<ScenarioDefinition> = {}): ScenarioDefinition {
  return {
    id,
    title: `fake ${id}`,
    requirement: `requirement for ${id}`,
    gate,
    command: `fake-command ${id}`,
    execute: async () => ({ status, steps: [{ step: 'fake', at_ms: 0, detail: { id } }], assertions: [] }),
    ...extra,
  };
}

function run(scenarios: ScenarioDefinition[], extra: Partial<RunOptions> = {}): Promise<RunReport> {
  return runAcceptance({
    scenarios,
    evidenceDir: join(root, 'evidence'),
    runId: fixedRunId,
    cwd: root,
    env: {},
    git: fixedGit,
    log: quiet,
    now: () => new Date('2026-11-08T00:00:00.000Z'),
    ...extra,
  });
}

async function tree(dir: string): Promise<{ path: string; text: string }[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: { path: string; text: string }[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await tree(full)));
    else files.push({ path: full, text: await readFile(full, 'utf8') });
  }
  return files;
}

describe('registry', () => {
  test('exposes ACT-01…ACT-07 with distinct gates and commands', () => {
    const scenarios = builtinScenarios();
    expect(scenarios.map(item => item.id)).toEqual(['ACT-01', 'ACT-02', 'ACT-03', 'ACT-04', 'ACT-05', 'ACT-06', 'ACT-07']);
    expect(new Set(scenarios.map(item => item.gate))).toEqual(new Set(['P0', 'P1', 'P2']));
    for (const item of scenarios) expect(item.command.length).toBeGreaterThan(0);
  });

  test('parses ACT blocks from PLAN/ACCEPTANCE.md prose', () => {
    const parsed = parseAcceptancePlan([
      '# ACCEPTANCE',
      '',
      '## ACT-01 单元/集成基线',
      '- strict typecheck、构建与测试通过',
      '',
      '## ACT-05: Plane 能力与受保护写',
      '写探测只落在专用 probe 项目。',
    ].join('\n'));
    expect(parsed.get('ACT-01')?.title).toBe('单元/集成基线');
    expect(parsed.get('ACT-01')?.requirement).toContain('strict typecheck');
    expect(parsed.get('ACT-05')?.title).toBe('Plane 能力与受保护写');
    expect(parsed.get('ACT-05')?.requirement).toContain('probe');
  });

  test('maps wrapper exit codes: 0 pass, 2 unverified, everything else failed', () => {
    expect(statusFromExitCode(0)).toBe('passed');
    expect(statusFromExitCode(2)).toBe('unverified');
    expect(statusFromExitCode(1)).toBe('failed');
    expect(statusFromExitCode(124)).toBe('failed');
  });
});

describe('filtering', () => {
  const scenarios = [scenario('ACT-01', 'P0', 'passed'), scenario('ACT-02', 'P1', 'passed'), scenario('ACT-03', 'P2', 'passed')];

  test('--gate is a threshold (P1 = P0+P1)', () => {
    expect(filterScenarios(scenarios, { gate: 'P0' }).map(item => item.id)).toEqual(['ACT-01']);
    expect(filterScenarios(scenarios, { gate: 'P1' }).map(item => item.id)).toEqual(['ACT-01', 'ACT-02']);
    expect(filterScenarios(scenarios, { gate: 'P2' }).map(item => item.id)).toEqual(['ACT-01', 'ACT-02', 'ACT-03']);
  });

  test('--scenario selects explicit ids and "all"', () => {
    expect(filterScenarios(scenarios, { ids: ['ACT-02'] }).map(item => item.id)).toEqual(['ACT-02']);
    expect(filterScenarios(scenarios, { ids: ['all'] }).map(item => item.id)).toEqual(['ACT-01', 'ACT-02', 'ACT-03']);
    expect(filterScenarios(scenarios).map(item => item.id)).toEqual(['ACT-01', 'ACT-02', 'ACT-03']);
  });

  test('combines scenario and gate filters', () => {
    expect(filterScenarios(scenarios, { ids: ['ACT-02', 'ACT-03'], gate: 'P1' }).map(item => item.id)).toEqual(['ACT-02']);
  });
});

describe('exit code semantics', () => {
  test('all passed → exit 0, evidence bundle contains manifest + summary + scenario files', async () => {
    const report = await run([scenario('ACT-01', 'P0', 'passed'), scenario('ACT-02', 'P1', 'passed')]);
    expect(report.exitCode).toBe(0);
    expect(report.status).toBe('passed');
    expect(report.summary.counts).toEqual({ total: 2, passed: 2, failed: 0, unverified: 0 });

    const files = (await readdir(report.runDir)).sort();
    expect(files).toEqual(['manifest.json', 'scenario-ACT-01.json', 'scenario-ACT-02.json', 'summary.json']);
    const summary = JSON.parse(await readFile(join(report.runDir, 'summary.json'), 'utf8')) as { overall_status: string; exit_code: number };
    expect(summary.overall_status).toBe('passed');
    expect(summary.exit_code).toBe(0);
    const manifest = JSON.parse(await readFile(join(report.runDir, 'manifest.json'), 'utf8')) as {
      git: { commit: string };
      masking: { checked: boolean; leaks: string[] };
      commands: { scenario: string }[];
    };
    expect(manifest.git.commit).toBe('deadbeef');
    expect(manifest.masking.checked).toBe(true);
    expect(manifest.masking.leaks).toEqual([]);
    expect(manifest.commands.map(item => item.scenario)).toEqual(['ACT-01', 'ACT-02']);
  });

  test('any failed → exit 1, log tail attached for the failing scenario only', async () => {
    const failing = scenario('ACT-04', 'P0', 'failed', {
      execute: async () => ({
        status: 'failed',
        exitCode: 1,
        reason: 'assertion failed: accepted',
        stdout: Array.from({ length: 300 }, (_, index) => `line-${index}`).join('\n'),
        stderr: 'boom',
        assertions: [{ assertion: 'accepted', ok: false, detail: {} }],
      }),
    });
    const report = await run([scenario('ACT-01', 'P0', 'passed'), failing]);
    expect(report.exitCode).toBe(1);
    expect(report.status).toBe('failed');
    expect(report.blocking).toEqual(['ACT-04']);
    const files = (await readdir(report.runDir)).sort();
    expect(files).toContain('scenario-ACT-04.log');
    expect(files).not.toContain('scenario-ACT-01.log');
    const log = await readFile(join(report.runDir, 'scenario-ACT-04.log'), 'utf8');
    expect(log).toContain('line-299');
    expect(log).toContain('boom');
    expect(log).not.toContain('line-0\n');
  });

  test('missing prerequisite → exit 2 (unverified), executor never runs', async () => {
    let executed = false;
    const blocked = scenario('ACT-05', 'P0', 'passed', {
      missingPrerequisites: () => ['PLANE_BASE_URL', 'PLANE_API_KEY|PLANE_API_KEY_FILE'],
      execute: async () => {
        executed = true;
        return { status: 'passed' };
      },
    });
    const report = await run([scenario('ACT-01', 'P0', 'passed'), blocked]);
    expect(executed).toBe(false);
    expect(report.exitCode).toBe(2);
    expect(report.status).toBe('unverified');
    expect(report.summary.scenarios.find(item => item.id === 'ACT-05')?.reason).toContain('missing prerequisite');
    expect(report.summary.counts.unverified).toBe(1);
  });

  test('failed dominates unverified: exit 1', () => {
    expect(computeExitCode(['passed', 'unverified'])).toBe(2);
    expect(computeExitCode(['unverified', 'failed'])).toBe(1);
    expect(computeExitCode(['passed', 'passed'])).toBe(0);
  });

  test('--gate P0 treats an unverified P0 scenario as release-blocking (exit 2)', async () => {
    const report = await run(
      [scenario('ACT-01', 'P0', 'unverified'), scenario('ACT-02', 'P1', 'passed')],
      { gate: 'P0' },
    );
    expect(report.gate).toBe('P0');
    expect(report.summary.scenarios.map(item => item.id)).toEqual(['ACT-01']);
    expect(report.exitCode).toBe(2);
    expect(report.releaseBlocked).toBe(true);
    expect(report.blocking).toEqual(['ACT-01']);
  });
});

describe('credential masking', () => {
  const secrets = ['super-secret-plane-key', 'header-secret-value-123'];

  test('masks known values and credential shapes', () => {
    const raw = [
      'PLANE_API_KEY=super-secret-plane-key',
      'X-Api-Key: header-secret-value-123',
      'Authorization: Bearer bearer-token-456',
      '{"access_token":"json-token-789"}',
      'GET /x?token=query-token-000',
      'sk-live-abcdefgh1234',
    ].join('\n');
    const masked = maskSecrets(raw, secrets);
    for (const value of secrets) expect(masked).not.toContain(value);
    expect(masked).not.toContain('bearer-token-456');
    expect(masked).not.toContain('json-token-789');
    expect(masked).not.toContain('query-token-000');
    expect(masked).not.toContain('sk-live-abcdefgh1234');
    expect(masked).toContain('[REDACTED]');
    expect(selfCheckMasking(raw, secrets).ok).toBe(true);
  });

  test('evidence bundle never contains credential values from env or output', async () => {
    const env = { PLANE_API_KEY: secrets[0]!, X_API_KEY: secrets[1]! };
    const leaky = scenario('ACT-05', 'P0', 'failed', {
      execute: async () => ({
        status: 'failed',
        exitCode: 1,
        reason: `probe failed with PLANE_API_KEY=${secrets[0]}`,
        stdout: `X-Api-Key: ${secrets[1]}\nAuthorization: Bearer bearer-token-456`,
        stderr: `{"token":"${secrets[0]}"}`,
      }),
    });
    const report = await run([leaky], { env });
    const files = await tree(report.runDir);
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files) {
      expect(file.text).not.toContain(secrets[0]);
      expect(file.text).not.toContain(secrets[1]);
      expect(file.text).not.toContain('bearer-token-456');
      expect(file.text).not.toContain('super-secret');
    }
    const manifest = JSON.parse(await readFile(join(report.runDir, 'manifest.json'), 'utf8')) as {
      masking: { checked: boolean; rules: string[]; secrets_scanned: number; leaks: string[] };
    };
    expect(manifest.masking.checked).toBe(true);
    expect(manifest.masking.secrets_scanned).toBe(2);
    expect(manifest.masking.leaks).toEqual([]);
    expect(manifest.masking.rules).toContain('x-api-key');
  });
});