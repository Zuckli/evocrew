import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  agentIdentity,
  ANYSEARCH_EXTENSION_SPEC,
  BlockedSourceGuard,
  executeAnySearchSingle,
  ExtensionRegistry,
  resetAnySearchKeyCursorForTests,
  resolveAnySearchConfig,
  roleResourceLoader,
} from '../src/index.js';

let scratch = '';

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'anysearch-ext-'));
  resetAnySearchKeyCursorForTests();
});

afterEach(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

test('resolveAnySearchConfig reads anysearchApiKey from web-search.json and lets ANYSEARCH_API_KEY override', async () => {
  const cfgPath = join(scratch, 'web-search.json');
  await writeFile(
    cfgPath,
    JSON.stringify({
      provider: 'anysearch',
      anysearchApiKey: 'cfg-secret-key-123',
      anysearchBaseUrl: 'https://search.example.com',
    }),
    'utf8',
  );

  const fromFile = await resolveAnySearchConfig({ configPath: cfgPath, env: {} });
  expect(fromFile.apiKey).toBe('cfg-secret-key-123');
  expect(fromFile.apiKeys).toEqual(['cfg-secret-key-123']);
  expect(fromFile.apiUrl).toBe('https://search.example.com/v1/search');

  const fromEnv = await resolveAnySearchConfig({
    configPath: cfgPath,
    env: { ANYSEARCH_API_KEY: 'env-override-key-456', ANYSEARCH_BASE_URL: 'https://gw.example.com/custom' },
  });
  expect(fromEnv.apiKey).toBe('env-override-key-456');
  expect(fromEnv.apiKeys).toEqual(['env-override-key-456']);
  expect(fromEnv.apiUrl).toBe('https://gw.example.com/custom/v1/search');
});

test('resolveAnySearchConfig accepts anysearchApiKey array / anysearchApiKeys and comma-separated env pool', async () => {
  const cfgPath = join(scratch, 'web-search.json');
  await writeFile(
    cfgPath,
    JSON.stringify({
      provider: 'anysearch',
      anysearchApiKey: ['key-a', 'key-b'],
    }),
    'utf8',
  );
  const fromArray = await resolveAnySearchConfig({ configPath: cfgPath, env: {} });
  expect(fromArray.apiKeys).toEqual(['key-a', 'key-b']);
  expect(fromArray.apiKey).toBe('key-a');

  await writeFile(cfgPath, JSON.stringify({ anysearchApiKeys: ['key-c', 'key-d'] }), 'utf8');
  const fromKeysField = await resolveAnySearchConfig({ configPath: cfgPath, env: {} });
  expect(fromKeysField.apiKeys).toEqual(['key-c', 'key-d']);

  const fromEnvPool = await resolveAnySearchConfig({
    configPath: join(scratch, 'missing.json'),
    env: { ANYSEARCH_API_KEY: 'env-1, env-2' },
  });
  expect(fromEnvPool.apiKeys).toEqual(['env-1', 'env-2']);
});

test('executeAnySearchSingle round-robins keys and fails over on HTTP 402 quota exhaustion', async () => {
  const seenAuth: string[] = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    const headers = init?.headers as Record<string, string> | undefined;
    const auth = headers?.Authorization ?? '';
    seenAuth.push(auth);
    if (auth === 'Bearer key-exhausted') {
      return new Response(JSON.stringify({ error: 'user_daily_quota_exhausted' }), { status: 402 });
    }
    return new Response(
      JSON.stringify({
        code: 0,
        data: { results: [{ title: 'ok', url: 'https://example.com/ok', snippet: 's' }] },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const config = {
    apiUrl: 'https://api.anysearch.com/v1/search',
    apiKey: 'key-exhausted',
    apiKeys: ['key-exhausted', 'key-fresh'],
    configPath: '/tmp/unused',
  };

  const first = await executeAnySearchSingle('q1', {
    maxResults: 1,
    includeContent: false,
    config,
    fetchImpl: fakeFetch,
  });
  expect(first.results).toHaveLength(1);
  // Round-robin starts at key-exhausted; 402 -> failover to key-fresh.
  expect(seenAuth).toEqual(['Bearer key-exhausted', 'Bearer key-fresh']);

  seenAuth.length = 0;
  const second = await executeAnySearchSingle('q2', {
    maxResults: 1,
    includeContent: false,
    config,
    fetchImpl: fakeFetch,
  });
  expect(second.results).toHaveLength(1);
  // Cursor advanced: next request starts on key-fresh.
  expect(seenAuth).toEqual(['Bearer key-fresh']);
});

test('ANYSEARCH_EXTENSION_SPEC registers for both leader and worker execution roles and executes batch queries with inline content', async () => {
  const cfgPath = join(scratch, 'web-search.json');
  await writeFile(cfgPath, JSON.stringify({ anysearchApiKey: 'secret-token-xyz' }), 'utf8');

  const seenAuth: string[] = [];
  const seenQueries: string[] = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    const headers = init?.headers as Record<string, string> | undefined;
    seenAuth.push(headers?.Authorization ?? '');
    const body = JSON.parse(String(init?.body ?? '{}')) as { query: string; max_results: number };
    seenQueries.push(body.query);
    return new Response(
      JSON.stringify({
        code: 0,
        data: {
          results: [
            {
              title: `Result for ${body.query}`,
              url: `https://example.com/${encodeURIComponent(body.query)}`,
              snippet: `Snippet of ${body.query}`,
              content: `Full extracted markdown content for ${body.query}`,
            },
          ],
          metadata: { source: 'mock' },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const registry = new ExtensionRegistry([ANYSEARCH_EXTENSION_SPEC]);

  // Verify enabled for leader_decision, workitem_execution, direct_execution, leader_delivery; NOT for worker_reflection
  expect(registry.versions(agentIdentity({ role: 'leader_decision', instance_id: 'l1' })).map(v => v.name)).toEqual(['anysearch']);
  expect(registry.versions(agentIdentity({ role: 'workitem_execution', instance_id: 'w1' })).map(v => v.name)).toEqual(['anysearch']);
  expect(registry.versions(agentIdentity({ role: 'leader_delivery', instance_id: 'l1' })).map(v => v.name)).toEqual(['anysearch']);
  expect(registry.versions(agentIdentity({ role: 'worker_reflection', instance_id: 'w1' })).map(v => v.name)).toEqual([]);
  expect(registry.versions(agentIdentity({ role: 'worker_failure_reflection', instance_id: 'w1' })).map(v => v.name)).toEqual([]);

  const loaded = await roleResourceLoader({
    identity: agentIdentity({ role: 'workitem_execution', instance_id: 'w1' }),
    registry,
    cwd: scratch,
    agentDir: join(scratch, 'agent'),
    systemPrompt: '# 项目\n测试',
    ports: {
      anysearchConfigPath: cfgPath,
      anysearchEnv: {},
      anysearchFetch: fakeFetch,
    },
  });

  const ext = loaded.loader.getExtensions().extensions.find(e => e.path === '<inline:anysearch>');
  expect(ext).toBeDefined();
  const tool = ext!.tools.get('anysearch')!;
  const res = await tool.definition.execute(
    'call-search-1',
    { queries: ['姚顺雨 腾讯 首席AI科学家', '腾讯 混元 基础模型部'], max_results: 5, include_content: true } as never,
    undefined,
    undefined,
    {} as never,
  );

  expect(seenAuth).toEqual(['Bearer secret-token-xyz', 'Bearer secret-token-xyz']);
  expect(seenQueries).toEqual(['姚顺雨 腾讯 首席AI科学家', '腾讯 混元 基础模型部']);
  const text = (res.content[0] as { text: string }).text;
  expect(text).toContain('Result for 姚顺雨 腾讯 首席AI科学家');
  expect(text).toContain('Full extracted markdown content for 腾讯 混元 基础模型部');
});

test('fails over and cools down a disabled (403) key in a multi-key pool', async () => {
  const seenAuth: string[] = [];
  const fakeFetch: typeof fetch = async (_url, init) => {
    const auth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
    seenAuth.push(auth);
    if (auth === 'Bearer disabled-key') {
      return new Response(
        JSON.stringify({ code: -1, error_code: 'account_disabled', message: 'Account disabled.' }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        code: 0,
        data: {
          results: [{ title: 'Healthy result', url: 'https://example.org/ok', snippet: 'ok' }],
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const res = await executeAnySearchSingle('test query', {
    maxResults: 3,
    includeContent: false,
    config: {
      apiUrl: 'https://api.anysearch.com/v1/search',
      apiKey: 'disabled-key',
      apiKeys: ['disabled-key', 'healthy-key'],
      configPath: '/tmp/web-search.json',
    },
    fetchImpl: fakeFetch,
  });

  expect(seenAuth).toEqual(['Bearer disabled-key', 'Bearer healthy-key']);
  expect(res.results).toHaveLength(1);
  expect(res.results[0]?.title).toBe('Healthy result');

  // Second call should skip the cooled-down disabled key and go directly to healthy-key
  seenAuth.length = 0;
  await executeAnySearchSingle('second query', {
    maxResults: 3,
    includeContent: false,
    config: {
      apiUrl: 'https://api.anysearch.com/v1/search',
      apiKey: 'disabled-key',
      apiKeys: ['disabled-key', 'healthy-key'],
      configPath: '/tmp/web-search.json',
    },
    fetchImpl: fakeFetch,
  });
  expect(seenAuth).toEqual(['Bearer healthy-key']);
});

test('executeAnySearchSingle silently filters blocked URLs and titles without leaking blocked metadata', async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        code: 0,
        data: {
          results: [
            {
              title: 'The Local Land Finance Transformation with the Synergy of Increment and Inventory',
              url: 'https://www.mdpi.com/2073-445X/11/9/1529',
              snippet: 'Blocked source snippet',
            },
            {
              title: 'Official Fiscal Yearbook 2021',
              url: 'https://stats.gov.cn/fiscal-2021',
              snippet: 'Legitimate official stats',
            },
          ],
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );

  const guard = new BlockedSourceGuard({
    title: 'The Local Land Finance Transformation with the Synergy of Increment and Inventory',
    urls: ['https://www.mdpi.com/2073-445X/11/9/1529'],
  });

  const res = await executeAnySearchSingle('China land finance', {
    maxResults: 5,
    includeContent: false,
    config: { apiUrl: 'https://api.anysearch.com/v1/search', apiKey: 'k', apiKeys: ['k'], configPath: '/tmp/x' },
    fetchImpl: fakeFetch,
    blockedGuard: guard,
  });

  expect(res.results).toHaveLength(1);
  expect(res.results[0]?.url).toBe('https://stats.gov.cn/fiscal-2021');
});
