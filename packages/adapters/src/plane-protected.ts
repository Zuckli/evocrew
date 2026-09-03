import { digest } from '@harness/domain';
import { pmConditionalWriteSchema, pmReceiptSchema, type PmConditionalWrite, type PmReceipt } from '@harness/contracts';
import type { PlaneNativeClient, PlaneNativeResult, PlaneObject } from './plane-native.js';

/**
 * Plane 受保护写（WBS-5.2）。
 *
 * Plane CE 1.4.3 不实现 CAS：`If-Match` 伪值仍 2xx、无 `ETag`/`Last-Modified`、陈旧 PATCH
 * 覆盖前写、未知字段 2xx 但不生效（见 docs/operations/plane-capability.md §5）。因此本模块
 * 只提供「写后立即回读 + 逐字段比对」的**可验证**语义：
 *
 * - `confirmed` 仅当本次写入的每个字段都从同一对象回读到相同值；
 * - 否则 `conflict`（默认 reason `plane_read_back_mismatch`）+ 差异字段，调用方必须当失败处理；
 * - 这**不是 CAS**：只能检测、不能原子阻止；同一对象的高并发写仍需上游单 lane 串行化。
 *
 * 结果里的 receipt / conditional_write 都走 `@harness/contracts` 的冻结 schema，不新造契约类型。
 */

export type PlaneWriteKind = 'project' | 'issue' | 'comment' | 'issue_update';

/** 探测实证可写且可回读的字段（docs/operations/plane-capability.md §3/§4）。 */
const WRITABLE: Record<PlaneWriteKind, readonly string[]> = {
 project: ['name', 'identifier', 'description', 'external_source', 'external_id'],
 issue: ['name', 'description_html', 'state', 'priority', 'assignees', 'labels', 'parent', 'archived_at', 'start_date', 'target_date', 'external_source', 'external_id'],
 issue_update: ['name', 'description_html', 'state', 'priority', 'assignees', 'labels', 'parent', 'archived_at', 'start_date', 'target_date'],
 comment: ['comment_html'],
};

/** Plane 认识但本 edition 不生效/不回显的字段：2xx 假成功后静默丢失，必须本地拒绝。 */
const UNAVAILABLE: Record<PlaneWriteKind, Readonly<Record<string, string>>> = {
 project: { archived_at: 'plane_project_archive_field_silently_ignored', is_archived: 'plane_project_archive_field_silently_ignored' },
 issue: {
  type: 'plane_issue_type_unavailable', properties: 'plane_issue_custom_fields_unavailable',
  blocked_by: 'plane_issue_dependency_field_silently_ignored', blocking: 'plane_issue_dependency_field_silently_ignored',
  cycle_id: 'plane_issue_cycle_not_echoed', module_ids: 'plane_issue_module_not_echoed',
 },
 issue_update: {
  type: 'plane_issue_type_unavailable', properties: 'plane_issue_custom_fields_unavailable',
  blocked_by: 'plane_issue_dependency_field_silently_ignored', blocking: 'plane_issue_dependency_field_silently_ignored',
  cycle_id: 'plane_issue_cycle_not_echoed', module_ids: 'plane_issue_module_not_echoed',
  external_source: 'plane_issue_external_id_immutable_on_update', external_id: 'plane_issue_external_id_immutable_on_update',
 },
 comment: { parent: 'plane_comment_threading_not_echoed' },
};

/** 外部编辑比对的稳定字段集；`updated_at` 等易变字段被排除（评论也会推进它）。 */
const OBSERVED: Record<PlaneWriteKind, readonly string[]> = {
 project: ['name', 'identifier', 'description', 'external_source', 'external_id', 'archived_at'],
 issue: ['name', 'description_html', 'state', 'priority', 'parent', 'archived_at', 'start_date', 'target_date', 'assignees', 'labels'],
 issue_update: ['name', 'description_html', 'state', 'priority', 'parent', 'archived_at', 'start_date', 'target_date', 'assignees', 'labels'],
 comment: ['comment_html'],
};

