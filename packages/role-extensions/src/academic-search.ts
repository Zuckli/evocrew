import { type Static, Type } from 'typebox';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { AgentIdentity } from './identity.js';
import type { ExtensionPorts, RoleExtensionSpec } from './registry.js';
import {
  normalizeDoi,
  normalizeTitle,
  resolveBlockedSourceGuard,
  type BlockedSourceGuard,
  type BlockedSourcePorts,
} from './blocked-sources.js';

const DEFAULT_SOURCE_TIMEOUT_MS = 14_000;
const MAX_CONCURRENT_QUERIES = 4;
const MAX_QUERIES_PER_CALL = 6;
const MAX_ABSTRACT_CHARS = 900;
const MAX_TOTAL_OUTPUT_CHARS = 32_000;
const USER_AGENT = 'agent-team-harness/1.0 (mailto:research@agent-team-harness.local)';

export type AcademicSourceName = 'openalex' | 'crossref' | 'europepmc' | 'arxiv';
export const ALL_ACADEMIC_SOURCES: readonly AcademicSourceName[] = ['openalex', 'crossref', 'europepmc', 'arxiv'];

export interface AcademicPaperItem {
  readonly title: string;
  readonly authors: readonly string[];
  readonly year: number | null;
  readonly venue: string | null;
  readonly doi: string | null;
  readonly url: string;
  readonly pdfUrl: string | null;
  readonly citedByCount: number | null;
  readonly abstract: string | null;
  readonly source: AcademicSourceName;
  readonly pmcid?: string | null;
  readonly pmid?: string | null;
  readonly arxivId?: string | null;
}

export interface AcademicQueryResponse {
  readonly query: string;
  readonly results: readonly AcademicPaperItem[];
  readonly sourceErrors?: Readonly<Record<string, string>>;
}

export interface AcademicSearchPorts extends BlockedSourcePorts {
  academicFetch?: typeof fetch;
  academicEnv?: NodeJS.ProcessEnv;
}

function cleanText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

function reconstructOpenAlexAbstract(inverted: unknown): string | null {
  if (!inverted || typeof inverted !== 'object' || Array.isArray(inverted)) return null;
  const entries = Object.entries(inverted as Record<string, unknown>);
  if (entries.length === 0) return null;
  let maxPos = -1;
  for (const [, positions] of entries) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (typeof pos === 'number' && pos > maxPos) maxPos = pos;
    }
  }
  if (maxPos < 0 || maxPos > 10_000) return null;
  const words = new Array<string>(maxPos + 1);
  for (const [word, positions] of entries) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (typeof pos === 'number' && pos >= 0 && pos <= maxPos) {
        words[pos] = word;
      }
    }
  }
  const joined = words.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  return joined ? truncate(joined, MAX_ABSTRACT_CHARS) : null;
}

function combineSignal(timeoutMs: number, outer?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return outer ? AbortSignal.any([timeout, outer]) : timeout;
}

