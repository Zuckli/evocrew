import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { transform } from 'esbuild';
import { describe, expect, it } from 'vitest';

async function loadParser() {
  const file = join(process.cwd(), 'scripts/bench/drb2.ts');
  let source = readFileSync(file, 'utf8');
  source = source
    .replace("import { seedEvolvableResearchTeam } from './drb2-roster.js';", '')
    .replace('function parseCliArgs(', 'export function parseCliArgs(')
    .replace(/main\(\)\.catch\([\s\S]*$/, '');
  const compiled = await transform(source, { loader: 'ts', format: 'esm', target: 'node24' });
  const temporary = join(dirname(file), `.__drb2-parser-${process.pid}.mjs`);
  writeFileSync(temporary, compiled.code, 'utf8');
  try {
    return (await import(pathToFileURL(temporary).href)).parseCliArgs as (argv: string[]) => { timeoutMin: number | null };
  } finally {
    unlinkSync(temporary);
  }
}

describe('DRB II per-task time budget', () => {
  it('has no default cap, while retaining an explicit optional cap', async () => {
    const parseCliArgs = await loadParser();
    expect(parseCliArgs([]).timeoutMin).toBeNull();
    expect(parseCliArgs(['--timeout-min', '90']).timeoutMin).toBe(90);
  });
});
