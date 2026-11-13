import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { type Static, Type } from 'typebox';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { AgentIdentity } from './identity.js';
import type { ExtensionPorts, RoleExtensionSpec } from './registry.js';
import {
  resolveBlockedSourceGuard,
  type BlockedSourceGuard,
  type BlockedSourcePorts,
} from './blocked-sources.js';

const execFileAsync = promisify(execFile);

const DEFAULT_ANYSEARCH_API_URL = 'https://api.anysearch.com/v1/search';
const DEFAULT_SEARCH_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT_QUERIES = 5;
const MAX_QUERIES_PER_CALL = 8;
const MAX_RESULTS_PER_QUERY = 10;
const MAX_INLINE_CONTENT_CHARS = 2_400;
const MAX_TOTAL_OUTPUT_CHARS = 32_000;

export interface AnySearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly content?: string;
}

export interface AnySearchQueryResponse {
  readonly query: string;
  readonly results: readonly AnySearchResultItem[];
  readonly metadata?: Record<string, unknown>;
  readonly error?: string;
}

export interface AnySearchConfig {
  readonly apiUrl: string;
  /** Preferred key for callers that only need one (round-robin head). */
  readonly apiKey: string | null;
  /** All resolved keys; requests rotate / fail over across this pool. */
  readonly apiKeys: readonly string[];
  readonly configPath: string;
}

export interface AnySearchPorts extends BlockedSourcePorts {
  anysearchFetch?: typeof fetch;
  anysearchConfigPath?: string;
  anysearchEnv?: NodeJS.ProcessEnv;
}

interface RawWebSearchConfig {
  anysearchBaseUrl?: unknown;
  anysearchApiKey?: unknown;
  anysearchApiKeys?: unknown;
  allowHttpBaseUrls?: unknown;
}

/** Process-local cursor so concurrent workers share round-robin across the key pool. */
let apiKeyRoundRobinCursor = 0;
/** Skip keys that recently returned hard quota exhaustion (until process restart / TTL). */
const exhaustedKeysUntil = new Map<string, number>();
const QUOTA_COOLDOWN_MS = 60 * 60 * 1000;

function isQuotaOrRateLimitError(status: number, bodyText: string): boolean {
  if (status === 401 || status === 402 || status === 403 || status === 429) return true;
  return /quota|rate.?limit|exhausted|insufficient.?credit|billing|account.?disabled|invalid.?api.?key/i.test(bodyText);
}

function isHardQuotaExhaustion(status: number, bodyText: string): boolean {
  return (
    status === 401 ||
    status === 402 ||
    status === 403 ||
    /quota.?exhausted|daily.?quota|insufficient.?credit|account.?disabled|invalid.?api.?key/i.test(bodyText)
  );
}

function isKeyOnCooldown(apiKey: string | null, now = Date.now()): boolean {
  if (!apiKey) return false;
  const until = exhaustedKeysUntil.get(apiKey);
  if (until === undefined) return false;
  if (until <= now) {
    exhaustedKeysUntil.delete(apiKey);
    return false;
  }
  return true;
}

function markKeyExhausted(apiKey: string | null, status: number, bodyText: string): void {
  if (!apiKey || !isHardQuotaExhaustion(status, bodyText)) return;
  exhaustedKeysUntil.set(apiKey, Date.now() + QUOTA_COOLDOWN_MS);
}

function nextKeyIndex(poolSize: number): number {
  if (poolSize <= 0) return 0;
  const idx = apiKeyRoundRobinCursor % poolSize;
  apiKeyRoundRobinCursor += 1;
  return idx;
}

/** Test helper: reset round-robin cursor / cooldown between cases. */
export function resetAnySearchKeyCursorForTests(): void {
  apiKeyRoundRobinCursor = 0;
  exhaustedKeysUntil.clear();
}