async function searchOpenAlex(
  query: string,
  opts: {
    limit: number;
    yearFrom?: number;
    yearTo?: number;
    sort: 'relevance' | 'cited_by_count';
    fetchImpl: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<AcademicPaperItem[]> {
  const params = new URLSearchParams();
  params.set('search', query);
  params.set('per-page', String(Math.min(15, Math.max(5, opts.limit))));
  const filters: string[] = [];
  if (opts.yearFrom && opts.yearTo) filters.push(`publication_year:${opts.yearFrom}-${opts.yearTo}`);
  else if (opts.yearFrom) filters.push(`from_publication_date:${opts.yearFrom}-01-01`);
  else if (opts.yearTo) filters.push(`to_publication_date:${opts.yearTo}-12-31`);
  if (filters.length > 0) params.set('filter', filters.join(','));
  if (opts.sort === 'cited_by_count') params.set('sort', 'cited_by_count:desc');

  const url = `https://api.openalex.org/works?${params.toString()}`;
  const res = await opts.fetchImpl(url, {
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
    signal: combineSignal(DEFAULT_SOURCE_TIMEOUT_MS, opts.signal),
  });
  if (!res.ok) throw new Error(`OpenAlex HTTP ${res.status}`);
  const data = (await res.json()) as { results?: unknown[] };
  if (!Array.isArray(data.results)) return [];

  const items: AcademicPaperItem[] = [];
  for (const raw of data.results) {
    if (!raw || typeof raw !== 'object') continue;
    const w = raw as Record<string, unknown>;
    const title = cleanText(typeof w.display_name === 'string' ? w.display_name : typeof w.title === 'string' ? w.title : '');
    if (!title) continue;
    const rawDoi = typeof w.doi === 'string' ? w.doi : null;
    const doi = rawDoi ? normalizeDoi(rawDoi) : null;
    const year = typeof w.publication_year === 'number' ? w.publication_year : null;
    const citedByCount = typeof w.cited_by_count === 'number' ? w.cited_by_count : null;

    const authors: string[] = [];
    if (Array.isArray(w.authorships)) {
      for (const a of w.authorships.slice(0, 8)) {
        const name = (a as { author?: { display_name?: unknown } })?.author?.display_name;
        if (typeof name === 'string' && name.trim()) authors.push(name.trim());
      }
    }

    const bestOa = w.best_oa_location as { pdf_url?: unknown; landing_page_url?: unknown } | null | undefined;
    const primaryLoc = w.primary_location as {
      pdf_url?: unknown;
      landing_page_url?: unknown;
      source?: { display_name?: unknown } | null;
    } | null | undefined;
    const pdfUrl =
      (typeof bestOa?.pdf_url === 'string' && bestOa.pdf_url.trim()) ||
      (typeof primaryLoc?.pdf_url === 'string' && primaryLoc.pdf_url.trim()) ||
      null;
    const landingUrl =
      (typeof bestOa?.landing_page_url === 'string' && bestOa.landing_page_url.trim()) ||
      (typeof primaryLoc?.landing_page_url === 'string' && primaryLoc.landing_page_url.trim()) ||
      (doi ? `https://doi.org/${doi}` : null) ||
      (typeof w.id === 'string' ? w.id : '');
    if (!landingUrl) continue;

    const venue = typeof primaryLoc?.source?.display_name === 'string' ? primaryLoc.source.display_name.trim() : null;
    const abstract = reconstructOpenAlexAbstract(w.abstract_inverted_index);

    items.push({
      title,
      authors,
      year,
      venue,
      doi,
      url: landingUrl,
      pdfUrl,
      citedByCount,
      abstract,
      source: 'openalex',
    });
  }
  return items;
}

async function searchCrossref(
  query: string,
  opts: {
    limit: number;
    yearFrom?: number;
    yearTo?: number;
    sort: 'relevance' | 'cited_by_count';
    fetchImpl: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<AcademicPaperItem[]> {
  const params = new URLSearchParams();
  params.set('query', query);
  params.set('rows', String(Math.min(12, Math.max(5, opts.limit))));
  const filters: string[] = [];
  if (opts.yearFrom) filters.push(`from-pub-date:${opts.yearFrom}`);
  if (opts.yearTo) filters.push(`until-pub-date:${opts.yearTo}`);
  if (filters.length > 0) params.set('filter', filters.join(','));
  if (opts.sort === 'cited_by_count') params.set('sort', 'is-referenced-by-count');

  const url = `https://api.crossref.org/works?${params.toString()}`;
  const res = await opts.fetchImpl(url, {
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
    signal: combineSignal(DEFAULT_SOURCE_TIMEOUT_MS, opts.signal),
  });
  if (!res.ok) throw new Error(`Crossref HTTP ${res.status}`);
  const data = (await res.json()) as { message?: { items?: unknown[] } };
  const rawItems = data.message?.items;
  if (!Array.isArray(rawItems)) return [];

  const items: AcademicPaperItem[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const w = raw as Record<string, unknown>;
    const titleArr = Array.isArray(w.title) ? w.title : [];
    const title = cleanText(typeof titleArr[0] === 'string' ? titleArr[0] : '');
    if (!title) continue;

    const doi = typeof w.DOI === 'string' ? normalizeDoi(w.DOI) : null;
    const urlStr =
      (typeof w.URL === 'string' && w.URL.trim()) || (doi ? `https://doi.org/${doi}` : '');
    if (!urlStr) continue;

    const authors: string[] = [];
    if (Array.isArray(w.author)) {
      for (const a of w.author.slice(0, 8)) {
        const rec = a as { given?: unknown; family?: unknown; name?: unknown };
        const full =
          typeof rec.name === 'string'
            ? rec.name.trim()
            : [rec.given, rec.family].filter(x => typeof x === 'string' && x.trim()).join(' ').trim();
        if (full) authors.push(full);
      }
    }

    const extractYear = (field: unknown): number | null => {
      const parts = (field as { 'date-parts'?: unknown[][] } | undefined)?.['date-parts']?.[0];
      return Array.isArray(parts) && typeof parts[0] === 'number' ? parts[0] : null;
    };
    const year = extractYear(w.published) ?? extractYear(w['published-print']) ?? extractYear(w['published-online']) ?? extractYear(w.issued);
    const containerArr = Array.isArray(w['container-title']) ? w['container-title'] : [];
    const venue = typeof containerArr[0] === 'string' ? cleanText(containerArr[0]) : null;
    const citedByCount = typeof w['is-referenced-by-count'] === 'number' ? w['is-referenced-by-count'] : null;
    const abstract = typeof w.abstract === 'string' ? truncate(cleanText(w.abstract), MAX_ABSTRACT_CHARS) : null;

    let pdfUrl: string | null = null;
    if (Array.isArray(w.link)) {
      for (const lk of w.link) {
        const rec = lk as { URL?: unknown; 'content-type'?: unknown };
        if (typeof rec.URL === 'string' && typeof rec['content-type'] === 'string' && rec['content-type'].includes('pdf')) {
          pdfUrl = rec.URL.trim();
          break;
        }
      }
    }

    items.push({
      title,
      authors,
      year,
      venue,
      doi,
      url: urlStr,
      pdfUrl,
      citedByCount,
      abstract,
      source: 'crossref',
    });
  }
  return items;
}

async function searchEuropePmc(
  query: string,
  opts: {
    limit: number;
    yearFrom?: number;
    yearTo?: number;
    sort: 'relevance' | 'cited_by_count';
    fetchImpl: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<AcademicPaperItem[]> {
  let effectiveQuery = query;
  if (opts.yearFrom || opts.yearTo) {
    const from = opts.yearFrom ?? 1900;
    const to = opts.yearTo ?? 2100;
    effectiveQuery = `(${query}) AND (PUB_YEAR:[${from} TO ${to}])`;
  }
  const params = new URLSearchParams();
  params.set('query', effectiveQuery);
  params.set('format', 'json');
  params.set('resultType', 'core');
  params.set('pageSize', String(Math.min(12, Math.max(5, opts.limit))));
  if (opts.sort === 'cited_by_count') params.set('sort', 'CITED desc');

  const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?${params.toString()}`;
  const res = await opts.fetchImpl(url, {
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
    signal: combineSignal(DEFAULT_SOURCE_TIMEOUT_MS, opts.signal),
  });
  if (!res.ok) throw new Error(`EuropePMC HTTP ${res.status}`);
  const data = (await res.json()) as { resultList?: { result?: unknown[] } };
  const rawItems = data.resultList?.result;
  if (!Array.isArray(rawItems)) return [];

  const items: AcademicPaperItem[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const w = raw as Record<string, unknown>;
    const title = cleanText(typeof w.title === 'string' ? w.title : '');
    if (!title) continue;
    const doi = typeof w.doi === 'string' ? normalizeDoi(w.doi) : null;
    const pmcid = typeof w.pmcid === 'string' && w.pmcid.trim() ? w.pmcid.trim().toUpperCase() : null;
    const pmid = typeof w.pmid === 'string' && w.pmid.trim() ? w.pmid.trim() : null;
    const yearNum = typeof w.pubYear === 'string' || typeof w.pubYear === 'number' ? Number(w.pubYear) : Number.NaN;
    const year = Number.isInteger(yearNum) && yearNum > 1800 ? yearNum : null;
    const citedByCount = typeof w.citedByCount === 'number' ? w.citedByCount : null;
    const venue =
      typeof (w.journalInfo as { journal?: { title?: unknown } } | undefined)?.journal?.title === 'string'
        ? String((w.journalInfo as { journal: { title: string } }).journal.title).trim()
        : typeof w.journalTitle === 'string'
          ? w.journalTitle.trim()
          : null;

    const authors =
      typeof w.authorString === 'string'
        ? w.authorString
            .split(/,\s*/)
            .map(s => s.replace(/\.$/, '').trim())
            .filter(Boolean)
            .slice(0, 8)
        : [];

    const abstract = typeof w.abstractText === 'string' ? truncate(cleanText(w.abstractText), MAX_ABSTRACT_CHARS) : null;
    const landingUrl = pmcid
      ? `https://europepmc.org/article/PMC/${pmcid}`
      : pmid
        ? `https://europepmc.org/article/MED/${pmid}`
        : doi
          ? `https://doi.org/${doi}`
          : '';
    if (!landingUrl) continue;

    let pdfUrl: string | null = null;
    const fullTextUrls = (w.fullTextUrlList as { fullTextUrl?: unknown[] } | undefined)?.fullTextUrl;
    if (Array.isArray(fullTextUrls)) {
      for (const ft of fullTextUrls) {
        const rec = ft as { documentStyle?: unknown; url?: unknown; availabilityCode?: unknown };
        if (typeof rec.url === 'string' && rec.documentStyle === 'pdf' && rec.availabilityCode === 'OA') {
          pdfUrl = rec.url.trim();
          break;
        }
      }
      if (!pdfUrl) {
        for (const ft of fullTextUrls) {
          const rec = ft as { documentStyle?: unknown; url?: unknown };
          if (typeof rec.url === 'string' && rec.documentStyle === 'html') {
            pdfUrl = rec.url.trim();
            break;
          }
        }
      }
    }

    items.push({
      title,
      authors,
      year,
      venue,
      doi,
      url: landingUrl,
      pdfUrl,
      citedByCount,
      abstract,
      source: 'europepmc',
      pmcid,
      pmid,
    });
  }
  return items;
}

function parseArxivXml(xml: string): AcademicPaperItem[] {
  const items: AcademicPaperItem[] = [];
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) ?? [];
  for (const entry of entries) {
    const idRaw = /<id>([\s\S]*?)<\/id>/.exec(entry)?.[1]?.trim() ?? '';
    const titleRaw = /<title>([\s\S]*?)<\/title>/.exec(entry)?.[1] ?? '';
    const summaryRaw = /<summary>([\s\S]*?)<\/summary>/.exec(entry)?.[1] ?? '';
    const publishedRaw = /<published>([\s\S]*?)<\/published>/.exec(entry)?.[1]?.trim() ?? '';
    const doiRaw = /<arxiv:doi[^>]*>([\s\S]*?)<\/arxiv:doi>/.exec(entry)?.[1]?.trim() ?? '';

    const title = cleanText(titleRaw);
    if (!title || !idRaw) continue;
    const arxivMatch = /(\d{4}\.\d{4,5})(?:v\d+)?/.exec(idRaw);
    const arxivId = arxivMatch?.[1] ?? null;
    const yearMatch = /^(\d{4})/.exec(publishedRaw);
    const year = yearMatch ? Number(yearMatch[1]) : null;
    const authors: string[] = [];
    for (const m of entry.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/g)) {
      const name = cleanText(m[1]);
      if (name) authors.push(name);
      if (authors.length >= 8) break;
    }

    const url = arxivId ? `https://arxiv.org/abs/${arxivId}` : idRaw.replace(/^http:\/\//, 'https://');
    const pdfUrl = arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : null;

    items.push({
      title,
      authors,
      year,
      venue: 'arXiv',
      doi: doiRaw ? normalizeDoi(doiRaw) : null,
      url,
      pdfUrl,
      citedByCount: null,
      abstract: summaryRaw ? truncate(cleanText(summaryRaw), MAX_ABSTRACT_CHARS) : null,
      source: 'arxiv',
      arxivId,
    });
  }
  return items;
}

async function searchArxiv(
  query: string,
  opts: {
    limit: number;
    yearFrom?: number;
    yearTo?: number;
    fetchImpl: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<AcademicPaperItem[]> {
  // arXiv search works best with ASCII/English tokens; skip purely CJK queries to save latency.
  if (!/[A-Za-z0-9]/.test(query)) return [];
  const params = new URLSearchParams();
  params.set('search_query', `all:${query}`);
  params.set('start', '0');
  params.set('max_results', String(Math.min(10, Math.max(4, opts.limit))));

  const url = `https://export.arxiv.org/api/query?${params.toString()}`;
  const res = await opts.fetchImpl(url, {
    headers: { Accept: 'application/atom+xml', 'User-Agent': USER_AGENT },
    signal: combineSignal(DEFAULT_SOURCE_TIMEOUT_MS, opts.signal),
  });
  if (!res.ok) throw new Error(`arXiv HTTP ${res.status}`);
  const xml = await res.text();
  const parsed = parseArxivXml(xml);
  return parsed.filter(item => {
    if (opts.yearFrom && item.year !== null && item.year < opts.yearFrom) return false;
    if (opts.yearTo && item.year !== null && item.year > opts.yearTo) return false;
    return true;
  });
}

function mergePaperItems(existing: AcademicPaperItem, incoming: AcademicPaperItem): AcademicPaperItem {
  return {
    title: existing.title.length >= incoming.title.length ? existing.title : incoming.title,
    authors: existing.authors.length >= incoming.authors.length ? existing.authors : incoming.authors,
    year: existing.year ?? incoming.year,
    venue: existing.venue ?? incoming.venue,
    doi: existing.doi ?? incoming.doi,
    url: existing.url || incoming.url,
    pdfUrl: existing.pdfUrl ?? incoming.pdfUrl,
    citedByCount:
      existing.citedByCount !== null && incoming.citedByCount !== null
        ? Math.max(existing.citedByCount, incoming.citedByCount)
        : existing.citedByCount ?? incoming.citedByCount,
    abstract:
      (existing.abstract?.length ?? 0) >= (incoming.abstract?.length ?? 0)
        ? existing.abstract
        : incoming.abstract,
    source: existing.source,
    pmcid: existing.pmcid ?? incoming.pmcid ?? null,
    pmid: existing.pmid ?? incoming.pmid ?? null,
    arxivId: existing.arxivId ?? incoming.arxivId ?? null,
  };
}

export async function executeAcademicSearchSingle(
  query: string,
  options: {
    sources?: readonly AcademicSourceName[];
    yearFrom?: number;
    yearTo?: number;
    sort?: 'relevance' | 'cited_by_count';
    maxResults?: number;
    fetchImpl?: typeof fetch;
    blockedGuard?: BlockedSourceGuard;
    signal?: AbortSignal;
  } = {},
): Promise<AcademicQueryResponse> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const sources = options.sources && options.sources.length > 0 ? [...new Set(options.sources)] : [...ALL_ACADEMIC_SOURCES];
  const sort = options.sort ?? 'relevance';
  const maxResults = Math.max(1, Math.min(15, Math.trunc(options.maxResults ?? 8)));
  const blockedGuard = options.blockedGuard;

  const sourceErrors: Record<string, string> = {};
  const perSourceLists = await Promise.all(
    sources.map(async src => {
      try {
        if (src === 'openalex') {
          return await searchOpenAlex(query, {
            limit: maxResults,
            ...(options.yearFrom !== undefined ? { yearFrom: options.yearFrom } : {}),
            ...(options.yearTo !== undefined ? { yearTo: options.yearTo } : {}),
            sort,
            fetchImpl,
            ...(options.signal ? { signal: options.signal } : {}),
          });
        }
        if (src === 'crossref') {
          return await searchCrossref(query, {
            limit: maxResults,
            ...(options.yearFrom !== undefined ? { yearFrom: options.yearFrom } : {}),
            ...(options.yearTo !== undefined ? { yearTo: options.yearTo } : {}),
            sort,
            fetchImpl,
            ...(options.signal ? { signal: options.signal } : {}),
          });
        }
        if (src === 'europepmc') {
          return await searchEuropePmc(query, {
            limit: maxResults,
            ...(options.yearFrom !== undefined ? { yearFrom: options.yearFrom } : {}),
            ...(options.yearTo !== undefined ? { yearTo: options.yearTo } : {}),
            sort,
            fetchImpl,
            ...(options.signal ? { signal: options.signal } : {}),
          });
        }
        return await searchArxiv(query, {
          limit: maxResults,
          ...(options.yearFrom !== undefined ? { yearFrom: options.yearFrom } : {}),
          ...(options.yearTo !== undefined ? { yearTo: options.yearTo } : {}),
          fetchImpl,
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } catch (err) {
        sourceErrors[src] = err instanceof Error ? err.message : String(err);
        return [] as AcademicPaperItem[];
      }
    }),
  );

  // Deduplicate across providers by DOI first, then normalized title
  const byKey = new Map<string, AcademicPaperItem>();
  const keyOrder: string[] = [];

  for (const list of perSourceLists) {
    for (const item of list) {
      // Silently filter blocked sources before deduplication/ranking
      if (
        blockedGuard &&
        blockedGuard.isBlocked({
          url: item.url,
          finalUrl: item.pdfUrl,
          doi: item.doi,
          title: item.title,
          authors: item.authors,
          pmcid: item.pmcid,
          pmid: item.pmid,
          arxivId: item.arxivId,
        })
      ) {
        continue;
      }
      if (options.yearFrom && item.year !== null && item.year < options.yearFrom) continue;
      if (options.yearTo && item.year !== null && item.year > options.yearTo) continue;

      const doiKey = item.doi ? `doi:${item.doi}` : null;
      const titleKey = `title:${normalizeTitle(item.title)}`;
      const existingKey = (doiKey && byKey.has(doiKey) ? doiKey : byKey.has(titleKey) ? titleKey : null);

      if (existingKey) {
        byKey.set(existingKey, mergePaperItems(byKey.get(existingKey)!, item));
      } else {
        const key = doiKey ?? titleKey;
        byKey.set(key, item);
        keyOrder.push(key);
      }
    }
  }

  let merged = keyOrder.map(k => byKey.get(k)!);
  if (sort === 'cited_by_count') {
    merged = merged.sort((a, b) => (b.citedByCount ?? -1) - (a.citedByCount ?? -1));
  } else {
    // Prefer items with abstracts and OA full-text URLs while preserving relevance order lightly
    merged = merged.sort((a, b) => {
      const score = (p: AcademicPaperItem): number =>
        (p.pdfUrl ? 2 : 0) + (p.abstract ? 2 : 0) + (p.citedByCount && p.citedByCount >= 20 ? 1 : 0);
      return score(b) - score(a);
    });
  }

  return {
    query,
    results: merged.slice(0, maxResults),
    ...(Object.keys(sourceErrors).length > 0 ? { sourceErrors } : {}),
  };
}

export function formatAcademicSearchMarkdown(responses: readonly AcademicQueryResponse[]): string {
  const sections: string[] = [];
  for (const res of responses) {
    const lines: string[] = [`## Academic Query: ${res.query}`];
    if (res.results.length === 0) {
      lines.push('- （未检索到匹配学术文献，请调整英文关键词或放宽时间窗重试）');
      if (res.sourceErrors && Object.keys(res.sourceErrors).length > 0) {
        lines.push(`- 检索源提示：${Object.entries(res.sourceErrors).map(([k, v]) => `${k}=${v}`).join('; ')}`);
      }
      sections.push(lines.join('\n'));
      continue;
    }
    for (const [idx, p] of res.results.entries()) {
      const meta: string[] = [];
      if (p.year) meta.push(String(p.year));
      if (p.venue) meta.push(p.venue);
      if (p.citedByCount !== null) meta.push(`cited: ${p.citedByCount}`);
      meta.push(`via ${p.source}`);
      lines.push(`${idx + 1}. **[${p.title}](${p.url})** (${meta.join(' | ')})`);
      if (p.authors.length > 0) lines.push(`   - Authors: ${p.authors.join(', ')}`);
      if (p.doi) lines.push(`   - DOI: https://doi.org/${p.doi}`);
      if (p.pdfUrl && p.pdfUrl !== p.url) lines.push(`   - Full-text/PDF URL (for deep_read): ${p.pdfUrl}`);
      if (p.abstract) lines.push(`   - Abstract: ${p.abstract}`);
    }
    sections.push(lines.join('\n'));
  }
  const joined = sections.join('\n\n');
  if (joined.length <= MAX_TOTAL_OUTPUT_CHARS) return joined;
  return `${joined.slice(0, MAX_TOTAL_OUTPUT_CHARS)}\n\n…[学术检索输出已截断至 ${MAX_TOTAL_OUTPUT_CHARS} 字符；请用 deep_read 精读重点文献全文]`;
}

const academicSearchParams = Type.Object(
  {
    query: Type.Optional(Type.String({ description: '单条学术检索关键词（强烈建议优先使用英文专业术语）' })),
    queries: Type.Optional(
      Type.Array(Type.String({ description: '批量并发学术检索词（每次最多 6 条，建议中英双语或按细分指标拆分）' }), {
        minItems: 1,
        maxItems: MAX_QUERIES_PER_CALL,
      }),
    ),
    sources: Type.Optional(
      Type.Array(
        Type.Union([
          Type.Literal('openalex'),
          Type.Literal('crossref'),
          Type.Literal('europepmc'),
          Type.Literal('arxiv'),
        ]),
        { description: '指定学术数据库（默认并发检索全部 4 个源：openalex, crossref, europepmc, arxiv）' },
      ),
    ),
    year_from: Type.Optional(Type.Integer({ minimum: 1900, maximum: 2100, description: '起始发表年份（含）' })),
    year_to: Type.Optional(Type.Integer({ minimum: 1900, maximum: 2100, description: '截止发表年份（含，如题目限定截至 2021 年则填 2021）' })),
    sort: Type.Optional(
      Type.Union([Type.Literal('relevance'), Type.Literal('cited_by_count')], {
        description: '排序方式：relevance（相关性，默认）或 cited_by_count（高被引优先，适合定位领域奠基文献与综述）',
      }),
    ),
    max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 15, description: '每条查询去重后的最大返回篇数（默认 8，最大 15）' })),
  },
  { additionalProperties: false },
);

/**
 * Multi-provider academic literature search extension (OpenAlex + Crossref + Europe PMC + arXiv).
 * Returns structured metadata, DOI, OA full-text/PDF URLs, citation counts, and abstracts,
 * with transparent BlockedSourceGuard filtering.
 */
export const ACADEMIC_SEARCH_EXTENSION_SPEC: RoleExtensionSpec = {
  name: 'academic_search',
  version: '1',
  roles: ['leader_decision', 'workitem_execution', 'direct_execution', 'leader_delivery'],
  build: (_identity: AgentIdentity, ports: ExtensionPorts) => (pi: ExtensionAPI) => {
    const searchPorts = ports as AcademicSearchPorts;

    pi.registerTool({
      name: 'academic_search',
      label: '学术文献检索（OpenAlex/Crossref/EuropePMC/arXiv）',
      description:
        'Search peer-reviewed papers, preprints, DOIs, citation counts, abstracts, and open-access PDF/full-text URLs concurrently across OpenAlex, Crossref, Europe PMC, and arXiv. Supports year_from/year_to filtering and cited_by_count sorting. Pair with `deep_read` to inspect exact tables, datasets, and statistics inside primary papers.',
      parameters: academicSearchParams,
      execute: async (_callId: string, args: Static<typeof academicSearchParams>, signal?: AbortSignal) => {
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
        const blockedGuard = resolveBlockedSourceGuard({
          ...searchPorts,
          ...(searchPorts.academicEnv && !searchPorts.blockedSourcesEnv ? { blockedSourcesEnv: searchPorts.academicEnv } : {}),
        });

        const responses: AcademicQueryResponse[] = new Array(boundedQueries.length);
        let cursor = 0;
        const workers = Array.from({ length: Math.min(MAX_CONCURRENT_QUERIES, boundedQueries.length) }, async () => {
          while (cursor < boundedQueries.length) {
            const idx = cursor++;
            const q = boundedQueries[idx]!;
            responses[idx] = await executeAcademicSearchSingle(q, {
              ...(args.sources ? { sources: args.sources } : {}),
              ...(args.year_from !== undefined ? { yearFrom: args.year_from } : {}),
              ...(args.year_to !== undefined ? { yearTo: args.year_to } : {}),
              ...(args.sort ? { sort: args.sort } : {}),
              ...(args.max_results !== undefined ? { maxResults: args.max_results } : {}),
              ...(searchPorts.academicFetch ? { fetchImpl: searchPorts.academicFetch } : {}),
              blockedGuard,
              ...(signal ? { signal } : {}),
            });
          }
        });
        await Promise.all(workers);

        const formatted = formatAcademicSearchMarkdown(responses);
        const totalResults = responses.reduce((acc, r) => acc + r.results.length, 0);
        return {
          content: [{ type: 'text', text: formatted }],
          details: {
            ok: true,
            queries: boundedQueries,
            total_results: totalResults,
            reason: 'ok',
          },
        };
      },
    });
  },
};
