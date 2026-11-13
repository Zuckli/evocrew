import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { type Static, Type } from 'typebox';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { AgentIdentity } from './identity.js';
import type { ExtensionPorts, RoleExtensionSpec } from './registry.js';
import {
  NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE,
  resolveBlockedSourceGuard,
  type BlockedSourceGuard,
  type BlockedSourcePorts,
} from './blocked-sources.js';

const execFileAsync = promisify(execFile);

const DEFAULT_FETCH_TIMEOUT_MS = 45_000;
const MAX_URLS_PER_FETCH = 4;
const MAX_URLS_PER_DOWNLOAD = 4;
const MAX_URLS_PER_RESOLVE = 12;
const RESOLVE_URL_TIMEOUT_MS = 12_000;
const MAX_RESPONSE_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_PREVIEW_CHARS = 1_800;
const MAX_READ_LINES = 260;
const MAX_READ_CHARS = 20_000;
const MAX_SEARCH_CHARS = 20_000;
const SOURCES_DIR_NAME = '.sources';
const DATA_SUBDIR_NAME = 'data';
export const URL_CHECK_LEDGER_FILENAME = 'url-check-ledger.json';
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface DeepReadPorts extends BlockedSourcePorts {
  deepReadWorkspaceRoot?: string;
  deepReadFetch?: typeof fetch;
  deepReadPythonBin?: string;
  deepReadEnv?: NodeJS.ProcessEnv;
}

export interface DeepReadIndexEntry {
  readonly doc_id: string;
  readonly path: string;
  readonly url: string;
  readonly final_url: string;
  readonly title: string;
  readonly doi: string | null;
  readonly kind: 'pdf' | 'html' | 'text';
  readonly chars: number;
  readonly lines: number;
  readonly tables: number;
  readonly fetched_at: string;
}

export interface DiscoveredDataLink {
  readonly url: string;
  readonly text: string;
}

export interface UrlCheckLedgerEntry {
  readonly url: string;
  readonly final_url?: string;
  readonly ok: boolean;
  readonly status?: number;
  readonly error?: string;
  readonly checked_at: string;
}

interface ParsedDocument {
  readonly title: string;
  readonly doi: string | null;
  readonly authors: readonly string[];
  readonly markdown: string;
  readonly tables: number;
  readonly kind: 'pdf' | 'html' | 'text';
  readonly discovered_links?: readonly DiscoveredDataLink[];
}

