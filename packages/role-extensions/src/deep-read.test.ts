import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { downloadAndCacheDataFile, fetchAndCacheSource, recordUrlCheckLedger, resolveCanonicalUrls } from './deep-read.js';

const tempDirs: string[] = [];
afterEach(async () => {
  for (const d of tempDirs.splice(0)) {
    await rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

describe('v2.5 deep_read HTML link discovery, action=download & url-check-ledger', () => {
  test('fetchAndCacheSource extracts HTML data/document links and writes .sources/url-check-ledger.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'deep-read-fetch-'));
    tempDirs.push(dir);
    const mockFetch = (async () =>
      new Response(
        `<html><head><title>Open Data Portal</title></head><body>
          <h1>Annual Indicators</h1>
          <p>Download datasets below.</p>
          <a href="/files/gdp-2025.csv">GDP 2025 CSV</a>
          <a href="https://data.example.org/reports/annual.pdf">Annual PDF Report</a>
          <a href="/about">About Us</a>
        </body></html>`,
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      )) as unknown as typeof fetch;

    const res = await fetchAndCacheSource('https://data.example.org/portal', {
      workspaceRoot: dir,
      fetchImpl: mockFetch,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      const cached = await readFile(join(dir, res.entry.path), 'utf8');
      expect(cached).toContain('## Discovered Data & Document Links');
      expect(cached).toContain('https://data.example.org/files/gdp-2025.csv');
      expect(cached).toContain('https://data.example.org/reports/annual.pdf');
    }
    const ledger = JSON.parse(await readFile(join(dir, '.sources/url-check-ledger.json'), 'utf8')) as Record<string, { status?: number }>;
    expect(ledger['https://data.example.org/portal']?.status).toBe(200);
  });

  test('downloadAndCacheDataFile saves CSV to .sources/data/ with preview and records ledger', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'deep-read-dl-'));
    tempDirs.push(dir);
    const csv = 'year,value\n2023,101.5\n2024,108.2\n2025,114.9\n';
    const mockFetch = (async () =>
      new Response(csv, {
        status: 200,
        headers: { 'content-type': 'text/csv; charset=utf-8' },
      })) as unknown as typeof fetch;

    const res = await downloadAndCacheDataFile('https://data.example.org/files/gdp-2025.csv', {
      workspaceRoot: dir,
      fetchImpl: mockFetch,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.path).toMatch(/^\.sources\/data\/gdp-2025-[a-f0-9]+\.csv$/);
      expect(res.preview).toContain('2025,114.9');
      const saved = await readFile(join(dir, res.path), 'utf8');
      expect(saved).toBe(csv);
    }
    const ledger = JSON.parse(await readFile(join(dir, '.sources/url-check-ledger.json'), 'utf8')) as Record<string, { status?: number }>;
    expect(ledger['https://data.example.org/files/gdp-2025.csv']?.status).toBe(200);
  });

  test('resolveCanonicalUrls + recordUrlCheckLedger persists 404 dead links in .sources/url-check-ledger.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'deep-read-res-'));
    tempDirs.push(dir);
    const mockFetch = (async (input: string | URL) => {
      const u = String(input);
      if (u.includes('dead')) return new Response('Not Found', { status: 404 });
      return new Response('OK', { status: 200 });
    }) as unknown as typeof fetch;

    const results = await resolveCanonicalUrls(
      ['https://data.example.org/ok', 'https://data.example.org/dead-page'],
      { fetchImpl: mockFetch },
    );
    expect(results).toHaveLength(2);
    expect(results[1]!.ok).toBe(false);
    expect(results[1]!.status).toBe(404);
    await recordUrlCheckLedger(
      dir,
      results.map(r => ({
        url: r.input_url,
        ...(r.final_url ? { final_url: r.final_url } : {}),
        ok: r.ok,
        ...(typeof r.status === 'number' ? { status: r.status } : {}),
        checked_at: new Date().toISOString(),
      })),
    );
    const ledger = JSON.parse(await readFile(join(dir, '.sources/url-check-ledger.json'), 'utf8')) as Record<string, { status?: number }>;
    expect(ledger['https://data.example.org/dead-page']?.status).toBe(404);
  });
});
