import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Vocabulary red line.
 *
 * The core must stay ignorant of the product. If one of these words appears in
 * core code, a role has leaked into the runtime and the next role will leak too.
 *
 * `src/profiles/` is exempt on purpose: those files are *data* (a deployment's
 * example profiles) and naming a layer there is the whole point. Nothing in
 * `src/profiles/` may be imported by core logic — only by the public index.
 */
const FORBIDDEN = /\b(tenant|project|workitem|work_item|lane|lease|approval|team|member|leader|superagent|plane)\b/i;
const EXEMPT_PREFIXES = ['src/profiles/'];

const ROOT = new URL('..', import.meta.url).pathname;

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(full)));
    else if (entry.name.endsWith('.ts')) files.push(full);
  }
  return files;
}

describe('A10 core vocabulary red line', () => {
  it('never mentions a product concept in core logic', async () => {
    const files = await sourceFiles(join(ROOT, 'src'));
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(ROOT, file).replaceAll('\\', '/');
      if (EXEMPT_PREFIXES.some(prefix => rel.startsWith(prefix))) continue;
      const lines = (await readFile(file, 'utf8')).split('\n');
      lines.forEach((line, index) => {
        const match = FORBIDDEN.exec(line);
        if (match) violations.push(`${rel}:${index + 1} ${match[0]}`);
      });
    }
    expect(violations).toEqual([]);
  });

  it('keeps core code independent of the repo\'s product packages', async () => {
    const files = await sourceFiles(join(ROOT, 'src'));
    const violations: string[] = [];
    for (const file of files) {
      const text = await readFile(file, 'utf8');
      for (const match of text.matchAll(/from '([^']+)'/g)) {
        const specifier = match[1] ?? '';
        if (specifier.startsWith('@harness/')) violations.push(`${relative(ROOT, file)} -> ${specifier}`);
      }
    }
    expect(violations).toEqual([]);
  });
});