const PYTHON_HTML_EXTRACTOR = `
import json, re, sys
from urllib.parse import urljoin

base_url = sys.argv[1] if len(sys.argv) > 1 else ""
raw = sys.stdin.read()

data_link_re = re.compile(
    r"(\\.(pdf|xlsx?|csv|tsv|zip|json|xml|ods|parquet)([?#].*)?$|/(download|file-download|datasets?|api/)|fileKind=|statInfId=)",
    re.I,
)
STRIP_TAGS = {"script", "style", "noscript", "svg", "iframe", "header", "footer", "nav", "aside", "form", "button"}
VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}

def clean_cell(s):
    return re.sub(r"\\s+", " ", s or "").replace("|", "\\\\|").strip()

def extract_with_bs4():
    from bs4 import BeautifulSoup
    try:
        soup = BeautifulSoup(raw, "lxml")
    except Exception:
        soup = BeautifulSoup(raw, "html.parser")

    def meta_vals(names):
        out = []
        for n in names:
            for tag in soup.find_all("meta", attrs={"name": re.compile(f"^{re.escape(n)}$", re.I)}):
                c = (tag.get("content") or "").strip()
                if c:
                    out.append(c)
            for tag in soup.find_all("meta", attrs={"property": re.compile(f"^{re.escape(n)}$", re.I)}):
                c = (tag.get("content") or "").strip()
                if c:
                    out.append(c)
        return out

    titles = meta_vals(["citation_title", "dc.title", "og:title"])
    title = titles[0] if titles else (soup.title.get_text(" ", strip=True) if soup.title else "")
    dois = meta_vals(["citation_doi", "dc.identifier", "prism.doi"])
    doi = ""
    for d in dois:
        m = re.search(r"10\\.\\d{4,9}/[^\\s'<>?#\\x22]+", d)
        if m:
            doi = m.group(0)
            break
    authors = meta_vals(["citation_author", "dc.creator", "author"])

    discovered_links = []
    seen_links = set()
    for a in soup.find_all("a", href=True):
        href = (a.get("href") or "").strip()
        if not href or href.startswith(("#", "javascript:", "mailto:", "tel:")):
            continue
        abs_url = urljoin(base_url, href) if base_url else href
        if not re.match(r"^https?://", abs_url, re.I) or abs_url in seen_links:
            continue
        if data_link_re.search(abs_url):
            seen_links.add(abs_url)
            label = re.sub(r"\\s+", " ", a.get_text(" ", strip=True) or a.get("title") or "").strip()[:120]
            discovered_links.append({"url": abs_url.replace("\\x00", ""), "text": label.replace("\\x00", "")})
            if len(discovered_links) >= 25:
                break

    for tag in soup(list(STRIP_TAGS)):
        tag.decompose()

    table_count = 0
    def table_to_md(tbl):
        nonlocal table_count
        rows = []
        for tr in tbl.find_all("tr"):
            cells = [clean_cell(c.get_text(" ", strip=True)) for c in tr.find_all(["th", "td"])]
            if any(cells):
                rows.append(cells)
        if not rows:
            return ""
        max_cols = max(len(r) for r in rows)
        if max_cols < 2 or len(rows) < 2:
            return "\\n".join(" | ".join(r) for r in rows)
        table_count += 1
        norm = [r + [""] * (max_cols - len(r)) for r in rows]
        lines = [
            "| " + " | ".join(norm[0]) + " |",
            "| " + " | ".join(["---"] * max_cols) + " |",
        ]
        for r in norm[1:]:
            lines.append("| " + " | ".join(r) + " |")
        return "\\n\\n" + "\\n".join(lines) + "\\n\\n"

    root = soup.find("article") or soup.find("main") or soup.body or soup
    blocks = []
    seen_tables = set()
    for el in root.descendants:
        if not getattr(el, "name", None):
            continue
        if el.name == "table":
            if any(parent.name == "table" for parent in el.parents):
                continue
            md_tbl = table_to_md(el)
            if md_tbl:
                blocks.append(md_tbl)
                seen_tables.add(id(el))
            continue
        if any(id(p) in seen_tables for p in el.parents):
            continue
        if el.name in ("h1", "h2", "h3", "h4"):
            lvl = int(el.name[1])
            txt = re.sub(r"\\s+", " ", el.get_text(" ", strip=True)).strip()
            if txt:
                blocks.append(f"\\n{'#' * lvl} {txt}\\n")
        elif el.name in ("p", "li", "figcaption", "blockquote"):
            if el.find("p"):
                continue
            txt = re.sub(r"\\s+", " ", el.get_text(" ", strip=True)).strip()
            if txt:
                prefix = "- " if el.name == "li" else ("> " if el.name == "blockquote" else "")
                blocks.append(prefix + txt)

    markdown = "\\n\\n".join(b for b in blocks if b.strip())
    if len(markdown) < 400:
        fallback = re.sub(r"\\n{3,}", "\\n\\n", root.get_text("\\n", strip=True))
        if len(fallback) > len(markdown):
            markdown = fallback
    return title, doi, authors, markdown, table_count, discovered_links

def extract_with_stdlib():
    from html.parser import HTMLParser

    class Node:
        __slots__ = ("name", "attrs", "parent", "children")
        def __init__(self, name, attrs=None, parent=None):
            self.name = name
            self.attrs = attrs or {}
            self.parent = parent
            self.children = []
        def text(self, sep=" "):
            parts = []
            def walk(n):
                if isinstance(n, str):
                    s = n.strip()
                    if s:
                        parts.append(s)
                else:
                    for c in n.children:
                        walk(c)
            walk(self)
            return sep.join(parts)
        def descendants(self):
            for c in self.children:
                if isinstance(c, Node):
                    yield c
                    yield from c.descendants()
        def find(self, tag):
            for d in self.descendants():
                if d.name == tag:
                    return d
            return None
        def find_all(self, tags):
            tset = {tags} if isinstance(tags, str) else set(tags)
            return [d for d in self.descendants() if d.name in tset]
        def parents(self):
            p = self.parent
            while p is not None:
                yield p
                p = p.parent

    class TreeBuilder(HTMLParser):
        def __init__(self):
            super().__init__(convert_charrefs=True)
            self.root = Node("document")
            self.curr = self.root
        def handle_starttag(self, tag, attrs):
            t = tag.lower()
            d = {k.lower(): (v or "") for k, v in attrs}
            node = Node(t, d, self.curr)
            self.curr.children.append(node)
            if t not in VOID_TAGS:
                self.curr = node
        def handle_endtag(self, tag):
            t = tag.lower()
            p = self.curr
            while p is not None and p.name != "document":
                if p.name == t:
                    self.curr = p.parent or self.root
                    return
                p = p.parent
        def handle_data(self, data):
            if data:
                self.curr.children.append(data)

    builder = TreeBuilder()
    builder.feed(raw)
    doc = builder.root

    def meta_vals(names):
        low = {n.lower() for n in names}
        out = []
        for m in doc.find_all("meta"):
            key = (m.attrs.get("name") or m.attrs.get("property") or "").strip().lower()
            c = (m.attrs.get("content") or "").strip()
            if key in low and c:
                out.append(c)
        return out

    titles = meta_vals(["citation_title", "dc.title", "og:title"])
    t_node = doc.find("title")
    title = titles[0] if titles else (t_node.text(" ") if t_node else "")
    dois = meta_vals(["citation_doi", "dc.identifier", "prism.doi"])
    doi = ""
    for d in dois:
        m = re.search(r"10\\.\\d{4,9}/[^\\s'<>?#\\x22]+", d)
        if m:
            doi = m.group(0)
            break
    authors = meta_vals(["citation_author", "dc.creator", "author"])

    discovered_links = []
    seen_links = set()
    for a in doc.find_all("a"):
        href = (a.attrs.get("href") or "").strip()
        if not href or href.startswith(("#", "javascript:", "mailto:", "tel:")):
            continue
        abs_url = urljoin(base_url, href) if base_url else href
        if not re.match(r"^https?://", abs_url, re.I) or abs_url in seen_links:
            continue
        if data_link_re.search(abs_url):
            seen_links.add(abs_url)
            label = re.sub(r"\\s+", " ", a.text(" ") or a.attrs.get("title") or "").strip()[:120]
            discovered_links.append({"url": abs_url.replace("\\x00", ""), "text": label.replace("\\x00", "")})
            if len(discovered_links) >= 25:
                break

    def prune(node):
        kept = []
        for c in node.children:
            if isinstance(c, Node):
                if c.name in STRIP_TAGS:
                    continue
                prune(c)
            kept.append(c)
        node.children = kept
    prune(doc)

    table_count = 0
    def table_to_md(tbl):
        nonlocal table_count
        rows = []
        for tr in tbl.find_all("tr"):
            cells = [clean_cell(c.text(" ")) for c in tr.find_all(["th", "td"])]
            if any(cells):
                rows.append(cells)
        if not rows:
            return ""
        max_cols = max(len(r) for r in rows)
        if max_cols < 2 or len(rows) < 2:
            return "\\n".join(" | ".join(r) for r in rows)
        table_count += 1
        norm = [r + [""] * (max_cols - len(r)) for r in rows]
        lines = [
            "| " + " | ".join(norm[0]) + " |",
            "| " + " | ".join(["---"] * max_cols) + " |",
        ]
        for r in norm[1:]:
            lines.append("| " + " | ".join(r) + " |")
        return "\\n\\n" + "\\n".join(lines) + "\\n\\n"

    root = doc.find("article") or doc.find("main") or doc.find("body") or doc
    blocks = []
    seen_tables = set()
    for el in root.descendants():
        if el.name == "table":
            if any(parent.name == "table" for parent in el.parents()):
                continue
            md_tbl = table_to_md(el)
            if md_tbl:
                blocks.append(md_tbl)
                seen_tables.add(id(el))
            continue
        if any(id(p) in seen_tables for p in el.parents()):
            continue
        if el.name in ("h1", "h2", "h3", "h4"):
            lvl = int(el.name[1])
            txt = re.sub(r"\\s+", " ", el.text(" ")).strip()
            if txt:
                blocks.append(f"\\n{'#' * lvl} {txt}\\n")
        elif el.name in ("p", "li", "figcaption", "blockquote"):
            if el.find("p"):
                continue
            txt = re.sub(r"\\s+", " ", el.text(" ")).strip()
            if txt:
                prefix = "- " if el.name == "li" else ("> " if el.name == "blockquote" else "")
                blocks.append(prefix + txt)

    markdown = "\\n\\n".join(b for b in blocks if b.strip())
    if len(markdown) < 400:
        fallback = re.sub(r"\\n{3,}", "\\n\\n", root.text("\\n"))
        if len(fallback) > len(markdown):
            markdown = fallback
    return title, doi, authors, markdown, table_count, discovered_links

try:
    title, doi, authors, markdown, table_count, discovered_links = extract_with_bs4()
except ImportError:
    title, doi, authors, markdown, table_count, discovered_links = extract_with_stdlib()

print(json.dumps({
    "title": title.replace("\\x00", ""),
    "doi": doi.replace("\\x00", "") if doi else None,
    "authors": [a.replace("\\x00", "") for a in authors[:15]],
    "markdown": markdown.replace("\\x00", ""),
    "tables": table_count,
    "discovered_links": discovered_links,
}, ensure_ascii=False))
`;

