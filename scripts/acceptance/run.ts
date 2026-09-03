#!/usr/bin/env node
/**
 * WBS-1.6 CLI: `npm run acceptance -- --scenario ACT-01 --gate P0`.
 *
 * Exit codes are the contract, not a detail:
 *   0  every selected scenario passed
 *   1  at least one scenario failed (or the invocation itself was invalid)
 *   2  at least one scenario is unverified because a prerequisite/configuration is missing
 *
 * `--gate P0` makes any non-passing P0 scenario release-blocking; unverified is still reported as
 * exit 2 so "missing" can never be confused with "failed".
 */
import { resolve } from 'node:path';
import { loadScenarios, type Gate } from './registry.js';
import { runAcceptance, maskSecrets, collectSecrets, type RunOptions } from './runner.js';

const GATES: readonly Gate[] = ['P0', 'P1', 'P2'];

interface CliArgs {
  scenarios: string[];
  gate?: Gate;
  json: boolean;
  evidenceDir: string;
  help: boolean;
}

const USAGE = `Usage: npm run acceptance -- [options]

Options:
  --scenario <ACT-xx|all>   Scenario id, repeatable or comma-separated (default: all)
  --gate <P0|P1|P2>         Gate threshold: P0 only, P1 = P0+P1, P2 = all (default: all)
  --json                    Print summary.json to stdout (evidence bundle still written)
  --evidence-dir <dir>      Evidence root (default: .data/acceptance)
  -h, --help                Show this help

Exit codes: 0 all passed; 1 failure; 2 missing prerequisite (unverified, never a pass).`;

class UsageError extends Error {}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { scenarios: [], json: false, evidenceDir: '.data/acceptance', help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const consume = (): string => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} requires a value`);
      index += 1;
      return value;
    };
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--scenario') args.scenarios.push(...consume().split(',').map(item => item.trim()).filter(Boolean));
    else if (arg === '--gate') {
      const value = consume().toUpperCase();
      if (!GATES.includes(value as Gate)) throw new UsageError(`--gate must be one of ${GATES.join('|')}, got ${value}`);
      args.gate = value as Gate;
    } else if (arg === '--evidence-dir') args.evidenceDir = consume();
    else if (arg.startsWith('--scenario=')) args.scenarios.push(...arg.slice('--scenario='.length).split(',').map(item => item.trim()).filter(Boolean));
    else if (arg.startsWith('--gate=')) {
      const value = arg.slice('--gate='.length).toUpperCase();
      if (!GATES.includes(value as Gate)) throw new UsageError(`--gate must be one of ${GATES.join('|')}, got ${value}`);
      args.gate = value as Gate;
    } else if (arg.startsWith('--evidence-dir=')) args.evidenceDir = arg.slice('--evidence-dir='.length);
    else throw new UsageError(`unknown option: ${arg}`);
  }
  return args;
}

async function main(): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[acceptance] ${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 1;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }

  const cwd = process.cwd();
  const loaded = await loadScenarios({ cwd });
  const known = new Set(loaded.scenarios.map(scenario => scenario.id));
  const unknown = args.scenarios.filter(id => id !== 'all' && !known.has(id));
  if (unknown.length > 0) {
    console.error(`[acceptance] unknown scenario id(s): ${unknown.join(', ')}; known: ${[...known].join(', ')}`);
    return 1;
  }

  const options: RunOptions = {
    scenarios: loaded.scenarios,
    evidenceDir: resolve(cwd, args.evidenceDir),
    cwd,
    env: process.env,
    planSource: loaded.planSource,
    ...(args.json ? { log: (line: string) => process.stderr.write(`${line}\n`) } : {}),
    ...(args.scenarios.length === 0 ? {} : { scenarioIds: args.scenarios }),
    ...(args.gate === undefined ? {} : { gate: args.gate }),
  };

  const report = await runAcceptance(options);
  if (args.json) {
    const secrets = collectSecrets(process.env);
    process.stdout.write(maskSecrets(JSON.stringify(report.summary, null, 2), secrets) + '\n');
  }
  return report.exitCode;
}

main().then(
  code => process.exit(code),
  error => {
    console.error(`[acceptance] crashed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    process.exit(1);
  },
);