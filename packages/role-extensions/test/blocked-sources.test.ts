import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  BlockedSourceGuard,
  clearBlockedSourceCacheForTests,
  loadBlockedSourceGuardFromFile,
  normalizeDoi,
  normalizeUrlKey,
  resolveBlockedSourceGuard,
} from '../src/index.js';

let scratch = '';

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'blocked-guard-'));
  clearBlockedSourceCacheForTests();
});

afterEach(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

test('BlockedSourceGuard blocks URL variants, PDF suffixes, DOIs, arXiv IDs, PMCIDs, PMIDs, and MDPI article paths', () => {
  const guard = new BlockedSourceGuard([
    {
      title: "The Local Land Finance Transformation with the Synergy of Increment and Inventory: A Case Study in China",
      authors: ['Zhang, Wei', 'Li, Qiang'],
      urls: [
        'https://www.mdpi.com/2073-445X/11/9/1529',
        'https://doi.org/10.3390/land11091529',
        'https://www.researchgate.net/publication/363390261_The_Local_Land_Finance_Transformation',
      ],
    },
    {
      title: 'The Role of Deep Learning in Financial Asset Management',
      authors: ['Alice Smith', 'Bob Jones'],
      urls: [
        'https://arxiv.org/abs/2503.01591',
        'https://pmc.ncbi.nlm.nih.gov/articles/PMC10452319/',
        'https://pubmed.ncbi.nlm.nih.gov/37654321/',
      ],
    },
  ]);

  // Direct URL + variant suffixes
  expect(guard.isBlocked({ url: 'https://mdpi.com/2073-445X/11/9/1529/pdf?version=123' })).toBe(true);
  expect(guard.isBlocked({ url: 'http://www.mdpi.com/2073-445X/11/9/1529/htm' })).toBe(true);
  expect(guard.isBlocked({ finalUrl: 'https://dx.doi.org/10.3390/LAND11091529' })).toBe(true);
  expect(guard.isBlocked({ doi: '10.3390/land11091529' })).toBe(true);
  expect(guard.isBlocked({ url: 'https://arxiv.org/pdf/2503.01591v2.pdf' })).toBe(true);
  expect(guard.isBlocked({ arxivId: '2503.01591' })).toBe(true);
  expect(guard.isBlocked({ url: 'https://europepmc.org/article/PMC/PMC10452319' })).toBe(true);
  expect(guard.isBlocked({ pmcid: 'PMC10452319' })).toBe(true);
  expect(guard.isBlocked({ pmid: '37654321' })).toBe(true);

  // Unknown mirror matched by normalized title
  expect(
    guard.isBlocked({
      url: 'https://some-unknown-mirror.edu/paper/999',
      title: 'The Local Land Finance Transformation with the Synergy of Increment and Inventory: A Case Study in China - MDPI',
    }),
  ).toBe(true);

  // Author + partial title overlap
  expect(
    guard.isBlocked({
      url: 'https://another-repo.org/doc/123',
      title: 'Local Land Finance Transformation Synergy Increment Inventory China',
      authors: ['Wei Zhang', 'Qiang Li'],
    }),
  ).toBe(true);

  // Unrelated legitimate papers pass cleanly
  expect(
    guard.isBlocked({
      url: 'https://www.mdpi.com/2073-445X/12/4/888',
      doi: '10.3390/land12040888',
      title: 'Urban Renewal and Municipal Debt Sustainability in Eastern China',
      authors: ['Chen, Hao', 'Wang, Ming'],
    }),
  ).toBe(false);
});

test('BlockedSourceGuard intercepts bash commands referencing blocked URLs or DOIs and supports hot-reloading JSON files', async () => {
  const filePath = join(scratch, 'blocked.json');
  await writeFile(
    filePath,
    JSON.stringify({
      blocked: {
        title: 'Blocked Paper One',
        urls: ['https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0251752'],
      },
    }),
    'utf8',
  );

  const guard = loadBlockedSourceGuardFromFile(filePath);
  expect(guard.isBlockedBashCommand('curl -s https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0251752')).toBe(true);
  expect(guard.isBlockedBashCommand('python3 -c "import requests; requests.get(\'https://doi.org/10.1371/journal.pone.0251752\')"')).toBe(true);
  expect(guard.isBlockedBashCommand('curl -s https://api.worldbank.org/v2/country/CHN/indicator/NY.GDP.MKTP.CD')).toBe(false);

  const fromEnv = resolveBlockedSourceGuard({ blockedSourcesEnv: { DRB2_BLOCKED_FILE: filePath } });
  expect(fromEnv.isBlocked({ doi: '10.1371/journal.pone.0251752' })).toBe(true);
  expect(normalizeDoi('https://doi.org/10.1371/journal.pone.0251752/pdf')).toBe('10.1371/journal.pone.0251752');
  expect(normalizeUrlKey('https://www.mdpi.com/2073-445X/11/9/1529/pdf?utm_source=x')).toBe('mdpi.com/2073-445x/11/9/1529');
});