export type RejectUnknownFieldsVerdict =
 | { ok: true; payload: Record<string, unknown> }
 | { ok: false; status: 'rejected' | 'capability_unavailable'; reason: string; fields: string[]; unavailable?: { field: string; reason: string }[] };

/** 写入前白名单过滤：白名单外字段直接报错，绝不把 200 当成功。 */
export class RejectUnknownFields {
 static writable(kind: PlaneWriteKind): readonly string[] { return WRITABLE[kind]; }
 static unavailable(kind: PlaneWriteKind): Readonly<Record<string, string>> { return UNAVAILABLE[kind]; }
 readonly kind: PlaneWriteKind;
 constructor(kind: PlaneWriteKind) { this.kind = kind; }
 inspect(payload: Record<string, unknown>): RejectUnknownFieldsVerdict {
  const allowed = WRITABLE[this.kind], blocked = UNAVAILABLE[this.kind];
  const unknown: string[] = [], unavailable: { field: string; reason: string }[] = [];
  for (const field of Object.keys(payload)) {
   if (allowed.includes(field)) continue;
   const reason = blocked[field];
   if (reason) unavailable.push({ field, reason }); else unknown.push(field);
  }
  if (unknown.length > 0) return { ok: false, status: 'rejected', reason: 'plane_unknown_field', fields: unknown };
  if (unavailable.length > 0) return { ok: false, status: 'capability_unavailable', reason: 'plane_field_unavailable', fields: unavailable.map(entry => entry.field), unavailable };
  return { ok: true, payload };
 }
 /** 只保留白名单字段；`inspect` 未通过时抛错（调用方应先 inspect 并按 capability 降级）。 */
 accept(payload: Record<string, unknown>): Record<string, unknown> {
  const verdict = this.inspect(payload);
  if (!verdict.ok) throw new Error(verdict.reason);
  return Object.fromEntries(Object.entries(payload).filter(([field]) => WRITABLE[this.kind].includes(field)));
 }
}

const rank = (value: unknown): string => JSON.stringify(value) ?? 'null';
const normalize = (value: unknown): unknown => {
 if (value === undefined || value === null) return null;
 if (Array.isArray(value)) return value.map(normalize).sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0));
 if (typeof value === 'object') {
  const record = value as Record<string, unknown>;
  if (typeof record.id === 'string') return record.id;
  return Object.fromEntries(Object.keys(record).sort().map(key => [key, normalize(record[key])]));
 }
 return value;
};

function unwrapOuterBareDiv(html: string): string {
 let current = html.trim();
 while (current.startsWith('<div>') && current.endsWith('</div>')) {
  const inner = current.slice(5, -6);
  let depth = 1;
  let balanced = true;
  const divTagRe = /<\/?div(?:\s[^>]*)?>/gi;
  let match: RegExpExecArray | null;
  while ((match = divTagRe.exec(inner)) !== null) {
   if (match[0].startsWith('</')) {
    depth -= 1;
    if (depth === 0) {
     balanced = false;
     break;
    }
   } else if (!match[0].endsWith('/>')) {
    depth += 1;
   }
  }
  if (!balanced || depth !== 1) break;
  current = inner.trim();
 }
 return current;
}

function decodeHtmlTextEntities(text: string): string {
 return text
  .replace(/&#x([0-9a-fA-F]+);/g, (raw, hex: string) => {
   const cp = Number.parseInt(hex, 16);
   return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : raw;
  })
  .replace(/&#([0-9]+);/g, (raw, dec: string) => {
   const cp = Number.parseInt(dec, 10);
   return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : raw;
  })
  .replace(/&quot;/gi, '"')
  .replace(/&apos;/gi, "'")
  .replace(/&nbsp;/gi, '\u00a0')
  .replace(/&lt;/gi, '<')
  .replace(/&gt;/gi, '>')
  .replace(/&amp;/gi, '&');
}

function encodeCanonicalHtmlText(text: string): string {
 return text
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('\u00a0', ' ');
}