const PYTHON_PDF_EXTRACTOR = `
import json, re, sys

pdf_path = sys.argv[1]
max_pages = int(sys.argv[2]) if len(sys.argv) > 2 else 45

def clean_cell(s):
    return re.sub(r"\\s+", " ", str(s or "")).replace("|", "\\\\|").strip()

def rows_to_md(rows):
    cleaned = [[clean_cell(c) for c in r] for r in rows if r and any(clean_cell(c) for c in r)]
    if len(cleaned) < 2:
        return ""
    cols = max(len(r) for r in cleaned)
    if cols < 2:
        return ""
    norm = [r + [""] * (cols - len(r)) for r in cleaned]
    out = [
        "| " + " | ".join(norm[0]) + " |",
        "| " + " | ".join(["---"] * cols) + " |",
    ]
    for r in norm[1:]:
        out.append("| " + " | ".join(r) + " |")
    return "\\n".join(out)

title = ""
authors = []
doi = None
pages_md = []
table_count = 0

try:
    import fitz
    doc = fitz.open(pdf_path)
    meta = doc.metadata or {}
    title = (meta.get("title") or "").strip()
    if meta.get("author"):
        authors = [a.strip() for a in re.split(r"[,;]+", meta["author"]) if a.strip()][:12]
    total_pages = min(len(doc), max_pages)
    for i in range(total_pages):
        page = doc[i]
        text = page.get_text("text") or ""
        page_parts = [f"<!-- page {i + 1}/{len(doc)} -->", text.strip()]
        try:
            tabs = page.find_tables()
            if tabs and getattr(tabs, "tables", None):
                for t_idx, tab in enumerate(tabs.tables):
                    md_t = rows_to_md(tab.extract())
                    if md_t:
                        table_count += 1
                        page_parts.append(f"\\n#### Extracted Table (p.{i + 1} #{t_idx + 1})\\n\\n{md_t}")
        except Exception:
            pass
        pages_md.append("\\n\\n".join(p for p in page_parts if p))
    if len(doc) > max_pages:
        pages_md.append(f"\\n<!-- truncated: extracted {max_pages} of {len(doc)} pages -->")
    doc.close()
except Exception:
    import pypdf
    reader = pypdf.PdfReader(pdf_path)
    meta = reader.metadata or {}
    title = str(meta.get("/Title") or "").strip()
    total_pages = min(len(reader.pages), max_pages)
    for i in range(total_pages):
        txt = reader.pages[i].extract_text() or ""
        pages_md.append(f"<!-- page {i + 1}/{len(reader.pages)} -->\\n\\n{txt.strip()}")

markdown = "\\n\\n".join(pages_md)
head_sample = markdown[:4000]
m = re.search(r"10\\.\\d{4,9}/[^\\s'<>?#\\x22\\])},;]+", head_sample)
if m:
    doi = m.group(0).rstrip(".,;:")
if not title:
    for line in head_sample.splitlines():
        s = line.strip()
        if len(s) >= 12 and not s.startswith("<!--") and not re.match(r"^(https?://|doi:|arxiv:)", s, re.I):
            title = s[:200]
            break

print(json.dumps({
    "title": title.replace("\\x00", ""),
    "doi": doi.replace("\\x00", "") if doi else None,
    "authors": [a.replace("\\x00", "") for a in authors],
    "markdown": markdown.replace("\\x00", ""),
    "tables": table_count,
}, ensure_ascii=False))
`;

function stripNullBytes(text: string): string {
  return text.includes('\u0000') ? text.replace(/\u0000/g, '') : text;
}

function makeDocId(url: string): string {
  const hash = createHash('sha256').update(url).digest('hex').slice(0, 10);
  let slug = 'doc';
  try {
    const parsed = new URL(url);
    const hostPart = parsed.hostname.replace(/^www\./, '').split('.')[0] ?? 'doc';
    const tail = parsed.pathname.split('/').filter(Boolean).slice(-1)[0] ?? '';
    slug = `${hostPart}_${tail}`.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 28) || 'doc';
  } catch {
    slug = 'doc';
  }
  return `${slug.toLowerCase()}_${hash}`;
}

function isLocalOrUnsafeHost(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h === '::1' || h === '0.0.0.0' || h.startsWith('127.') || h.startsWith('169.254.')) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

function extractOutline(markdown: string, maxItems = 30): string[] {
  const lines = markdown.split(/\r?\n/);
  const headings: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (/^#{1,4}\s+\S/.test(line) || /^<!--\s*page\s+\d+/.test(line)) {
      if (line.startsWith('<!--') && headings.length > 0 && headings[headings.length - 1]!.includes('<!-- page')) {
        continue;
      }
      headings.push(`L${i + 1}: ${line.slice(0, 110)}`);
      if (headings.length >= maxItems) break;
    }
  }
  return headings;
}

async function parseHtmlWithPython(html: string, pythonBin: string, baseUrl = ''): Promise<ParsedDocument> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      pythonBin,
      ['-c', PYTHON_HTML_EXTRACTOR, baseUrl],
      { maxBuffer: 20 * 1024 * 1024, timeout: 25_000 },
      (err, stdout, stderr) => {
        if (err) {
          rejectPromise(new Error(`HTML parser failed: ${stderr || err.message}`));
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as {
            title?: string;
            doi?: string | null;
            authors?: string[];
            markdown?: string;
            tables?: number;
            discovered_links?: Array<{ url?: string; text?: string }>;
          };
          const links: DiscoveredDataLink[] = Array.isArray(parsed.discovered_links)
            ? parsed.discovered_links
                .filter(l => typeof l?.url === 'string' && l.url.trim().length > 0)
                .map(l => ({ url: String(l.url).trim(), text: typeof l.text === 'string' ? l.text.trim() : '' }))
            : [];
          resolvePromise({
            title: (parsed.title ?? '').trim(),
            doi: parsed.doi ?? null,
            authors: Array.isArray(parsed.authors) ? parsed.authors : [],
            markdown: (parsed.markdown ?? '').trim(),
            tables: typeof parsed.tables === 'number' ? parsed.tables : 0,
            kind: 'html',
            ...(links.length > 0 ? { discovered_links: links } : {}),
          });
        } catch (parseErr) {
          rejectPromise(parseErr instanceof Error ? parseErr : new Error(String(parseErr)));
        }
      },
    );
    child.stdin?.end(html, 'utf8');
  });
}

async function parsePdfWithPython(buffer: Buffer, maxPages: number, pythonBin: string): Promise<ParsedDocument> {
  const tmpFile = join(tmpdir(), `deep-read-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`);
  await writeFile(tmpFile, buffer);
  try {
    const { stdout } = await execFileAsync(pythonBin, ['-c', PYTHON_PDF_EXTRACTOR, tmpFile, String(maxPages)], {
      maxBuffer: 25 * 1024 * 1024,
      timeout: 45_000,
    });
    const parsed = JSON.parse(stdout) as {
      title?: string;
      doi?: string | null;
      authors?: string[];
      markdown?: string;
      tables?: number;
    };
    return {
      title: (parsed.title ?? '').trim(),
      doi: parsed.doi ?? null,
      authors: Array.isArray(parsed.authors) ? parsed.authors : [],
      markdown: (parsed.markdown ?? '').trim(),
      tables: typeof parsed.tables === 'number' ? parsed.tables : 0,
      kind: 'pdf',
    };
  } finally {
    await import('node:fs/promises').then(fs => fs.rm(tmpFile, { force: true })).catch(() => {});
  }
}

async function loadIndex(sourcesDir: string): Promise<Record<string, DeepReadIndexEntry>> {
  const indexPath = join(sourcesDir, 'index.json');
  if (!existsSync(indexPath)) return {};
  try {
    const raw = await readFile(indexPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, DeepReadIndexEntry>)
      : {};
  } catch {
    return {};
  }
}

async function saveIndex(sourcesDir: string, index: Record<string, DeepReadIndexEntry>): Promise<void> {
  await mkdir(sourcesDir, { recursive: true });
  await writeFile(join(sourcesDir, 'index.json'), JSON.stringify(index, null, 2), 'utf8');
}