export function resolveWebSearchConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicitDir = env.PI_CODING_AGENT_DIR?.trim();
  if (explicitDir) return join(explicitDir, 'web-search.json');

  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome) {
    const xdgPath = join(xdgConfigHome, 'pi', 'web-search.json');
    if (existsSync(xdgPath)) return xdgPath;
    const legacyPath = join(homedir(), '.pi', 'web-search.json');
    if (existsSync(legacyPath)) return legacyPath;
    return xdgPath;
  }

  const agentPath = join(homedir(), '.pi', 'agent', 'web-search.json');
  if (existsSync(agentPath)) return agentPath;
  const legacyPath = join(homedir(), '.pi', 'web-search.json');
  if (existsSync(legacyPath)) return legacyPath;
  return agentPath;
}

function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || h === '127.0.0.1' || h.startsWith('127.');
}

async function resolveCredentialValue(
  configuredValue: unknown,
  envValue: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  if (typeof configuredValue === 'string' && configuredValue.trim().length > 0) {
    const raw = configuredValue.trim();
    if (raw.startsWith('$$')) return raw.slice(1);
    if (raw.startsWith('$!')) return `!${raw.slice(2)}`;
    const envMatch = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(raw);
    if (envMatch) {
      const resolved = env[envMatch[1]!]?.trim();
      return resolved ? resolved : null;
    }
    if (raw.startsWith('!')) {
      const cmd = raw.slice(1).trim();
      if (!cmd) return null;
      const { stdout } = await execFileAsync('/bin/sh', ['-c', cmd], {
        timeout: 5_000,
        maxBuffer: 16 * 1024,
        env: { PATH: env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin', HOME: env.HOME ?? homedir() },
      });
      const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim();
      return firstLine ? firstLine : null;
    }
    if (envValue && envValue.trim().length > 0) return envValue.trim();
    return raw;
  }
  if (envValue && envValue.trim().length > 0) return envValue.trim();
  return null;
}

function splitEnvApiKeys(envValue: string | undefined): string[] {
  if (!envValue?.trim()) return [];
  // Comma / whitespace separated pool: "keyA,keyB" or multiline.
  return envValue
    .split(/[,\n\r]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

async function resolveApiKeyPool(
  parsed: RawWebSearchConfig,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const keys: string[] = [];
  const seen = new Set<string>();
  const push = (key: string | null) => {
    if (!key || seen.has(key)) return;
    seen.add(key);
    keys.push(key);
  };

  // Prefer explicit multi-key field when present.
  if (Array.isArray(parsed.anysearchApiKeys)) {
    for (const entry of parsed.anysearchApiKeys) {
      push(await resolveCredentialValue(entry, undefined, env));
    }
  }

  // `anysearchApiKey` may be a string or an array (both accounts in one field).
  if (Array.isArray(parsed.anysearchApiKey)) {
    for (const entry of parsed.anysearchApiKey) {
      push(await resolveCredentialValue(entry, undefined, env));
    }
  } else if (typeof parsed.anysearchApiKey === 'string') {
    // Env override only when config holds a single string (legacy behavior).
    const envKeys = splitEnvApiKeys(env.ANYSEARCH_API_KEY);
    if (envKeys.length > 0) {
      for (const k of envKeys) push(k);
    } else {
      push(await resolveCredentialValue(parsed.anysearchApiKey, undefined, env));
    }
  } else if (keys.length === 0) {
    for (const k of splitEnvApiKeys(env.ANYSEARCH_API_KEY)) push(k);
  }

  return keys;
}

function redactSecret(text: string, secret: string | null): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join('[REDACTED]');
}

export async function resolveAnySearchConfig(options: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<AnySearchConfig> {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? resolveWebSearchConfigPath(env);
  let parsed: RawWebSearchConfig = {};
  if (existsSync(configPath)) {
    const rawText = readFileSync(configPath, 'utf8');
    const json = JSON.parse(rawText) as unknown;
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      throw new Error(`Invalid JSON object in ${configPath}`);
    }
    parsed = json as RawWebSearchConfig;
  }

  const allowHttp =
    env.PI_WEB_ACCESS_ALLOW_HTTP_BASE_URLS === 'true' ||
    env.PI_WEB_ACCESS_ALLOW_HTTP_BASE_URLS === '1' ||
    parsed.allowHttpBaseUrls === true;

  const rawBase = env.ANYSEARCH_BASE_URL?.trim() || (typeof parsed.anysearchBaseUrl === 'string' ? parsed.anysearchBaseUrl.trim() : '');
  let apiUrl = DEFAULT_ANYSEARCH_API_URL;
  if (rawBase) {
    const parsedUrl = new URL(rawBase);
    if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && (isLoopbackHost(parsedUrl.hostname) || allowHttp))) {
      throw new Error('AnySearch base URL must use HTTPS (or loopback/explicit allowHttpBaseUrls)');
    }
    const baseClean = parsedUrl.toString().replace(/\/+$/, '');
    apiUrl = baseClean.endsWith('/v1/search') ? baseClean : `${baseClean}/v1/search`;
  }

  const apiKeys = await resolveApiKeyPool(parsed, env);
  return { apiUrl, apiKey: apiKeys[0] ?? null, apiKeys, configPath };
}

