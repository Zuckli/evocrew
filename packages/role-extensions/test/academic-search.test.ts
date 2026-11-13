import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  ACADEMIC_SEARCH_EXTENSION_SPEC,
  agentIdentity,
  BlockedSourceGuard,
  executeAcademicSearchSingle,
  ExtensionRegistry,
  roleResourceLoader,
} from '../src/index.js';

let scratch = '';

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'academic-ext-'));
});

afterEach(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

function buildMockAcademicFetch(): typeof fetch {
  return async input => {
    const url = String(input);
    if (url.startsWith('https://api.openalex.org/works')) {
      return new Response(
        JSON.stringify({
          results: [
            {
              display_name: 'Blocked Land Finance Study in China',
              doi: 'https://doi.org/10.3390/land11091529',
              publication_year: 2022,
              cited_by_count: 88,
              authorships: [{ author: { display_name: 'Wei Zhang' } }],
              best_oa_location: {
                landing_page_url: 'https://www.mdpi.com/2073-445X/11/9/1529',
                pdf_url: 'https://www.mdpi.com/2073-445X/11/9/1529/pdf',
              },
              abstract_inverted_index: { Blocked: [0], study: [1] },
            },
            {
              display_name: 'Land Finance and Local Government Debt in China',
              doi: 'https://doi.org/10.1016/j.chieco.2020.101420',
              publication_year: 2020,
              cited_by_count: 142,
              authorships: [{ author: { display_name: 'Ming Lu' } }, { author: { display_name: 'Hao Chen' } }],
              best_oa_location: {
                landing_page_url: 'https://example.org/chieco-2020',
                pdf_url: 'https://example.org/chieco-2020.pdf',
              },
              primary_location: { source: { display_name: 'China Economic Review' } },
              abstract_inverted_index: { Land: [0], revenue: [1], reached: [2], '8.7': [3], trillion: [4], yuan: [5] },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.startsWith('https://api.crossref.org/works')) {
      return new Response(
        JSON.stringify({
          message: {
            items: [
              // Duplicate DOI of OpenAlex item — should deduplicate cleanly
              {
                title: ['Land Finance and Local Government Debt in China'],
                DOI: '10.1016/j.chieco.2020.101420',
                URL: 'https://doi.org/10.1016/j.chieco.2020.101420',
                published: { 'date-parts': [[2020]] },
                'is-referenced-by-count': 150,
                author: [{ given: 'Ming', family: 'Lu' }],
                'container-title': ['China Economic Review'],
              },
              {
                title: 'Should be ignored if non-array',
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.startsWith('https://www.ebi.ac.uk/europepmc/')) {
      return new Response(
        JSON.stringify({
          resultList: {
            result: [
              {
                title: 'Fiscal Reform and Urban Land Supply 1998-2021',
                authorString: 'Li J, Wang Y.',
                pubYear: '2021',
                journalTitle: 'Urban Studies',
                doi: '10.1177/0042098021000001',
                pmcid: 'PMC9876543',
                citedByCount: 45,
                abstractText: 'Empirical analysis of municipal land transfer revenues across 285 cities.',
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.startsWith('https://export.arxiv.org/api/query')) {
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom">
          <entry>
            <id>http://arxiv.org/abs/2105.01234v1</id>
            <published>2021-05-03T00:00:00Z</published>
            <title>Municipal Land Auctions in China</title>
            <summary>Dataset of 1.2 million land parcels.</summary>
            <author><name>K. Zhao</name></author>
          </entry>
        </feed>`,
        { status: 200, headers: { 'Content-Type': 'application/atom+xml' } },
      );
    }
    return new Response('not found', { status: 404 });
  };
}

test('executeAcademicSearchSingle merges 4 providers, deduplicates by DOI, reconstructs OpenAlex abstract, and silently drops blocked papers', async () => {
  const blockedGuard = new BlockedSourceGuard({
    title: 'Blocked Land Finance Study in China',
    urls: ['https://www.mdpi.com/2073-445X/11/9/1529'],
  });

  const res = await executeAcademicSearchSingle('China land finance local government debt', {
    yearFrom: 2015,
    yearTo: 2021,
    sort: 'cited_by_count',
    fetchImpl: buildMockAcademicFetch(),
    blockedGuard,
  });

  expect(res.results.map(r => r.title)).toEqual([
    'Land Finance and Local Government Debt in China',
    'Fiscal Reform and Urban Land Supply 1998-2021',
    'Municipal Land Auctions in China',
  ]);
  // Merged highest citation count from Crossref (150 > 142) while keeping OpenAlex abstract & PDF URL
  expect(res.results[0]?.citedByCount).toBe(150);
  expect(res.results[0]?.abstract).toContain('Land revenue reached 8.7 trillion yuan');
  expect(res.results[0]?.pdfUrl).toBe('https://example.org/chieco-2020.pdf');
  expect(res.results[2]?.arxivId).toBe('2105.01234');
});

test('ACADEMIC_SEARCH_EXTENSION_SPEC registers on execution roles and executes batch queries', async () => {
  const registry = new ExtensionRegistry([ACADEMIC_SEARCH_EXTENSION_SPEC]);
  expect(registry.versions(agentIdentity({ role: 'workitem_execution', instance_id: 'w1' })).map(v => v.name)).toEqual(['academic_search']);
  expect(registry.versions(agentIdentity({ role: 'worker_reflection', instance_id: 'w1' })).map(v => v.name)).toEqual([]);

  const loaded = await roleResourceLoader({
    identity: agentIdentity({ role: 'workitem_execution', instance_id: 'w1' }),
    registry,
    cwd: scratch,
    agentDir: join(scratch, 'agent'),
    systemPrompt: '# 项目\n测试',
    ports: {
      academicFetch: buildMockAcademicFetch(),
      blockedSources: new BlockedSourceGuard({ urls: ['https://doi.org/10.3390/land11091529'] }),
    },
  });

  const ext = loaded.loader.getExtensions().extensions.find(e => e.path === '<inline:academic_search>');
  const tool = ext!.tools.get('academic_search')!;
  const out = await tool.definition.execute(
    'call-acad-1',
    { queries: ['China land finance'], year_to: 2021, max_results: 5 } as never,
    undefined,
    undefined,
    {} as never,
  );
  const text = (out.content[0] as { text: string }).text;
  expect(text).toContain('Land Finance and Local Government Debt in China');
  expect(text).toContain('https://example.org/chieco-2020.pdf');
  expect(text).not.toContain('Blocked Land Finance Study');
});