export async function recordUrlCheckLedger(
  workspaceRoot: string,
  entries: readonly UrlCheckLedgerEntry[],
): Promise<void> {
  if (!entries.length) return;
  const sourcesDir = resolve(workspaceRoot, SOURCES_DIR_NAME);
  await mkdir(sourcesDir, { recursive: true });
  const ledgerPath = join(sourcesDir, URL_CHECK_LEDGER_FILENAME);
  let current: Record<string, UrlCheckLedgerEntry> = {};
  if (existsSync(ledgerPath)) {
    try {
      const parsed = JSON.parse(await readFile(ledgerPath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        current = parsed as Record<string, UrlCheckLedgerEntry>;
      }
    } catch {
      current = {};
    }
  }
  for (const entry of entries) {
    if (!entry.url) continue;
    current[entry.url] = entry;
    if (entry.final_url && entry.final_url !== entry.url) {
      current[entry.final_url] = entry;
    }
  }
  await writeFile(ledgerPath, JSON.stringify(current, null, 2), 'utf8').catch(() => {});
}

export interface DownloadDataResultOk {
  readonly ok: true;
  readonly url: string;
  readonly final_url: string;
  readonly path: string;
  readonly bytes: number;
  readonly content_type: string;
  readonly preview: string;
}

function deriveSafeDataFilename(finalUrl: string, contentType: string): string {
  const hash = createHash('sha256').update(finalUrl).digest('hex').slice(0, 8);
  let base = 'dataset';
  let ext = '';
  try {
    const parsed = new URL(finalUrl);
    const seg = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
    const cleaned = seg.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
    if (cleaned) {
      const dot = cleaned.lastIndexOf('.');
      if (dot > 0 && cleaned.length - dot <= 10) {
        base = cleaned.slice(0, dot).slice(0, 48);
        ext = cleaned.slice(dot).toLowerCase();
      } else {
        base = cleaned.slice(0, 48);
      }
    }
  } catch {
    // ignore
  }
  if (!ext) {
    const ct = contentType.toLowerCase();
    if (ct.includes('json')) ext = '.json';
    else if (ct.includes('csv')) ext = '.csv';
    else if (ct.includes('tab-separated') || ct.includes('tsv')) ext = '.tsv';
    else if (ct.includes('spreadsheetml')) ext = '.xlsx';
    else if (ct.includes('ms-excel')) ext = '.xls';
    else if (ct.includes('xml')) ext = '.xml';
    else if (ct.includes('zip')) ext = '.zip';
    else if (ct.includes('pdf')) ext = '.pdf';
    else ext = '.dat';
  }
  return `${base || 'dataset'}-${hash}${ext}`;
}

export async function downloadAndCacheDataFile(
  rawUrl: string,
  options: {
    workspaceRoot: string;
    fetchImpl?: typeof fetch;
    blockedGuard?: BlockedSourceGuard;
    signal?: AbortSignal;
    allowLoopbackForTests?: boolean;
  },
): Promise<DownloadDataResultOk | { ok: false; url: string; status?: number; error: string }> {
  const url = rawUrl.trim();
  const blockedGuard = options.blockedGuard;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  if (!options.allowLoopbackForTests && isLocalOrUnsafeHost(url)) {
    return { ok: false, url, error: 'Unsupported or restricted URL.' };
  }
  if (blockedGuard?.isBlocked({ url })) {
    return { ok: false, url, error: NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE };
  }

  const timeoutSignal = AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS);
  const combinedSignal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/json,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/xml,text/plain,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8',
      },
      signal: combinedSignal,
    });
  } catch (err) {
    return { ok: false, url, error: `Download failed: ${err instanceof Error ? err.message : String(err)}` };
  }

  const finalUrl = res.url || url;
  if (blockedGuard?.isBlocked({ url, finalUrl })) {
    return { ok: false, url, error: NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE };
  }

  if (!res.ok) {
    await recordUrlCheckLedger(options.workspaceRoot, [
      { url, final_url: finalUrl, ok: false, status: res.status, error: `HTTP ${res.status}`, checked_at: new Date().toISOString() },
    ]);
    return { ok: false, url, status: res.status, error: `HTTP ${res.status} (${finalUrl})` };
  }

  const contentLength = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
    return { ok: false, url, error: `File exceeds ${Math.round(MAX_RESPONSE_BYTES / (1024 * 1024))}MB limit.` };
  }

  const arrayBuf = await res.arrayBuffer();
  if (arrayBuf.byteLength > MAX_RESPONSE_BYTES) {
    return { ok: false, url, error: `File exceeds ${Math.round(MAX_RESPONSE_BYTES / (1024 * 1024))}MB limit.` };
  }
  const buf = Buffer.from(arrayBuf);
  const contentType = (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim().toLowerCase();
  const filename = deriveSafeDataFilename(finalUrl, contentType);
  const dataDir = resolve(options.workspaceRoot, SOURCES_DIR_NAME, DATA_SUBDIR_NAME);
  await mkdir(dataDir, { recursive: true });
  const relPath = `${SOURCES_DIR_NAME}/${DATA_SUBDIR_NAME}/${filename}`;
  await writeFile(join(dataDir, filename), buf);

  await recordUrlCheckLedger(options.workspaceRoot, [
    { url, final_url: finalUrl, ok: true, status: res.status, checked_at: new Date().toISOString() },
  ]);

  // Build compact structured preview so the agent can immediately inspect schema/headers
  let preview = '';
  if (filename.endsWith('.json') || contentType.includes('json')) {
    try {
      const text = stripNullBytes(buf.toString('utf8'));
      const parsed = JSON.parse(text) as unknown;
      const summary = Array.isArray(parsed)
        ? `JSON array (${parsed.length} items)`
        : parsed && typeof parsed === 'object'
          ? `JSON object keys: [${Object.keys(parsed as Record<string, unknown>).slice(0, 20).join(', ')}]`
          : `JSON primitive (${typeof parsed})`;
      preview = `${summary}\n${text.slice(0, 1400)}${text.length > 1400 ? '\n…[truncated]' : ''}`;
    } catch {
      preview = stripNullBytes(buf.toString('utf8')).slice(0, 1400);
    }
  } else if (
    filename.endsWith('.csv') ||
    filename.endsWith('.tsv') ||
    filename.endsWith('.xml') ||
    filename.endsWith('.txt') ||
    contentType.startsWith('text/')
  ) {
    const text = stripNullBytes(buf.toString('utf8'));
    const lines = text.split(/\r?\n/);
    const head = lines.slice(0, 15).join('\n');
    preview = `Lines: ${lines.length}\n${head.slice(0, 1600)}${head.length > 1600 || lines.length > 15 ? '\n…[truncated]' : ''}`;
  } else {
    preview = `Binary file saved (${buf.byteLength} bytes, ${contentType}). Use local python3 (e.g. pandas/openpyxl/xlrd/zipfile) on \`${relPath}\` to parse.`;
  }

  return {
    ok: true,
    url,
    final_url: finalUrl,
    path: relPath,
    bytes: buf.byteLength,
    content_type: contentType,
    preview,
  };
}