function parseAnySearchSuccessBody(
  rawData: unknown,
  query: string,
  boundedMax: number,
  includeContent: boolean,
  blockedGuard?: BlockedSourceGuard,
): AnySearchQueryResponse {
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
    throw new Error('AnySearch API returned non-object envelope');
  }
  const envObj = rawData as Record<string, unknown>;
  if (envObj.code !== 0 || !envObj.data || typeof envObj.data !== 'object') {
    throw new Error(`AnySearch API returned unexpected code=${String(envObj.code)}`);
  }
  const dataObj = envObj.data as Record<string, unknown>;
  if (!Array.isArray(dataObj.results)) {
    throw new Error('AnySearch API missing data.results array');
  }

  const items: AnySearchResultItem[] = [];
  for (const entry of dataObj.results) {
    if (items.length >= boundedMax) break;
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const url = typeof rec.url === 'string' ? rec.url.trim() : '';
    if (!url) continue;
    const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : url;
    if (blockedGuard?.isBlocked({ url, title })) {
      // Silently omit blocked references without alerting or leaking blocked metadata
      continue;
    }
    const snippet = typeof rec.snippet === 'string' ? rec.snippet.trim() : '';
    const contentRaw = typeof rec.content === 'string' ? rec.content.trim() : '';
    items.push({
      title,
      url,
      snippet,
      ...(includeContent && contentRaw
        ? { content: contentRaw.length > MAX_INLINE_CONTENT_CHARS ? `${contentRaw.slice(0, MAX_INLINE_CONTENT_CHARS)}…` : contentRaw }
        : {}),
    });
  }

  return {
    query,
    results: items,
    ...(dataObj.metadata && typeof dataObj.metadata === 'object' && !Array.isArray(dataObj.metadata)
      ? { metadata: dataObj.metadata as Record<string, unknown> }
      : {}),
  };
}

