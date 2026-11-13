import { existsSync, readFileSync, statSync } from 'node:fs';

/**
 * Raw blocked-source descriptor matching DeepResearch Bench II (`content.blocked`),
 * or an array of such entries.
 */
export interface BlockedSourceEntry {
  readonly title?: string | null;
  readonly authors?: readonly string[] | null;
  readonly urls?: readonly string[] | null;
  readonly dois?: readonly string[] | null;
}

export type BlockedSourceSpec = BlockedSourceEntry | readonly BlockedSourceEntry[];

export interface BlockedCheckCandidate {
  readonly url?: string | null | undefined;
  readonly finalUrl?: string | null | undefined;
  readonly doi?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly authors?: readonly string[] | string | null | undefined;
  readonly pmcid?: string | null | undefined;
  readonly pmid?: string | null | undefined;
  readonly arxivId?: string | null | undefined;
}

export interface BlockedSourcePorts {
  readonly blockedSources?: BlockedSourceGuard | BlockedSourceSpec | null;
  readonly blockedSourcesFile?: string | null;
  readonly blockedSourcesEnv?: NodeJS.ProcessEnv;
}

const STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'for', 'to', 'and', 'or', 'by', 'with', 'from', 'at', 'as', 'is', 'are',
  'was', 'were', 'be', 'been', 'being', 'this', 'that', 'these', 'those', 'into', 'over', 'under', 'between',
  'through', 'using', 'based', 'study', 'analysis', 'review', 'case', 'evidence', 'research', 'report',
]);

const URL_TRAILING_SEGMENTS = new Set(['pdf', 'full', 'html', 'htm', 'xml', 'download', 'view', 'abstract', 'abs', 'article', 'text']);
const SIGNIFICANT_QUERY_KEYS = new Set(['id', 'article', 'doi', 'pii', 'pmid', 'pmcid', 'docid', 'paper']);

const DOI_REGEX = /\b(10\.\d{4,9}\/[^\s"'<>?#\])},;]+)/gi;
const ARXIV_URL_OR_ID_REGEX = /(?:arxiv\.org\/(?:abs|pdf|html)\/|arxiv[:\s]+)(\d{4}\.\d{4,5})(?:v\d+)?/gi;
const PMC_REGEX = /\b(PMC\d{6,})\b/gi;
const PUBMED_URL_REGEX = /pubmed\.ncbi\.nlm\.nih\.gov\/(\d{6,10})/gi;
const MDPI_PATH_REGEX = /\/(\d{4}-\d{3}[\dX]\/\d+\/\d+\/\d+)/gi;

function stripDiacritics(input: string): string {
  return input.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

/** Normalize a title for exact/substring/token similarity matching. */
export function normalizeTitle(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/&amp;/g, ' and ')
    .replace(/['’`"“”]/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleTokens(normalizedTitle: string): string[] {
  if (!normalizedTitle) return [];
  const raw = normalizedTitle.split(' ').filter(Boolean);
  const filtered = raw.filter(t => t.length > 1 && !STOPWORDS.has(t));
  return filtered.length >= 2 ? filtered : raw;
}

function extractAuthorSurnames(authors: readonly string[] | string | null | undefined): string[] {
  if (!authors) return [];
  const list: readonly string[] =
    typeof authors === 'string'
      ? authors.split(/[,;&\n]+|\band\b/i).map(s => s.trim()).filter(Boolean)
      : authors;
  const surnames = new Set<string>();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const cleaned = stripDiacritics(raw).toLowerCase().replace(/[^a-z\u4e00-\u9fff\s-]/g, ' ').trim();
    if (!cleaned) continue;
    const parts = cleaned.split(/\s+/).filter(Boolean);
    if (parts.length === 0) continue;
    // Handle both "First Last" and "Last First" / "Last, F." by taking longest token or last token >= 3 chars
    const last = parts[parts.length - 1]!;
    const first = parts[0]!;
    if (last.length >= 3) surnames.add(last);
    if (first.length >= 3 && parts.length <= 2) surnames.add(first);
  }
  return [...surnames];
}

export function normalizeDoi(raw: string): string | null {
  const trimmed = raw
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .replace(/\/(?:pdf|full|html|htm|xml|meta|epdf|abstract)$/i, '')
    .replace(/[.,;:\])}>]+$/g, '')
    .toLowerCase();
  if (!/^10\.\d{4,9}\/\S+$/.test(trimmed)) return null;
  return trimmed;
}