export async function fetchAndCacheSource(
  rawUrl: string,
  options: {
    workspaceRoot: string;
    maxPages?: number;
    fetchImpl?: typeof fetch;
    blockedGuard?: BlockedSourceGuard;
    pythonBin?: string;
    signal?: AbortSignal;
    allowLoopbackForTests?: boolean;
  },
): Promise<
  | { ok: true; entry: DeepReadIndexEntry; outline: string[]; preview: string; discovered_links: readonly DiscoveredDataLink[] }
  | { ok: false; url: string; error: string }
> {
  const url = rawUrl.trim();
  const blockedGuard = options.blockedGuard;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const pythonBin = options.pythonBin ?? 'python3';
  const maxPages = Math.max(1, Math.min(80, Math.trunc(options.maxPages ?? 40)));

  if (!options.allowLoopbackForTests && isLocalOrUnsafeHost(url)) {
    return { ok: false, url, error: 'Unsupported or restricted URL.' };
  }

  // Gate 1: pre-flight URL & identifier check before issuing any network request
  if (blockedGuard?.isBlocked({ url })) {
    return { ok: false, url, error: NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE };
  }

  const timeoutSignal = AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS);
  const combinedSignal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/pdf,application/xml,text/plain;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8',
      },
      signal: combinedSignal,
    });
  } catch (err) {
    return { ok: false, url, error: `Fetch failed: ${err instanceof Error ? err.message : String(err)}` };
  }

  const finalUrl = res.url || url;
  // Gate 2: post-redirect final URL check (catches doi.org / shortlink / mirror redirects)
  if (blockedGuard?.isBlocked({ url, finalUrl })) {
    return { ok: false, url, error: NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE };
  }

  if (!res.ok) {
    await recordUrlCheckLedger(options.workspaceRoot, [
      { url, final_url: finalUrl, ok: false, status: res.status, error: `HTTP ${res.status}`, checked_at: new Date().toISOString() },
    ]);
    return { ok: false, url, error: `HTTP ${res.status} (${finalUrl})` };
  }

  const contentLength = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
    return { ok: false, url, error: `Document exceeds ${Math.round(MAX_RESPONSE_BYTES / (1024 * 1024))}MB limit.` };
  }

  const arrayBuf = await res.arrayBuffer();
  if (arrayBuf.byteLength > MAX_RESPONSE_BYTES) {
    return { ok: false, url, error: `Document exceeds ${Math.round(MAX_RESPONSE_BYTES / (1024 * 1024))}MB limit.` };
  }
  const buf = Buffer.from(arrayBuf);
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  const isPdf =
    contentType.includes('application/pdf') ||
    finalUrl.toLowerCase().endsWith('.pdf') ||
    buf.subarray(0, 5).toString('ascii') === '%PDF-';
  const isHtml =
    !isPdf &&
    (contentType.includes('text/html') ||
      contentType.includes('application/xhtml') ||
      contentType.includes('xml') ||
      buf.subarray(0, 512).toString('utf8').toLowerCase().includes('<html'));

  let parsed: ParsedDocument;
  try {
    if (isPdf) {
      parsed = await parsePdfWithPython(buf, maxPages, pythonBin);
    } else if (isHtml) {
      parsed = await parseHtmlWithPython(buf.toString('utf8'), pythonBin, finalUrl);
    } else {
      const text = buf.toString('utf8').trim();
      const firstLine = text.split(/\r?\n/).find(l => l.trim().length > 0)?.trim().slice(0, 180) ?? finalUrl;
      parsed = { title: firstLine, doi: null, authors: [], markdown: text, tables: 0, kind: 'text' };
    }
  } catch (err) {
    return { ok: false, url, error: `Extraction failed: ${err instanceof Error ? err.message : String(err)}` };
  }

  // Gate 3: content-level title / DOI / authors check (catches unknown mirrors hosting a blocked paper!)
  if (
    blockedGuard?.isBlocked({
      url,
      finalUrl,
      title: parsed.title,
      doi: parsed.doi,
      authors: parsed.authors,
    })
  ) {
    return { ok: false, url, error: NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE };
  }

  const cleanTitle = stripNullBytes(parsed.title || finalUrl);
  const cleanDoi = parsed.doi ? stripNullBytes(parsed.doi) : null;
  const cleanAuthors = parsed.authors.map(stripNullBytes);
  const cleanMarkdown = stripNullBytes(parsed.markdown);

  if (!cleanMarkdown || cleanMarkdown.length < 40) {
    return { ok: false, url, error: `Extracted text is empty or paywalled (${finalUrl}).` };
  }

  const docId = makeDocId(finalUrl);
  const sourcesDir = resolve(options.workspaceRoot, SOURCES_DIR_NAME);
  await mkdir(sourcesDir, { recursive: true });
  const relPath = `${SOURCES_DIR_NAME}/${docId}.md`;
  const absPath = join(sourcesDir, `${docId}.md`);

  const discoveredLinks = (parsed.discovered_links ?? []).filter(
    l => !blockedGuard?.isBlocked({ url: l.url }),
  );
  const discoveredSection =
    discoveredLinks.length > 0
      ? [
          '',
          '---',
          '',
          '## Discovered Data & Document Links',
          ...discoveredLinks.map(l => `- [${l.text || l.url}](${l.url})`),
          '',
        ].join('\n')
      : '';

  const headerLines = [
    `# ${cleanTitle}`,
    '',
    `- Source URL: ${finalUrl}`,
    ...(cleanDoi ? [`- DOI: https://doi.org/${cleanDoi}`] : []),
    ...(cleanAuthors.length > 0 ? [`- Authors: ${cleanAuthors.join(', ')}`] : []),
    `- Type: ${parsed.kind} | Tables detected: ${parsed.tables}${discoveredLinks.length > 0 ? ` | Data/doc links: ${discoveredLinks.length}` : ''}`,
    '',
    '---',
    '',
  ];
  const fullMarkdown = `${headerLines.join('\n')}${cleanMarkdown}${discoveredSection}\n`;
  await writeFile(absPath, fullMarkdown, 'utf8');

  const lineCount = fullMarkdown.split(/\r?\n/).length;
  const entry: DeepReadIndexEntry = {
    doc_id: docId,
    path: relPath,
    url,
    final_url: finalUrl,
    title: cleanTitle,
    doi: cleanDoi,
    kind: parsed.kind,
    chars: fullMarkdown.length,
    lines: lineCount,
    tables: parsed.tables,
    fetched_at: new Date().toISOString(),
  };

  const index = await loadIndex(sourcesDir);
  index[docId] = entry;
  await saveIndex(sourcesDir, index);
  await recordUrlCheckLedger(options.workspaceRoot, [
    { url, final_url: finalUrl, ok: true, status: res.status, checked_at: new Date().toISOString() },
  ]);

  return {
    ok: true,
    entry,
    outline: extractOutline(fullMarkdown),
    preview: fullMarkdown.slice(0, MAX_PREVIEW_CHARS),
    discovered_links: discoveredLinks,
  };
}