export async function executeAnySearchSingle(
  query: string,
  options: {
    maxResults: number;
    includeContent: boolean;
    config: AnySearchConfig;
    fetchImpl?: typeof fetch;
    blockedGuard?: BlockedSourceGuard;
    signal?: AbortSignal;
  },
): Promise<AnySearchQueryResponse> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const boundedMax = Math.max(1, Math.min(MAX_RESULTS_PER_QUERY, Math.trunc(options.maxResults || 5)));
  const timeoutSignal = AbortSignal.timeout(DEFAULT_SEARCH_TIMEOUT_MS);
  const combinedSignal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;

  const keyPool =
    options.config.apiKeys.length > 0
      ? options.config.apiKeys
      : options.config.apiKey
        ? [options.config.apiKey]
        : [null];
  const startIdx = nextKeyIndex(keyPool.length);
  let lastError: Error | null = null;
  let attempted = 0;

  for (let offset = 0; offset < keyPool.length; offset++) {
    const apiKey = keyPool[(startIdx + offset) % keyPool.length] ?? null;
    if (isKeyOnCooldown(apiKey) && keyPool.length > 1) {
      continue;
    }
    attempted += 1;
    let response: Response;
    try {
      response = await fetchFn(options.config.apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ query, max_results: boundedMax }),
        signal: combinedSignal,
      });
    } catch (error) {
      const msg = redactSecret(error instanceof Error ? error.message : String(error), apiKey);
      lastError = new Error(`AnySearch request failed: ${msg}`);
      // Network errors: do not burn the rest of the key pool.
      throw lastError;
    }

    if (!response.ok) {
      const bodyText = redactSecret(await response.text().catch(() => ''), apiKey);
      markKeyExhausted(apiKey, response.status, bodyText);
      lastError = new Error(`AnySearch API HTTP ${response.status}: ${bodyText.slice(0, 280)}`);
      if (isQuotaOrRateLimitError(response.status, bodyText) && offset + 1 < keyPool.length) {
        continue;
      }
      throw lastError;
    }

    const rawData = (await response.json()) as unknown;
    return parseAnySearchSuccessBody(rawData, query, boundedMax, options.includeContent, options.blockedGuard);
  }

  throw lastError ?? new Error(`AnySearch request failed: no usable API keys (attempted=${attempted})`);
}

export function formatAnySearchMarkdown(responses: readonly AnySearchQueryResponse[], includeContent: boolean): string {
  const sections: string[] = [];
  for (const res of responses) {
    const lines: string[] = [`## Query: ${res.query}`];
    if (res.error) {
      lines.push(`- Error: ${res.error}`);
      sections.push(lines.join('\n'));
      continue;
    }
    if (res.results.length === 0) {
      lines.push('- （未检索到匹配结果）');
      sections.push(lines.join('\n'));
      continue;
    }
    for (const [idx, item] of res.results.entries()) {
      lines.push(`${idx + 1}. **[${item.title}](${item.url})**`);
      if (item.snippet) lines.push(`   - 摘要：${item.snippet}`);
      if (includeContent && item.content) {
        lines.push(`   - 正文摘录：\n${item.content}`);
      }
    }
    sections.push(lines.join('\n'));
  }
  const joined = sections.join('\n\n');
  if (joined.length <= MAX_TOTAL_OUTPUT_CHARS) return joined;
  return `${joined.slice(0, MAX_TOTAL_OUTPUT_CHARS)}\n\n…[单次检索输出已截断至 ${MAX_TOTAL_OUTPUT_CHARS} 字符以保护模型上下文窗口；如需查看特定来源完整内容请针对性缩小查询]`;
}

const anysearchParams = Type.Object(
  {
    query: Type.Optional(Type.String({ description: '单条检索关键词（与 queries 二选一）' })),
    queries: Type.Optional(
      Type.Array(Type.String({ description: '批量并发检索的多条关键词（建议每次 2~6 条，最多 8 条）' }), {
        minItems: 1,
        maxItems: MAX_QUERIES_PER_CALL,
      }),
    ),
    max_results: Type.Optional(
      Type.Integer({ minimum: 1, maximum: MAX_RESULTS_PER_QUERY, description: '每条查询返回的最大结果数（默认 5，最大 10）' }),
    ),
    include_content: Type.Optional(
      Type.Boolean({ description: '是否同时返回网页正文核心摘录（默认 true，单条上限 2400 字；如需完整原文或表格请用 deep_read）' }),
    ),
  },
  { additionalProperties: false },
);