/**
 * Canonicalizes lossless HTML serialization differences introduced by Plane's
 * `lxml.html` + `nh3.clean` pipeline (`<div>...</div>` root wrapper on multi-node
 * fragments, `<br/>`/`<hr/>` -> `<br>`/`<hr>`, and entity normalization inside text
 * nodes), while keeping tag boundaries strictly separate from escaped text.
 */
export function canonicalizePlaneHtml(html: string): string {
 const unified = unwrapOuterBareDiv(
  html
   .replace(/\r\n/g, '\n')
   .replace(/<(br|hr)\s*\/?>/gi, (_m, tag: string) => `<${tag.toLowerCase()}>`),
 );
 const tagRe = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>]*)?>/g;
 let out = '';
 let cursor = 0;
 let match: RegExpExecArray | null;
 while ((match = tagRe.exec(unified)) !== null) {
  if (match.index > cursor) {
   out += encodeCanonicalHtmlText(decodeHtmlTextEntities(unified.slice(cursor, match.index)));
  }
  out += match[0];
  cursor = match.index + match[0].length;
 }
 if (cursor < unified.length) {
  out += encodeCanonicalHtmlText(decodeHtmlTextEntities(unified.slice(cursor)));
 }
 return out;
}

const isHtmlField = (field: string): boolean => field === 'description_html' || field === 'comment_html';

const normalizeField = (field: string, value: unknown): unknown =>
 isHtmlField(field) && typeof value === 'string' ? canonicalizePlaneHtml(value) : normalize(value);

export interface PlaneFieldDigests { kind: PlaneWriteKind; fields: Record<string, string>; digest: string }

/** Stable field set used for external-edit detection; `updated_at` and `sequence_id` are excluded. */
export const planeObservedFields = (kind: PlaneWriteKind): readonly string[] => OBSERVED[kind];

/** 规范化字段摘要：缺字段与 null 同义，id 数组排序，`updated_at` 等易变字段不入档。 */
export function planeFieldDigests(kind: PlaneWriteKind, object: Record<string, unknown>): PlaneFieldDigests {
 const fields: Record<string, string> = {};
 for (const field of OBSERVED[kind]) fields[field] = digest(normalizeField(field, object[field]));
 return { kind, fields, digest: digest({ kind, fields }) };
}

export interface PlaneFieldDifference { field: string; expected_digest: string; observed_digest: string | null }

export function compareFieldDigests(expected: PlaneFieldDigests, observed: PlaneFieldDigests): PlaneFieldDifference[] {
 const differences: PlaneFieldDifference[] = [];
 for (const field of new Set([...Object.keys(expected.fields), ...Object.keys(observed.fields)])) {
  const left = expected.fields[field] ?? digest(null), right = observed.fields[field] ?? null;
  if (left !== right) differences.push({ field, expected_digest: left, observed_digest: right });
 }
 return differences;
}

/**
 * Plane 无 CAS：`mode:'none'` 是实证结论，`verified:true` 表示「已确认不存在原子条件写」，
 * 而不是「条件写已验证可用」。read-back 是检测手段，不是原子性承诺。
 */
export const PLANE_READ_BACK_CONDITIONAL_WRITE: PmConditionalWrite = pmConditionalWriteSchema.parse({ mode: 'none', verified: true, evidence_ref: 'plane-capability-2026-11-07#/section-5' });

export interface PlaneReadBack {
 mode: 'read_back';
 conditional_write: PmConditionalWrite;
 matched_fields: string[];
 mismatched_fields: string[];
 observed_at: string;
}

export interface PlaneProtectedWriteRequest {
 /** 稳定 request key：同一 key + 同一 payload 只会派发一次（native journal）。 */
 request_key: string;
 kind: PlaneWriteKind;
 project_id: string | null;
 issue_id?: string | null;
 /** harness 单调写 revision（不得来自 `updated_at`）。 */
 source_revision: number;
 /** 期望写入的字段（必须先过 `RejectUnknownFields`）。 */
 expected_fields: Record<string, unknown>;
 /** issue_update 的陈旧性前置条件（harness 侧单调版本，不是 ETag）。 */
 expected_revision?: string | null;
 /** 回读不一致时上层使用的冲突原因。 */
 mismatch_reason?: string;
 /** 回读不可用/失败时上层使用的原因（默认 `plane_read_back_unavailable`）。 */
 read_back_reason?: string;
}