export async function searchCachedSources(options: {
  workspaceRoot: string;
  docId?: string;
  pattern: string;
  contextLines?: number;
  maxMatches?: number;
}): Promise<{ ok: boolean; matches: number; text: string }> {
  const sourcesDir = resolve(options.workspaceRoot, SOURCES_DIR_NAME);
  if (!existsSync(sourcesDir)) {
    return { ok: false, matches: 0, text: '当前工作区尚未缓存任何一手文献；请先调用 deep_read(action="fetch", urls=[...])。' };
  }

  let regex: RegExp;
  try {
    regex = new RegExp(options.pattern, 'i');
  } catch {
    const escaped = options.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    regex = new RegExp(escaped, 'i');
  }

  const contextLines = Math.max(0, Math.min(20, Math.trunc(options.contextLines ?? 5)));
  const maxMatches = Math.max(1, Math.min(40, Math.trunc(options.maxMatches ?? 15)));

  const targets: string[] = [];
  if (options.docId) {
    const cleanId = options.docId.replace(/[^a-zA-Z0-9_-]/g, '');
    const p = join(sourcesDir, `${cleanId}.md`);
    if (!existsSync(p)) {
      return { ok: false, matches: 0, text: `未找到缓存文献 doc_id=${cleanId}；请先调用 deep_read(action="list") 查看已抓取文献。` };
    }
    targets.push(`${cleanId}.md`);
  } else {
    const files = await readdir(sourcesDir);
    for (const f of files.sort()) {
      if (f.endsWith('.md')) targets.push(f);
    }
  }

  const chunks: string[] = [];
  let totalMatches = 0;

  for (const file of targets) {
    if (totalMatches >= maxMatches) break;
    const docId = file.replace(/\.md$/, '');
    const content = stripNullBytes(await readFile(join(sourcesDir, file), 'utf8'));
    const lines = content.split(/\r?\n/);
    let lastShownEnd = -1;

    for (let i = 0; i < lines.length && totalMatches < maxMatches; i++) {
      if (!regex.test(lines[i]!)) continue;
      if (i <= lastShownEnd) continue;
      const start = Math.max(0, i - contextLines);
      const end = Math.min(lines.length - 1, i + contextLines);
      lastShownEnd = end;
      totalMatches += 1;
      const snippet = lines
        .slice(start, end + 1)
        .map((ln, offset) => `${start + offset + 1}| ${ln}`)
        .join('\n');
      chunks.push(`### [${docId}] lines ${start + 1}-${end + 1}\n\`\`\`\n${snippet}\n\`\`\``);
    }
  }

  if (totalMatches === 0) {
    return {
      ok: true,
      matches: 0,
      text: `在已缓存的 ${targets.length} 篇文献中未匹配到模式 \`${options.pattern}\`。建议换用更短的英文关键词或数字前缀重试。`,
    };
  }

  let output = chunks.join('\n\n');
  if (output.length > MAX_SEARCH_CHARS) {
    output = `${output.slice(0, MAX_SEARCH_CHARS)}\n\n…[检索结果已截断至 ${MAX_SEARCH_CHARS} 字符；请用 deep_read(action="read", doc_id=..., start_line=..., end_line=...) 精读具体段落]`;
  }
  return { ok: true, matches: totalMatches, text: output };
}

export async function readCachedSourceRange(options: {
  workspaceRoot: string;
  docId: string;
  startLine?: number;
  endLine?: number;
}): Promise<{ ok: boolean; text: string }> {
  const cleanId = options.docId.replace(/[^a-zA-Z0-9_-]/g, '');
  const absPath = resolve(options.workspaceRoot, SOURCES_DIR_NAME, `${cleanId}.md`);
  if (!existsSync(absPath)) {
    return { ok: false, text: `未找到缓存文献 doc_id=${cleanId}；请先调用 deep_read(action="list")。` };
  }
  const content = stripNullBytes(await readFile(absPath, 'utf8'));
  const lines = content.split(/\r?\n/);
  const start = Math.max(1, Math.trunc(options.startLine ?? 1));
  const requestedEnd = options.endLine ? Math.trunc(options.endLine) : start + 150 - 1;
  const end = Math.min(lines.length, Math.max(start, Math.min(requestedEnd, start + MAX_READ_LINES - 1)));
  let body = lines
    .slice(start - 1, end)
    .map((ln, idx) => `${start + idx}| ${ln}`)
    .join('\n');
  if (body.length > MAX_READ_CHARS) {
    body = `${body.slice(0, MAX_READ_CHARS)}\n…[该段输出已截断至 ${MAX_READ_CHARS} 字符，请缩小行号范围继续读]`;
  }
  return {
    ok: true,
    text: `## ${cleanId} (lines ${start}-${end} of ${lines.length})\n\n${body}`,
  };
}

export interface ResolvedCanonicalUrlItem {
  readonly input_url: string;
  readonly ok: boolean;
  readonly final_url?: string;
  readonly canonical_url?: string;
  readonly status?: number;
  readonly title?: string;
  readonly error?: string;
}

