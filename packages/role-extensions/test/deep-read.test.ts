import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  agentIdentity,
  BlockedSourceGuard,
  DEEP_READ_EXTENSION_SPEC,
  ExtensionRegistry,
  fetchAndCacheSource,
  NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE,
  readCachedSourceRange,
  resolveCanonicalUrls,
  roleResourceLoader,
  searchCachedSources,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

let scratch = '';

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'deep-read-ext-'));
});

afterEach(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

test('fetchAndCacheSource converts HTML tables to GFM Markdown, caches to .sources/, and supports search/read', async () => {
  const html = `<!doctype html><html><head>
    <title>China Fiscal Statistics 2021</title>
    <meta name="citation_doi" content="10.1000/fiscal.2021.01" />
    <meta name="citation_author" content="Ministry of Finance" />
  </head><body>
    <nav>Site navigation noise</nav>
    <article>
      <h1>China Fiscal Statistics 2021</h1>
      <p>National land transfer revenue reached 8.7051 trillion yuan in 2021, rising 3.5% year-on-year.</p>
      <h2>Summary Table</h2>
      <table>
        <tr><th>Year</th><th>Land Transfer Revenue (Trillion CNY)</th><th>Share of Local Budget</th></tr>
        <tr><td>2020</td><td>8.4142</td><td>84.03%</td></tr>
        <tr><td>2021</td><td>8.7051</td><td>78.36%</td></tr>
      </table>
    </article>
  </body></html>`;

  const fakeFetch: typeof fetch = async () =>
    new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

  const fetched = await fetchAndCacheSource('https://stats.example.org/fiscal-2021', {
    workspaceRoot: scratch,
    fetchImpl: fakeFetch,
  });

  expect(fetched.ok).toBe(true);
  if (!fetched.ok) return;
  expect(fetched.entry.tables).toBe(1);
  expect(fetched.entry.doi).toBe('10.1000/fiscal.2021.01');

  const cachedContent = await readFile(join(scratch, fetched.entry.path), 'utf8');
  expect(cachedContent).toContain('| Year | Land Transfer Revenue (Trillion CNY) | Share of Local Budget |');
  expect(cachedContent).toContain('| 2021 | 8.7051 | 78.36% |');
  expect(cachedContent).not.toContain('Site navigation noise');

  const searchRes = await searchCachedSources({
    workspaceRoot: scratch,
    docId: fetched.entry.doc_id,
    pattern: '8\\.7051',
    contextLines: 2,
  });
  expect(searchRes.ok).toBe(true);
  expect(searchRes.matches).toBeGreaterThanOrEqual(1);
  expect(searchRes.text).toContain('78.36%');

  const readRes = await readCachedSourceRange({
    workspaceRoot: scratch,
    docId: fetched.entry.doc_id,
    startLine: 1,
    endLine: 40,
  });
  expect(readRes.ok).toBe(true);
  expect(readRes.text).toContain('China Fiscal Statistics 2021');
});

test('fetchAndCacheSource extracts real PDF text via PyMuPDF', async () => {
  const pdfPath = join(scratch, 'sample.pdf');
  await execFileAsync('python3', [
    '-c',
    `import fitz, sys
doc = fitz.open()
page = doc.new_page()
page.insert_text((72, 72), "Empirical Evidence on Land Finance Reform\\nDOI: 10.1000/test.pdf.2021\\nIn 2021, revenue totaled 8.7051 trillion CNY across 31 provinces.")
doc.save(sys.argv[1])
doc.close()`,
    pdfPath,
  ]);
  const pdfBuf = await readFile(pdfPath);

  const fakeFetch: typeof fetch = async () =>
    new Response(pdfBuf, { status: 200, headers: { 'Content-Type': 'application/pdf' } });

  const fetched = await fetchAndCacheSource('https://papers.example.org/land-2021.pdf', {
    workspaceRoot: scratch,
    fetchImpl: fakeFetch,
  });

  expect(fetched.ok).toBe(true);
  if (!fetched.ok) return;
  expect(fetched.entry.kind).toBe('pdf');
  expect(fetched.entry.doi).toBe('10.1000/test.pdf.2021');
  const cached = await readFile(join(scratch, fetched.entry.path), 'utf8');
  expect(cached).toContain('8.7051 trillion CNY');
});

test('fetchAndCacheSource enforces 3-stage BlockedSourceGuard (pre-flight URL, post-redirect URL, and parsed page metadata)', async () => {
  const guard = new BlockedSourceGuard({
    title: 'The Secret Blocked Benchmark Source Paper on Land Finance',
    urls: ['https://www.mdpi.com/2073-445X/11/9/1529', 'https://doi.org/10.3390/land11091529'],
  });

  let networkCalled = false;
  // Gate 1: pre-flight URL block — zero network calls
  const gate1 = await fetchAndCacheSource('https://mdpi.com/2073-445X/11/9/1529/pdf', {
    workspaceRoot: scratch,
    blockedGuard: guard,
    fetchImpl: async () => {
      networkCalled = true;
      return new Response('should never run', { status: 200 });
    },
  });
  expect(gate1.ok).toBe(false);
  expect(networkCalled).toBe(false);
  if (!gate1.ok) expect(gate1.error).toBe(NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE);

  // Gate 3: unknown mirror hosting blocked paper by title/DOI
  const mirrorHtml = `<html><head><title>The Secret Blocked Benchmark Source Paper on Land Finance</title><meta name="citation_doi" content="10.3390/land11091529"/></head><body><article><p>Full text body that must never be cached to disk.</p></article></body></html>`;
  const gate3 = await fetchAndCacheSource('https://unknown-mirror.edu/doc/42', {
    workspaceRoot: scratch,
    blockedGuard: guard,
    fetchImpl: async () => new Response(mirrorHtml, { status: 200, headers: { 'Content-Type': 'text/html' } }),
  });
  expect(gate3.ok).toBe(false);
  if (!gate3.ok) expect(gate3.error).toBe(NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE);
});

test('DEEP_READ_EXTENSION_SPEC registers on worker/delivery roles and supports fetch/list/search/read flow', async () => {
  const registry = new ExtensionRegistry([DEEP_READ_EXTENSION_SPEC]);
  expect(registry.versions(agentIdentity({ role: 'workitem_execution', instance_id: 'w1' })).map(v => v.name)).toEqual(['deep_read']);
  expect(registry.versions(agentIdentity({ role: 'leader_decision', instance_id: 'l1' })).map(v => v.name)).toEqual([]);

  const html = `<html><head><title>Green Bond Market 2023</title></head><body><article><h1>Green Bond Market 2023</h1><p>Global issuance reached USD 587.6 billion in 2023.</p></article></body></html>`;
  const loaded = await roleResourceLoader({
    identity: agentIdentity({ role: 'workitem_execution', instance_id: 'w1' }),
    registry,
    cwd: scratch,
    agentDir: join(scratch, 'agent'),
    systemPrompt: '# 项目\n测试',
    ports: {
      deepReadWorkspaceRoot: scratch,
      deepReadFetch: async () => new Response(html, { status: 200, headers: { 'Content-Type': 'text/html' } }),
    },
  });

  const ext = loaded.loader.getExtensions().extensions.find(e => e.path === '<inline:deep_read>');
  const tool = ext!.tools.get('deep_read')!;

  const fetchOut = await tool.definition.execute(
    'call-dr-1',
    { action: 'fetch', urls: ['https://climatebonds.example.org/report-2023'] } as never,
    undefined,
    undefined,
    {} as never,
  );
  const details = fetchOut.details as { ok: boolean; doc_ids: string[] };
  expect(details.ok).toBe(true);
  expect(details.doc_ids).toHaveLength(1);

  const listOut = await tool.definition.execute('call-dr-2', { action: 'list' } as never, undefined, undefined, {} as never);
  expect((listOut.content[0] as { text: string }).text).toContain('Green Bond Market 2023');

  const searchOut = await tool.definition.execute(
    'call-dr-3',
    { action: 'search', pattern: '587\\.6' } as never,
    undefined,
    undefined,
    {} as never,
  );
  expect((searchOut.content[0] as { text: string }).text).toContain('USD 587.6 billion');
});

test('resolveCanonicalUrls follows redirects, extracts canonical link/title, and blocks restricted URLs before & after redirect', async () => {
  const guard = new BlockedSourceGuard({
    title: 'Blocked Paper',
    urls: ['https://blocked.example.org/paper/1', 'https://final-blocked.example.org/secret'],
  });

  const fakeFetch: typeof fetch = async (input, init) => {
    const u = String(input);
    if (u === 'https://materialsproject.org/') {
      const res = new Response(
        '<html><head><title>Materials Project</title><link rel="canonical" href="https://next-gen.materialsproject.org/"/></head><body></body></html>',
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      );
      Object.defineProperty(res, 'url', { value: 'https://next-gen.materialsproject.org/' });
      return res;
    }
    if (u === 'https://short.example.org/go') {
      const res = new Response('', { status: init?.method === 'HEAD' ? 200 : 200, headers: { 'Content-Type': 'text/html' } });
      Object.defineProperty(res, 'url', { value: 'https://final-blocked.example.org/secret' });
      return res;
    }
    return new Response('not found', { status: 404 });
  };

  const results = await resolveCanonicalUrls(
    ['https://materialsproject.org/', 'https://blocked.example.org/paper/1', 'https://short.example.org/go'],
    { fetchImpl: fakeFetch, blockedGuard: guard },
  );

  expect(results).toHaveLength(3);
  expect(results[0]).toMatchObject({
    input_url: 'https://materialsproject.org/',
    ok: true,
    final_url: 'https://next-gen.materialsproject.org/',
    title: 'Materials Project',
  });
  expect(results[1]).toMatchObject({ ok: false, error: NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE });
  expect(results[2]).toMatchObject({ ok: false, error: NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE });
});

test('deep_read strips NUL bytes on fetch and when searching/reading pre-existing cached files', async () => {
  const rawText = 'Asymmetric First-Price Auctions\n\nEquilibrium inverse bid: v1(b) = 2b / (1 \u0000 b^2) for every bidder with sufficient detail.';
  const res = await fetchAndCacheSource('https://example.org/notes.txt', {
    workspaceRoot: scratch,
    fetchImpl: async () => new Response(rawText, { status: 200, headers: { 'Content-Type': 'text/plain' } }),
  });
  expect(res.ok).toBe(true);
  if (!res.ok) return;
  const cachedOnDisk = await readFile(join(scratch, res.entry.path), 'utf8');
  expect(cachedOnDisk).not.toContain('\u0000');
  expect(res.preview).not.toContain('\u0000');

  // Legacy cached file already containing NUL bytes on disk is also sanitized on search/read
  const legacyDir = join(scratch, '.sources');
  await mkdir(legacyDir, { recursive: true });
  await writeFile(join(legacyDir, 'legacy_nul.md'), '# Legacy\n\nFormula: c^2 \u0000 b^2\n', 'utf8');
  const searched = await searchCachedSources({ workspaceRoot: scratch, docId: 'legacy_nul', pattern: 'Formula' });
  expect(searched.ok).toBe(true);
  expect(searched.text).not.toContain('\u0000');
  const readOut = await readCachedSourceRange({ workspaceRoot: scratch, docId: 'legacy_nul', startLine: 1, endLine: 10 });
  expect(readOut.ok).toBe(true);
  expect(readOut.text).not.toContain('\u0000');
});