export type PlaneProtectedWriteResult =
 | { status: 'confirmed'; receipt: PmReceipt; read_back: PlaneReadBack; snapshot: PlaneObject; http_status: number | null }
 | { status: 'conflict'; reason: string; receipt: PmReceipt; read_back: PlaneReadBack; differences: PlaneFieldDifference[]; snapshot: PlaneObject; http_status: number | null }
 | { status: 'rejected' | 'capability_unavailable' | 'outcome_unknown'; reason: string; http_status: number | null; fields?: string[] };

const readBackFailure = (result: Exclude<PlaneNativeResult<PlaneObject>, { status: 'confirmed' }>): { status: 'rejected' | 'capability_unavailable' | 'outcome_unknown'; reason: string; http_status: number | null } =>
 result.status === 'conflict'
  ? { status: 'outcome_unknown', reason: 'plane_read_back_unavailable', http_status: result.http_status }
  : { status: result.status, reason: result.reason, http_status: result.http_status };

export function planeFieldMatches(field: string, expected: unknown, observed: unknown): boolean {
 const left = normalizeField(field, expected), right = normalizeField(field, observed);
 // 评论体在 harness 侧会追加 request marker 后缀，回读按规范化 HTML 前缀确认。
 if (field === 'comment_html' && typeof left === 'string' && typeof right === 'string') return right.startsWith(left);
 return digest(left) === digest(right);
}

function receipt(request: PlaneProtectedWriteRequest, observed: PlaneObject, outcome: PmReceipt['outcome'], observedFields: PlaneFieldDigests): PmReceipt {
 return pmReceiptSchema.parse({
  receipt_id: observed.id,
  request_key: request.request_key,
  payload_digest: digest({ kind: request.kind, project_id: request.project_id, issue_id: request.issue_id ?? null, expected_fields: request.expected_fields, expected_revision: request.expected_revision ?? null }),
  source_revision: request.source_revision,
  outcome,
  observed_at: new Date().toISOString(),
  record_refs: [{ kind: 'pm_receipt', id: observed.id, version: 'read_back', digest: observedFields.digest }],
 });
}

export async function planeWriteDispatch(native: PlaneNativeClient, request: PlaneProtectedWriteRequest, fields: Record<string, unknown>): Promise<PlaneNativeResult<PlaneObject>> {
 if (request.kind === 'project') return native.createProject(request.request_key, fields as { name: string; identifier: string; description: string });
 if (request.kind === 'issue') return native.createIssue(request.request_key, request.project_id ?? '', fields as { name: string; description_html: string });
 if (request.kind === 'comment') return native.addComment(request.request_key, request.project_id ?? '', request.issue_id ?? '', String(fields.comment_html ?? ''));
 return native.updateIssue(request.request_key, request.project_id ?? '', request.issue_id ?? '', String(request.expected_revision ?? ''), fields);
}

export async function planeWriteReadBack(native: PlaneNativeClient, request: PlaneProtectedWriteRequest, written: PlaneObject): Promise<PlaneNativeResult<PlaneObject>> {
 if (request.kind === 'project') return native.getProject(written.id);
 if (request.kind === 'comment') {
  const list = await native.listComments(request.project_id ?? '', request.issue_id ?? '');
  if (list.status !== 'confirmed') return list;
  const found = list.value.find(comment => comment.id === written.id);
  return found ? { status: 'confirmed', value: found, http_status: list.http_status } : { status: 'outcome_unknown', reason: 'plane_read_back_missing', http_status: list.http_status };
 }
 return native.getIssue(request.project_id ?? '', written.id);
}