export function extractIdentifiersFromText(text: string): {
  dois: string[];
  arxivIds: string[];
  pmcids: string[];
  pmids: string[];
  mdpiPaths: string[];
} {
  const dois = new Set<string>();
  const arxivIds = new Set<string>();
  const pmcids = new Set<string>();
  const pmids = new Set<string>();
  const mdpiPaths = new Set<string>();

  if (!text) return { dois: [], arxivIds: [], pmcids: [], pmids: [], mdpiPaths: [] };

  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    decoded = text;
  }
  const corpus = decoded === text ? text : `${text}\n${decoded}`;

  for (const match of corpus.matchAll(DOI_REGEX)) {
    const norm = normalizeDoi(match[1] ?? '');
    if (norm) dois.add(norm);
  }
  for (const match of corpus.matchAll(ARXIV_URL_OR_ID_REGEX)) {
    const id = (match[1] ?? '').trim();
    if (id) arxivIds.add(id);
  }
  for (const match of corpus.matchAll(PMC_REGEX)) {
    const id = (match[1] ?? '').toUpperCase();
    if (id) pmcids.add(id);
  }
  for (const match of corpus.matchAll(PUBMED_URL_REGEX)) {
    const id = (match[1] ?? '').trim();
    if (id) pmids.add(id);
  }
  for (const match of corpus.matchAll(MDPI_PATH_REGEX)) {
    const p = (match[1] ?? '').toLowerCase();
    if (p) mdpiPaths.add(p);
  }

  return {
    dois: [...dois],
    arxivIds: [...arxivIds],
    pmcids: [...pmcids],
    pmids: [...pmids],
    mdpiPaths: [...mdpiPaths],
  };
}

export function normalizeUrlKey(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (!host) return null;

  const segments = parsed.pathname
    .split('/')
    .map(s => {
      try {
        return decodeURIComponent(s).trim();
      } catch {
        return s.trim();
      }
    })
    .filter(Boolean);

  while (segments.length > 1) {
    const tail = segments[segments.length - 1]!.toLowerCase();
    if (URL_TRAILING_SEGMENTS.has(tail)) {
      segments.pop();
      continue;
    }
    if (tail.endsWith('.pdf') || tail.endsWith('.html') || tail.endsWith('.htm') || tail.endsWith('.xml')) {
      segments[segments.length - 1] = segments[segments.length - 1]!.replace(/\.(pdf|html|htm|xml)$/i, '');
    }
    break;
  }

  const keptQuery: string[] = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const kl = k.toLowerCase();
    if (SIGNIFICANT_QUERY_KEYS.has(kl) && v.trim()) {
      keptQuery.push(`${kl}=${v.trim().toLowerCase()}`);
    }
  }
  keptQuery.sort();

  const pathPart = segments.join('/').toLowerCase();
  const queryPart = keptQuery.length > 0 ? `?${keptQuery.join('&')}` : '';
  return `${host}/${pathPart}${queryPart}`.replace(/\/+$/, '');
}

interface CompiledTitleRule {
  readonly normalized: string;
  readonly tokens: readonly string[];
  readonly tokenSet: ReadonlySet<string>;
  readonly authorSurnames: ReadonlySet<string>;
}

export class BlockedSourceGuard {
  private readonly urlKeys = new Set<string>();
  private readonly dois = new Set<string>();
  private readonly arxivIds = new Set<string>();
  private readonly pmcids = new Set<string>();
  private readonly pmids = new Set<string>();
  private readonly mdpiPaths = new Set<string>();
  private readonly titleRules: CompiledTitleRule[] = [];