function extractHtmlHeadMeta(htmlChunk: string, baseUrl: string): { title?: string; canonicalUrl?: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(htmlChunk);
  const title = titleMatch?.[1]?.replace(/\s+/g, ' ').trim();
  const canonicalTag =
    /<link\b[^>]*rel=["']?canonical["']?[^>]*>/i.exec(htmlChunk)?.[0] ??
    /<meta\b[^>]*property=["']og:url["'][^>]*>/i.exec(htmlChunk)?.[0];
  let canonicalUrl: string | undefined;
  if (canonicalTag) {
    const hrefMatch = /(?:href|content)=["']([^"']+)["']/i.exec(canonicalTag);
    const rawHref = hrefMatch?.[1]?.trim();
    if (rawHref) {
      try {
        canonicalUrl = new URL(rawHref, baseUrl).toString();
      } catch {
        canonicalUrl = undefined;
      }
    }
  }
  return { ...(title ? { title: title.slice(0, 180) } : {}), ...(canonicalUrl ? { canonicalUrl } : {}) };
}

/**
 * Resolve redirects & HTML canonical links for up to 12 reference/database URLs in parallel,
 * while enforcing BlockedSourceGuard before and after redirects.
 */
export async function resolveCanonicalUrls(
  urls: readonly string[],
  options: {
    fetchImpl?: typeof fetch;
    blockedGuard?: BlockedSourceGuard;
    signal?: AbortSignal;
    allowLoopbackForTests?: boolean;
  } = {},
): Promise<ResolvedCanonicalUrlItem[]> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const blockedGuard = options.blockedGuard;
  const bounded = urls.map(u => u.trim()).filter(Boolean).slice(0, MAX_URLS_PER_RESOLVE);

  return Promise.all(
    bounded.map(async (inputUrl): Promise<ResolvedCanonicalUrlItem> => {
      if (!options.allowLoopbackForTests && isLocalOrUnsafeHost(inputUrl)) {
        return { input_url: inputUrl, ok: false, error: 'Unsupported or restricted URL.' };
      }
      if (blockedGuard?.isBlocked({ url: inputUrl })) {
        return { input_url: inputUrl, ok: false, error: NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE };
      }

      const mkSignal = () => {
        const t = AbortSignal.timeout(RESOLVE_URL_TIMEOUT_MS);
        return options.signal ? AbortSignal.any([t, options.signal]) : t;
      };
      const headers = {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      };

      try {
        let res = await fetchImpl(inputUrl, { method: 'HEAD', redirect: 'follow', headers, signal: mkSignal() });
        let finalUrl = res.url || inputUrl;
        let title: string | undefined;
        let canonicalUrl: string | undefined;

        if (blockedGuard?.isBlocked({ url: inputUrl, finalUrl })) {
          return { input_url: inputUrl, ok: false, error: NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE };
        }

        // Fallback to lightweight GET when HEAD is rejected or to inspect <title>/<link rel=canonical>
        const ct = (res.headers.get('content-type') ?? '').toLowerCase();
        if (!res.ok || res.status === 405 || res.status === 403 || ct.includes('text/html') || !ct) {
          try {
            const getRes = await fetchImpl(inputUrl, { method: 'GET', redirect: 'follow', headers, signal: mkSignal() });
            res = getRes;
            finalUrl = getRes.url || finalUrl;
            if (blockedGuard?.isBlocked({ url: inputUrl, finalUrl })) {
              return { input_url: inputUrl, ok: false, error: NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE };
            }
            const getCt = (getRes.headers.get('content-type') ?? '').toLowerCase();
            if (getRes.ok && (getCt.includes('html') || getCt.includes('xml') || !getCt)) {
              const text = (await getRes.text()).slice(0, 32_768);
              const meta = extractHtmlHeadMeta(text, finalUrl);
              title = meta.title;
              canonicalUrl = meta.canonicalUrl;
              if (blockedGuard?.isBlocked({ url: inputUrl, finalUrl: canonicalUrl ?? finalUrl, title })) {
                return { input_url: inputUrl, ok: false, error: NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE };
              }
            }
          } catch {
            // Keep HEAD result if GET timed out
          }
        }

        return {
          input_url: inputUrl,
          ok: res.status >= 200 && res.status < 400,
          final_url: finalUrl,
          ...(canonicalUrl && canonicalUrl !== finalUrl ? { canonical_url: canonicalUrl } : {}),
          status: res.status,
          ...(title ? { title } : {}),
          ...(res.status >= 400 ? { error: `HTTP ${res.status}` } : {}),
        };
      } catch (err) {
        return {
          input_url: inputUrl,
          ok: false,
          error: `Resolve failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }),
  );
}

const deepReadParams = Type.Object(
  {
    action: Type.Union(
      [
        Type.Literal('fetch'),
        Type.Literal('download'),
        Type.Literal('search'),
        Type.Literal('read'),
        Type.Literal('list'),
        Type.Literal('resolve_urls'),
      ],
      {
        description:
          'fetch: 抓取 1-4 个网页/PDF 原文并高保真抽取表格与页面数据附件链接落盘至 .sources/<doc_id>.md；download: 直接下载 1-4 个结构化数据文件或开放 API（.csv/.xls/.xlsx/.json/.xml/.zip）落盘至 .sources/data/ 并返回结构预览；search: 在已抓取文献内按正则/关键词定位精确数值与表格；read: 按行号精读指定文献段落；list: 列出已抓取文献目录；resolve_urls: 并发追踪最多 12 个数据库/平台/机构网址的真实重定向与规范 Canonical URL',
      },
    ),
    urls: Type.Optional(
      Type.Array(Type.String({ description: '要深读抓取（fetch 最多 4 个）、原始数据下载（download 最多 4 个）或规范化解析（resolve_urls 最多 12 个）的完整 HTTP/HTTPS URL' }), {
        minItems: 1,
        maxItems: MAX_URLS_PER_RESOLVE,
      }),
    ),
    max_pages: Type.Optional(Type.Integer({ minimum: 1, maximum: 80, description: 'PDF 最大抽取页数（默认 40）' })),
    doc_id: Type.Optional(Type.String({ description: '已抓取文献的 doc_id（read 必填；search 可选，留空则跨全部已抓取文献检索）' })),
    pattern: Type.Optional(Type.String({ description: 'search 动作使用的关键词或正则表达式（不区分大小写）' })),
    context_lines: Type.Optional(Type.Integer({ minimum: 0, maximum: 20, description: 'search 命中行上下展示的上下文行数（默认 5）' })),
    start_line: Type.Optional(Type.Integer({ minimum: 1, description: 'read 动作起始行号（1-based，默认 1）' })),
    end_line: Type.Optional(Type.Integer({ minimum: 1, description: 'read 动作结束行号（单次最多 260 行）' })),
  },
  { additionalProperties: false },
);

/**
 * Full-text HTML/PDF deep reader with high-fidelity table extraction, local `.sources/` caching,
 * in-document search/range reading, and 3-stage BlockedSourceGuard enforcement.
 */
export const DEEP_READ_EXTENSION_SPEC: RoleExtensionSpec = {
  name: 'deep_read',
  version: '1',
  roles: ['workitem_execution', 'direct_execution', 'leader_delivery'],
  build: (_identity: AgentIdentity, ports: ExtensionPorts) => (pi: ExtensionAPI) => {
    const readPorts = ports as DeepReadPorts;
    const workspaceRoot = readPorts.deepReadWorkspaceRoot ?? process.cwd();

    pi.registerTool({
      name: 'deep_read',
      label: '一手全文、数据下载与链接核验',
      description:
        'Primary networked reading & data-retrieval tool (prefer this over bash+curl): fetch full HTML articles or PDF papers into `.sources/<doc_id>.md` (preserving GFM tables AND discovering downloadable `.pdf/.xls/.csv/.json` portal links), `action="download"` raw structured datasets/APIs (`.csv/.xls/.xlsx/.json/.xml`) into `.sources/data/` with instant preview for local Python analysis, search/read cached files, or `action="resolve_urls"` to batch-verify canonical URLs.',
      parameters: deepReadParams,
      execute: async (
        _callId: string,
        args: Static<typeof deepReadParams>,
        signal?: AbortSignal,
      ): Promise<{ content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown> }> => {
        const blockedGuard = resolveBlockedSourceGuard({
          ...readPorts,
          ...(readPorts.deepReadEnv && !readPorts.blockedSourcesEnv ? { blockedSourcesEnv: readPorts.deepReadEnv } : {}),
        });

        if (args.action === 'list') {
          const index = await loadIndex(resolve(workspaceRoot, SOURCES_DIR_NAME));
          const entries = Object.values(index);
          if (entries.length === 0) {
            return {
              content: [{ type: 'text', text: '当前工作区 `.sources/` 尚无已深读文献。' }],
              details: { ok: true, count: 0 },
            };
          }
          const lines = entries.map(
            (e, idx) =>
              `${idx + 1}. \`${e.doc_id}\` — **${e.title}** (${e.kind}, ${e.lines} lines, ${e.tables} tables) | ${e.final_url}`,
          );
          return {
            content: [{ type: 'text', text: `## 已缓存一手文献（${entries.length} 篇）\n\n${lines.join('\n')}` }],
            details: { ok: true, count: entries.length, doc_ids: entries.map(e => e.doc_id) },
          };
        }

        if (args.action === 'search') {
          if (!args.pattern?.trim()) {
            return {
              content: [{ type: 'text', text: '参数错误：action="search" 需要提供非空 `pattern`。' }],
              details: { ok: false, reason: 'pattern_required' },
            };
          }
          const res = await searchCachedSources({
            workspaceRoot,
            ...(args.doc_id ? { docId: args.doc_id } : {}),
            pattern: args.pattern.trim(),
            ...(args.context_lines !== undefined ? { contextLines: args.context_lines } : {}),
          });
          return {
            content: [{ type: 'text', text: res.text }],
            details: { ok: res.ok, matches: res.matches },
          };
        }

        if (args.action === 'read') {
          if (!args.doc_id?.trim()) {
            return {
              content: [{ type: 'text', text: '参数错误：action="read" 需要提供 `doc_id`。' }],
              details: { ok: false, reason: 'doc_id_required' },
            };
          }
          const res = await readCachedSourceRange({
            workspaceRoot,
            docId: args.doc_id.trim(),
            ...(args.start_line !== undefined ? { startLine: args.start_line } : {}),
            ...(args.end_line !== undefined ? { endLine: args.end_line } : {}),
          });
          return {
            content: [{ type: 'text', text: res.text }],
            details: { ok: res.ok, doc_id: args.doc_id.trim() },
          };
        }

        if (args.action === 'resolve_urls') {
          const urls = (args.urls ?? []).map(u => u.trim()).filter(Boolean).slice(0, MAX_URLS_PER_RESOLVE);
          if (urls.length === 0) {
            return {
              content: [{ type: 'text', text: '参数错误：action="resolve_urls" 需要提供至少 1 个 URL（`urls`）。' }],
              details: { ok: false, reason: 'urls_required' },
            };
          }
          const resolved = await resolveCanonicalUrls(urls, {
            ...(readPorts.deepReadFetch ? { fetchImpl: readPorts.deepReadFetch } : {}),
            blockedGuard,
            ...(signal ? { signal } : {}),
          });
          const nowIso = new Date().toISOString();
          await recordUrlCheckLedger(
            workspaceRoot,
            resolved.map(r => ({
              url: r.input_url,
              ...(r.final_url ? { final_url: r.final_url } : {}),
              ok: r.ok,
              ...(typeof r.status === 'number' ? { status: r.status } : {}),
              ...(r.error ? { error: r.error } : {}),
              checked_at: nowIso,
            })),
          );
          const lines = [
            '## Canonical URL Resolution Results',
            'Use the resolved **Final URL** (or **Canonical URL** when on the same host) in tables and references.',
            '',
            ...resolved.map((r, i) => {
              if (!r.ok) return `${i + 1}. \`${r.input_url}\` → FAILED (${r.error ?? 'unavailable'})`;
              const canonNote = r.canonical_url ? ` | canonical: \`${r.canonical_url}\`` : '';
              const titleNote = r.title ? ` | title: ${r.title}` : '';
              return `${i + 1}. \`${r.input_url}\` → **Final URL**: \`${r.final_url}\` (HTTP ${r.status ?? 200}${canonNote}${titleNote})`;
            }),
          ];
          return {
            content: [{ type: 'text', text: lines.join('\n') }],
            details: { ok: resolved.some(r => r.ok), count: resolved.length, resolved },
          };
        }

        if (args.action === 'download') {
          const urls = (args.urls ?? []).map(u => u.trim()).filter(Boolean).slice(0, MAX_URLS_PER_DOWNLOAD);
          if (urls.length === 0) {
            return {
              content: [{ type: 'text', text: '参数错误：action="download" 需要提供至少 1 个 URL（`urls`）。' }],
              details: { ok: false, reason: 'urls_required' },
            };
          }
          const results = await Promise.all(
            urls.map(u =>
              downloadAndCacheDataFile(u, {
                workspaceRoot,
                ...(readPorts.deepReadFetch ? { fetchImpl: readPorts.deepReadFetch } : {}),
                blockedGuard,
                ...(signal ? { signal } : {}),
              }),
            ),
          );
          const sections: string[] = [];
          let okCount = 0;
          for (const r of results) {
            if (!r.ok) {
              sections.push(`## Download Failed: ${r.url}\n- Reason: ${r.error}`);
              continue;
            }
            okCount += 1;
            sections.push(
              [
                `## Downloaded Data File: \`${r.path}\``,
                `- Final URL: ${r.final_url}`,
                `- Size: ${r.bytes} bytes | Content-Type: ${r.content_type}`,
                `- Preview:\n\`\`\`\n${r.preview}\n\`\`\``,
                `- Next Step: Analyze \`${r.path}\` locally with python3/read without re-downloading via curl.`,
              ].join('\n'),
            );
          }
          return {
            content: [{ type: 'text', text: sections.join('\n\n---\n\n') }],
            details: {
              ok: okCount > 0,
              downloaded: okCount,
              failed: results.length - okCount,
              paths: results.filter((r): r is DownloadDataResultOk => r.ok).map(r => r.path),
            },
          };
        }

        // action === 'fetch'
        const urls = (args.urls ?? []).map(u => u.trim()).filter(Boolean).slice(0, MAX_URLS_PER_FETCH);
        if (urls.length === 0) {
          return {
            content: [{ type: 'text', text: '参数错误：action="fetch" 需要提供至少 1 个 URL（`urls`）。' }],
            details: { ok: false, reason: 'urls_required' },
          };
        }

        const results = await Promise.all(
          urls.map(u =>
            fetchAndCacheSource(u, {
              workspaceRoot,
              ...(args.max_pages !== undefined ? { maxPages: args.max_pages } : {}),
              ...(readPorts.deepReadFetch ? { fetchImpl: readPorts.deepReadFetch } : {}),
              ...(readPorts.deepReadPythonBin ? { pythonBin: readPorts.deepReadPythonBin } : {}),
              blockedGuard,
              ...(signal ? { signal } : {}),
            }),
          ),
        );

        const sections: string[] = [];
        let okCount = 0;
        for (const r of results) {
          if (!r.ok) {
            sections.push(`## Fetch Failed: ${r.url}\n- Reason: ${r.error}`);
            continue;
          }
          okCount += 1;
          const e = r.entry;
          const lines = [
            `## Cached Primary Source: \`${e.doc_id}\``,
            `- Title: ${e.title}`,
            `- Final URL: ${e.final_url}`,
            ...(e.doi ? [`- DOI: https://doi.org/${e.doi}`] : []),
            `- Local File: \`${e.path}\` (${e.kind}, ${e.lines} lines, ${e.chars} chars, ${e.tables} tables extracted)`,
          ];
          if (r.outline.length > 0) {
            lines.push(`- Outline:\n${r.outline.map(h => `  - ${h}`).join('\n')}`);
          }
          if (r.discovered_links.length > 0) {
            const topLinks = r.discovered_links
              .slice(0, 8)
              .map(l => `  - ${l.text ? `${l.text}: ` : ''}${l.url}`);
            lines.push(
              `- Discovered Data/Document Links (${r.discovered_links.length} total; use \`deep_read(action="download"|"fetch", urls=[...])\`):\n${topLinks.join('\n')}`,
            );
          }
          lines.push(`- Preview:\n\`\`\`markdown\n${r.preview}\n\`\`\``);
          lines.push(
            `- Next Step: Use \`deep_read(action="search", doc_id="${e.doc_id}", pattern="...")\` to locate exact tables/statistics, or \`deep_read(action="read", doc_id="${e.doc_id}", start_line=..., end_line=...)\` to inspect specific sections.`,
          );
          sections.push(lines.join('\n'));
        }

        return {
          content: [{ type: 'text', text: sections.join('\n\n---\n\n') }],
          details: {
            ok: okCount > 0,
            fetched: okCount,
            failed: results.length - okCount,
            doc_ids: results.filter((r): r is Extract<typeof r, { ok: true }> => r.ok).map(r => r.entry.doc_id),
          },
        };
      },
    });
  },
};