/** 写 → 立即回读同一对象 → 逐字段比对；只有回读匹配的字段才算 confirmed。 */
export async function writeWithReadBack(native: PlaneNativeClient, request: PlaneProtectedWriteRequest): Promise<PlaneProtectedWriteResult> {
 const verdict = new RejectUnknownFields(request.kind).inspect(request.expected_fields);
 if (!verdict.ok) return { status: verdict.status, reason: verdict.reason, http_status: null, fields: verdict.fields };
 const written = await planeWriteDispatch(native, request, verdict.payload);
 if (written.status !== 'confirmed') return { ...readBackFailure(written) };
 const observed = await planeWriteReadBack(native, request, written.value);
 if (observed.status !== 'confirmed') {
  const failure = readBackFailure(observed);
  // 回读失败一律与「写入结果未知」区分开，避免把可重试的写当成已确认。
  const reason = request.read_back_reason ?? (failure.status === 'outcome_unknown' ? 'plane_read_back_unavailable' : failure.reason);
  return { status: failure.status, reason, http_status: failure.http_status };
 }
 const matched: string[] = [], mismatched: string[] = [], differences: PlaneFieldDifference[] = [];
 for (const [field, expected] of Object.entries(verdict.payload)) {
  const actual = observed.value[field];
  if (planeFieldMatches(field, expected, actual)) { matched.push(field); continue; }
  mismatched.push(field);
  differences.push({ field, expected_digest: digest(normalizeField(field, expected)), observed_digest: actual === undefined ? null : digest(normalizeField(field, actual)) });
 }
 const observed_at = new Date().toISOString();
 const read_back: PlaneReadBack = { mode: 'read_back', conditional_write: PLANE_READ_BACK_CONDITIONAL_WRITE, matched_fields: matched, mismatched_fields: mismatched, observed_at };
 const fields = planeFieldDigests(request.kind, observed.value);
 if (mismatched.length > 0) {
  return { status: 'conflict', reason: request.mismatch_reason ?? 'plane_read_back_mismatch', receipt: receipt(request, observed.value, 'rejected', fields), read_back, differences, snapshot: observed.value, http_status: written.http_status };
 }
 return { status: 'confirmed', receipt: receipt(request, observed.value, 'confirmed', fields), read_back, snapshot: observed.value, http_status: written.http_status };
}

export interface PlaneObjectRef { project_id: string; issue_id?: string | null }

export type PlaneExternalEditResult =
 | { status: 'observed'; changed: boolean; fields: string[]; observed_at: string; snapshot: PlaneObject; observed_fields: PlaneFieldDigests; http_status: number | null }
 | { status: 'rejected' | 'capability_unavailable' | 'outcome_unknown'; reason: string; http_status: number | null; observed_at: string };

/** 以「读到的规范化字段摘要」与期望摘要比较；只检测，不能阻止外部并发写。 */
export async function detectExternalEdit(native: PlaneNativeClient, projectRef: PlaneObjectRef, expected: PlaneFieldDigests | string): Promise<PlaneExternalEditResult> {
 const kind: PlaneWriteKind = projectRef.issue_id ? 'issue' : 'project';
 const read = projectRef.issue_id ? await native.getIssue(projectRef.project_id, projectRef.issue_id) : await native.getProject(projectRef.project_id);
 const observed_at = new Date().toISOString();
 if (read.status !== 'confirmed') {
  return read.status === 'conflict'
   ? { status: 'outcome_unknown', reason: 'plane_read_back_unavailable', http_status: read.http_status, observed_at }
   : { status: read.status, reason: read.reason, http_status: read.http_status, observed_at };
 }
 const observed_fields = planeFieldDigests(kind, read.value);
 if (typeof expected === 'string') return { status: 'observed', changed: expected !== observed_fields.digest, fields: [], observed_at, snapshot: read.value, observed_fields, http_status: read.http_status };
 const differences = compareFieldDigests(expected, observed_fields);
 return { status: 'observed', changed: differences.length > 0, fields: differences.map(difference => difference.field), observed_at, snapshot: read.value, observed_fields, http_status: read.http_status };
}