  constructor(spec?: BlockedSourceSpec | null) {
    if (!spec) return;
    const entries: readonly BlockedSourceEntry[] = Array.isArray(spec) ? spec : [spec];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      if (Array.isArray(entry.urls)) {
        for (const u of entry.urls) {
          if (typeof u !== 'string' || !u.trim()) continue;
          const key = normalizeUrlKey(u);
          if (key) this.urlKeys.add(key);
          const ids = extractIdentifiersFromText(u);
          for (const d of ids.dois) this.dois.add(d);
          for (const a of ids.arxivIds) this.arxivIds.add(a);
          for (const p of ids.pmcids) this.pmcids.add(p);
          for (const pm of ids.pmids) this.pmids.add(pm);
          for (const m of ids.mdpiPaths) this.mdpiPaths.add(m);
        }
      }
      if (Array.isArray(entry.dois)) {
        for (const d of entry.dois) {
          if (typeof d !== 'string') continue;
          const norm = normalizeDoi(d);
          if (norm) this.dois.add(norm);
        }
      }
      if (typeof entry.title === 'string' && entry.title.trim()) {
        const normalized = normalizeTitle(entry.title);
        if (normalized.length >= 8) {
          const tokens = titleTokens(normalized);
          const authorSurnames = new Set(extractAuthorSurnames(entry.authors));
          this.titleRules.push({
            normalized,
            tokens,
            tokenSet: new Set(tokens),
            authorSurnames,
          });
        }
      }
    }
  }

  get isEmpty(): boolean {
    return (
      this.urlKeys.size === 0 &&
      this.dois.size === 0 &&
      this.arxivIds.size === 0 &&
      this.pmcids.size === 0 &&
      this.pmids.size === 0 &&
      this.mdpiPaths.size === 0 &&
      this.titleRules.length === 0
    );
  }

  private matchesUrl(rawUrl: string | null | undefined): boolean {
    if (!rawUrl || !rawUrl.trim()) return false;
    const key = normalizeUrlKey(rawUrl);
    if (key) {
      if (this.urlKeys.has(key)) return true;
      for (const blockedKey of this.urlKeys) {
        if (blockedKey.includes('/') && (key.startsWith(`${blockedKey}/`) || key.startsWith(`${blockedKey}?`))) {
          return true;
        }
      }
    }
    return this.matchesIdentifiersInText(rawUrl);
  }

  private matchesIdentifiersInText(text: string): boolean {
    const ids = extractIdentifiersFromText(text);
    for (const d of ids.dois) if (this.dois.has(d)) return true;
    for (const a of ids.arxivIds) if (this.arxivIds.has(a)) return true;
    for (const p of ids.pmcids) if (this.pmcids.has(p)) return true;
    for (const pm of ids.pmids) if (this.pmids.has(pm)) return true;
    for (const m of ids.mdpiPaths) if (this.mdpiPaths.has(m)) return true;
    return false;
  }

  private matchesTitleAndAuthors(
    rawTitle: string | null | undefined,
    rawAuthors: readonly string[] | string | null | undefined,
  ): boolean {
    if (!rawTitle || this.titleRules.length === 0) return false;
    const norm = normalizeTitle(rawTitle);
    if (norm.length < 8) return false;
    const candTokens = titleTokens(norm);
    const candSet = new Set(candTokens);
    const candAuthors = extractAuthorSurnames(rawAuthors);

    for (const rule of this.titleRules) {
      if (norm === rule.normalized) return true;
      // Substring containment for sufficiently long titles (e.g. "Title - PMC" or "Title | MDPI")
      if (rule.normalized.length >= 24 && (norm.includes(rule.normalized) || (norm.length >= 24 && rule.normalized.includes(norm)))) {
        return true;
      }

      if (rule.tokenSet.size >= 3 && candSet.size >= 3) {
        let overlap = 0;
        for (const tok of candSet) {
          if (rule.tokenSet.has(tok)) overlap += 1;
        }
        const union = rule.tokenSet.size + candSet.size - overlap;
        const jaccard = union > 0 ? overlap / union : 0;
        const minCoverage = overlap / Math.min(rule.tokenSet.size, candSet.size);

        if (jaccard >= 0.78) return true;
        if (rule.tokenSet.size >= 4 && minCoverage >= 0.85 && jaccard >= 0.6) return true;

        // Author + moderate title overlap catches translated/abbreviated mirror titles
        if (candAuthors.length > 0 && rule.authorSurnames.size > 0 && minCoverage >= 0.5) {
          let authorHits = 0;
          for (const surname of candAuthors) {
            if (rule.authorSurnames.has(surname)) authorHits += 1;
          }
          const requiredHits = Math.min(2, rule.authorSurnames.size);
          if (authorHits >= requiredHits && overlap >= 3) return true;
        }
      }
    }
    return false;
  }

  isBlocked(candidate: BlockedCheckCandidate): boolean {
    if (this.isEmpty) return false;
    if (this.matchesUrl(candidate.url)) return true;
    if (this.matchesUrl(candidate.finalUrl)) return true;

    if (candidate.doi) {
      const norm = normalizeDoi(candidate.doi);
      if (norm && this.dois.has(norm)) return true;
    }
    if (candidate.arxivId) {
      const cleaned = candidate.arxivId.replace(/^arxiv:/i, '').replace(/v\d+$/i, '').trim();
      if (cleaned && this.arxivIds.has(cleaned)) return true;
    }
    if (candidate.pmcid) {
      const cleaned = candidate.pmcid.trim().toUpperCase();
      if (cleaned && this.pmcids.has(cleaned)) return true;
    }
    if (candidate.pmid) {
      const cleaned = candidate.pmid.trim();
      if (cleaned && this.pmids.has(cleaned)) return true;
    }
    if (this.matchesTitleAndAuthors(candidate.title, candidate.authors)) return true;
    return false;
  }

  /**
   * Command-level guard for shell tools (`curl`, `wget`, `python3`, etc.):
   * checks URLs and literature identifiers embedded in the command string.
   */
  isBlockedBashCommand(command: string): boolean {
    if (this.isEmpty || !command.trim()) return false;
    if (this.matchesIdentifiersInText(command)) return true;
    const urlMatches = command.match(/https?:\/\/[^\s"'<>]+/gi) ?? [];
    for (const raw of urlMatches) {
      const cleaned = raw.replace(/[),;'"`]+$/g, '');
      if (this.matchesUrl(cleaned)) return true;
    }
    return false;
  }
}

export const EMPTY_BLOCKED_SOURCE_GUARD = new BlockedSourceGuard();

/** Neutral error message that never leaks which reference is blocked or why. */
export const NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE =
  'This source is temporarily unavailable or inaccessible. Please consult other independent primary literature.';

const fileGuardCache = new Map<string, { mtimeMs: number; guard: BlockedSourceGuard }>();

/** Load a BlockedSourceGuard from a JSON file with mtime-based hot reload. */
export function loadBlockedSourceGuardFromFile(filePath: string | null | undefined): BlockedSourceGuard {
  const trimmed = filePath?.trim();
  if (!trimmed || !existsSync(trimmed)) return EMPTY_BLOCKED_SOURCE_GUARD;
  try {
    const st = statSync(trimmed);
    const cached = fileGuardCache.get(trimmed);
    if (cached && cached.mtimeMs === st.mtimeMs) return cached.guard;
    const raw = readFileSync(trimmed, 'utf8').trim();
    if (!raw) {
      fileGuardCache.set(trimmed, { mtimeMs: st.mtimeMs, guard: EMPTY_BLOCKED_SOURCE_GUARD });
      return EMPTY_BLOCKED_SOURCE_GUARD;
    }
    const parsed = JSON.parse(raw) as unknown;
    // Support either raw BlockedSourceSpec or `{ blocked: BlockedSourceSpec }` wrapper
    const spec: BlockedSourceSpec | null =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'blocked' in (parsed as Record<string, unknown>)
        ? ((parsed as { blocked?: BlockedSourceSpec | null }).blocked ?? null)
        : (parsed as BlockedSourceSpec);
    const guard = new BlockedSourceGuard(spec);
    fileGuardCache.set(trimmed, { mtimeMs: st.mtimeMs, guard });
    return guard;
  } catch {
    return EMPTY_BLOCKED_SOURCE_GUARD;
  }
}

/** Resolve active BlockedSourceGuard from extension ports or `DRB2_BLOCKED_FILE` env var. */
export function resolveBlockedSourceGuard(ports: BlockedSourcePorts = {}): BlockedSourceGuard {
  if (ports.blockedSources instanceof BlockedSourceGuard) return ports.blockedSources;
  if (ports.blockedSources) return new BlockedSourceGuard(ports.blockedSources);
  const env = ports.blockedSourcesEnv ?? process.env;
  const filePath = ports.blockedSourcesFile ?? env.DRB2_BLOCKED_FILE;
  return loadBlockedSourceGuardFromFile(filePath);
}

/** Test helper to clear file mtime cache. */
export function clearBlockedSourceCacheForTests(): void {
  fileGuardCache.clear();
}