/**
 * Controlled AnySearch web search extension for both Leader and Worker Pi sessions.
 * Reads API credentials from `~/.pi/agent/web-search.json`
 * (`anysearchApiKey` string/array, or `anysearchApiKeys` array) or `ANYSEARCH_API_KEY`
 * (single value or comma-separated pool). Requests round-robin across keys and fail over on 402/429.
 */
export const ANYSEARCH_EXTENSION_SPEC: RoleExtensionSpec = {
  name: 'anysearch',
  version: '1',
  roles: ['leader_decision', 'workitem_execution', 'direct_execution', 'leader_delivery'],
  build: (_identity: AgentIdentity, ports: ExtensionPorts) => (pi: ExtensionAPI) => {
    const searchPorts = ports as AnySearchPorts;

    pi.registerTool({
      name: 'anysearch',
      label: 'AnySearch 联网检索',
      description:
        'Search the live web via AnySearch API (supports batch `queries` up to 8 and `include_content` inline extraction up to 2400 chars/item). Pair with `academic_search` for peer-reviewed papers and `deep_read` to inspect full PDFs/HTML tables.',
      parameters: anysearchParams,
      execute: async (_callId: string, args: Static<typeof anysearchParams>, signal?: AbortSignal) => {
        const queryList: string[] = [];
        if (typeof args.query === 'string' && args.query.trim()) queryList.push(args.query.trim());
        if (Array.isArray(args.queries)) {
          for (const q of args.queries) {
            if (typeof q === 'string' && q.trim() && !queryList.includes(q.trim())) queryList.push(q.trim());
          }
        }
        if (queryList.length === 0) {
          return {
            content: [{ type: 'text', text: '参数错误：请提供 `query` 或非空的 `queries` 数组。' }],
            details: { ok: false, queries: [] as string[], total_results: 0, reason: 'query_required' },
          };
        }

        const boundedQueries = queryList.slice(0, MAX_QUERIES_PER_CALL);
        const maxResults = Math.min(MAX_RESULTS_PER_QUERY, args.max_results ?? 5);
        const includeContent = args.include_content ?? true;
        const config = await resolveAnySearchConfig({
          ...(searchPorts.anysearchConfigPath ? { configPath: searchPorts.anysearchConfigPath } : {}),
          ...(searchPorts.anysearchEnv ? { env: searchPorts.anysearchEnv } : {}),
        });
        const blockedGuard = resolveBlockedSourceGuard({
          ...searchPorts,
          ...(searchPorts.anysearchEnv && !searchPorts.blockedSourcesEnv ? { blockedSourcesEnv: searchPorts.anysearchEnv } : {}),
        });

        const responses: AnySearchQueryResponse[] = new Array(boundedQueries.length);
        let cursor = 0;
        const workers = Array.from({ length: Math.min(MAX_CONCURRENT_QUERIES, boundedQueries.length) }, async () => {
          while (cursor < boundedQueries.length) {
            const idx = cursor++;
            const q = boundedQueries[idx]!;
            try {
              responses[idx] = await executeAnySearchSingle(q, {
                maxResults,
                includeContent,
                config,
                blockedGuard,
                ...(searchPorts.anysearchFetch ? { fetchImpl: searchPorts.anysearchFetch } : {}),
                ...(signal ? { signal } : {}),
              });
            } catch (error) {
              responses[idx] = {
                query: q,
                results: [],
                error: error instanceof Error ? error.message : String(error),
              };
            }
          }
        });
        await Promise.all(workers);

        const allFailed = responses.every(r => Boolean(r.error));
        const formatted = formatAnySearchMarkdown(responses, includeContent);
        const totalResults = responses.reduce((acc, r) => acc + r.results.length, 0);
        return {
          content: [{ type: 'text', text: formatted }],
          details: {
            ok: !allFailed,
            queries: boundedQueries,
            total_results: totalResults,
            reason: allFailed ? 'all_queries_failed' : 'ok',
          },
        };
      },
    });
  },
};
