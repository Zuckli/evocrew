import { digest } from '@harness/domain';
import type { PlaneNativeClient, PlaneObject } from './plane-native.js';
import {
 RejectUnknownFields,
 planeFieldDigests,
 planeFieldMatches,
 planeObservedFields,
 planeWriteDispatch,
 planeWriteReadBack,
 type PlaneFieldDigests,
 type PlaneProtectedWriteRequest,
 type PlaneWriteKind,
} from './plane-protected.js';

/**
 * Plane 写通校验编排（WBS-5.9）。
 *
 * 顺序固定为：字段白名单 → 读取当前版本（基线摘要）→ 写入 → 回读逐字段比对 → 三态结论。
 *
 * - `confirmed`：每个写入字段都从同一对象回读到相同值，且回读期间没有其它字段被外部改动；
 * - `unconfirmed`：写请求可能已到达 Plane，但无法确认（回读不符、回读不可用、写前读后被外部改）；
 * - `rejected`：本地或在写入前就失败，Plane 侧没有被本次请求改动过（`dispatched=false`）。
 *
 * 只有 `confirmed` 才允许更新本地镜像；`unconfirmed` 保留 `diff` 交给调用方，镜像必须保持原值。
 * 这**不是 CAS**：Plane CE 1.4.3 没有 `ETag`/条件写，本模块只能「写后检测」，不能原子阻止并发覆盖
 * （见 `docs/operations/plane-capability.md` §5 与 `docs/operations/plane-write-through.md`）。
 *
 * 幂等：同一 `request_key` 只执行一次；重放返回首次结果（`replay: true`）且不再发任何请求。
 * 若同一 key 携带不同 payload，返回 `rejected` / `plane_request_key_payload_conflict`，不覆盖首次结果。
 */

export type PlaneWriteVerifyOutcome = 'confirmed' | 'unconfirmed' | 'rejected';

/** 字段级差异；`source` 区分「本次写入未回读成功」与「写窗口内被外部改动」。 */
export interface PlaneWriteDiff {
 field: string;
 source: 'write' | 'external';
 expected_digest: string;
 observed_digest: string | null;
}

/** 写入前的远端基线；`revision` 是 Plane 的 `updated_at`，只用于记录，不当作 CAS 令牌。 */
export interface PlaneWriteBaseline {
 object_id: string;
 revision: string | null;
 fields: Record<string, string>;
 digest: string;
 observed_at: string;
}

/** 本地镜像记录：只存观测摘要与原始值，不存 harness 计划。 */
export interface PlaneMirrorRecord {
 request_key: string;
 kind: PlaneWriteKind;
 object_id: string;
 observed_at: string;
 remote_revision: string | null;
 fields: Record<string, string>;
 values: Record<string, unknown>;
}

/** 本地镜像端口；实现方（如 pm-sync 的 `PlaneSyncStore`）只在 `confirmed` 时被调用。 */
export interface PlaneWriteMirror {
 save(record: PlaneMirrorRecord): Promise<void>;
}

export interface PlaneWriteVerifyResult {
 request_key: string;
 kind: PlaneWriteKind;
 outcome: PlaneWriteVerifyOutcome;
 reason: string | null;
 diff: PlaneWriteDiff[];
 external_edit: boolean;
 external_fields: string[];
 baseline: PlaneWriteBaseline | null;
 observed_at: string;
 http_status: number | null;
 /** 是否真的把写请求发给了 Plane；`rejected` 正常为 false。 */
 dispatched: boolean;
 /** true 表示来自同 `request_key` 的首次结果，本次没有发出任何请求。 */
 replay: boolean;
 mirror_updated: boolean;
 fields: string[];
 object_id: string | null;
 snapshot: PlaneObject | null;
}

/** 同一 request_key 的 payload 摘要；用于识别「同 key 不同内容」的重放。 */
const payloadDigest = (plan: PlaneProtectedWriteRequest): string =>
 digest({
  kind: plan.kind,
  project_id: plan.project_id,
  issue_id: plan.issue_id ?? null,
  expected_fields: plan.expected_fields,
  expected_revision: plan.expected_revision ?? null,
  source_revision: plan.source_revision,
 });

const stringOrNull = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const digestOrNull = (value: unknown): string | null => (value === undefined ? null : digest(value));

interface Draft {
 outcome: PlaneWriteVerifyOutcome;
 reason: string | null;
 diff?: PlaneWriteDiff[];
 external_fields?: string[];
 baseline?: PlaneWriteBaseline | null;
 observed_at?: string;
 http_status?: number | null;
 dispatched?: boolean;
 mirror_updated?: boolean;
 fields?: string[];
 object_id?: string | null;
 snapshot?: PlaneObject | null;
}

/** 写通校验器：同一实例内共享 `request_key` 幂等表，并按 key 串行化并发调用。 */
export class PlaneWriteVerifier {
 private readonly memo = new Map<string, { digest: string; result: PlaneWriteVerifyResult }>();
 private readonly queue = new Map<string, Promise<void>>();

 constructor(
  private readonly native: PlaneNativeClient,
  private readonly mirror: PlaneWriteMirror | null = null,
  private readonly clock: () => Date = () => new Date(),
 ) {}

 /** 唯一入口：白名单 → 基线 → 写 → 回读比对 → 三态结论。 */
 async applyProtectedWrite(plan: PlaneProtectedWriteRequest): Promise<PlaneWriteVerifyResult> {
  const key = payloadDigest(plan);
  return this.exclusive(plan.request_key, () => this.execute(plan, key));
 }

 /** 同 key 的调用排队执行，保证「首次结果」只有一个；失败也会放行后续调用。 */
 private exclusive<T>(requestKey: string, run: () => Promise<T>): Promise<T> {
  const previous = this.queue.get(requestKey) ?? Promise.resolve();
  const next = previous.then(run, run);
  this.queue.set(requestKey, next.then(() => undefined, () => undefined));
  return next;
 }

 private async execute(plan: PlaneProtectedWriteRequest, key: string): Promise<PlaneWriteVerifyResult> {
  const prior = this.memo.get(plan.request_key);
  // 首次结果永远是该 key 的权威；同 key 不同 payload 只报冲突，绝不覆盖已记录的结果。
  if (prior) return prior.digest === key ? { ...prior.result, replay: true } : this.settle(plan, key, { outcome: 'rejected', reason: 'plane_request_key_payload_conflict' }, false);

  // 1. 字段白名单：未知字段/本 edition 不生效的字段在本地拒绝，零请求。
  const verdict = new RejectUnknownFields(plan.kind).inspect(plan.expected_fields);
  if (!verdict.ok) return this.settle(plan, key, { outcome: 'rejected', reason: verdict.reason, fields: verdict.fields });
  const writtenFields = Object.keys(verdict.payload);
  let baseline: PlaneWriteBaseline | null = null;

  // 2. 读取当前版本，记录基线摘要；更新类写入必须有基线，否则拒绝而不盲写。
  if (plan.kind === 'issue_update') {
   if (!plan.project_id || !plan.issue_id) return this.settle(plan, key, { outcome: 'rejected', reason: 'plane_target_required' });
   if (!plan.expected_revision) return this.settle(plan, key, { outcome: 'rejected', reason: 'expected_revision_required' });
   const read = await this.native.getIssue(plan.project_id, plan.issue_id);
   if (read.status !== 'confirmed') return this.settle(plan, key, { outcome: 'rejected', reason: 'plane_baseline_read_failed', http_status: read.http_status });
   const fields = planeFieldDigests(plan.kind, read.value);
   baseline = { object_id: read.value.id, revision: stringOrNull(read.value.updated_at), fields: fields.fields, digest: fields.digest, observed_at: this.clock().toISOString() };
  }

  // 3. 写入（Plane 无 CAS：native journal 只保证「同 key 不重复派发」）。
  const written = await planeWriteDispatch(this.native, plan, verdict.payload);
  if (written.status !== 'confirmed') {
   // 写入可能被外部改动挡住/结果未知：回读一次用于分类，绝不因此更新镜像。
   const observed = await this.observe(plan);
   const external = baseline && observed ? this.externalDiff(plan.kind, baseline, planeFieldDigests(plan.kind, observed), writtenFields) : [];
   const outcome: PlaneWriteVerifyOutcome = written.status === 'rejected' || written.status === 'capability_unavailable' ? 'rejected' : 'unconfirmed';
   return this.settle(plan, key, {
    outcome,
    reason: external.length > 0 && written.status !== 'conflict' ? 'plane_external_edit_during_write' : written.reason,
    external_fields: external,
    baseline,
    http_status: written.http_status,
    dispatched: true,
    object_id: observed?.id ?? baseline?.object_id ?? null,
    snapshot: observed,
   });
  }

  // 4. 回读同一对象并逐字段比对。回读不可用只能算 unconfirmed（可能已写成功，但不可声明）。
  const observed = await planeWriteReadBack(this.native, plan, written.value);
  if (observed.status !== 'confirmed') {
   return this.settle(plan, key, {
    outcome: 'unconfirmed',
    reason: plan.read_back_reason ?? 'plane_read_back_unavailable',
    baseline,
    http_status: written.http_status,
    dispatched: true,
    object_id: written.value.id,
   });
  }

  const writeDiff: PlaneWriteDiff[] = [];
  for (const [field, expected] of Object.entries(verdict.payload)) {
   if (planeFieldMatches(field, expected, observed.value[field])) continue;
   writeDiff.push({ field, source: 'write', expected_digest: digest(expected), observed_digest: digestOrNull(observed.value[field]) });
  }
  const external = baseline ? this.externalDiff(plan.kind, baseline, planeFieldDigests(plan.kind, observed.value), writtenFields) : [];
  const observed_at = this.clock().toISOString();
  const observedFields = planeFieldDigests(plan.kind, observed.value);
  const externalEntries = baseline ? external.map(field => this.externalDiffEntry(baseline, field, observedFields)) : [];

  // 5a. 写入字段未回读到期望值 → unconfirmed，镜像不动，diff 列出字段。
  if (writeDiff.length > 0) {
   return this.settle(plan, key, {
    outcome: 'unconfirmed',
    reason: plan.mismatch_reason ?? 'plane_read_back_mismatch',
    diff: [...writeDiff, ...externalEntries],
    external_fields: external,
    baseline,
    observed_at,
    http_status: written.http_status,
    dispatched: true,
    object_id: observed.value.id,
    snapshot: observed.value,
   });
  }

  // 5b. 写入字段都对，但基线里未被本次写入的字段变了 → 读后写前被外部改：unconfirmed。
  if (external.length > 0) {
   return this.settle(plan, key, {
    outcome: 'unconfirmed',
    reason: 'plane_external_edit_during_write',
    diff: externalEntries,
    external_fields: external,
    baseline,
    observed_at,
    http_status: written.http_status,
    dispatched: true,
    object_id: observed.value.id,
    snapshot: observed.value,
   });
  }

  // 6. confirmed：唯一允许更新本地镜像的分支。
  const mirror_updated = await this.commitMirror({
   request_key: plan.request_key,
   kind: plan.kind,
   object_id: observed.value.id,
   observed_at,
   remote_revision: stringOrNull(observed.value.updated_at),
   fields: observedFields.fields,
   values: Object.fromEntries(planeObservedFields(plan.kind).map(field => [field, observed.value[field] ?? null])),
  });
  return this.settle(plan, key, {
   outcome: 'confirmed',
   reason: mirror_updated || !this.mirror ? null : 'plane_mirror_write_failed',
   baseline,
   observed_at,
   http_status: written.http_status,
   dispatched: true,
   mirror_updated,
   fields: writtenFields,
   object_id: observed.value.id,
   snapshot: observed.value,
  });
 }

 /** 只读观测（用于分类写入失败/冲突），永远不写。 */
 private async observe(plan: PlaneProtectedWriteRequest): Promise<PlaneObject | null> {
  if (plan.kind !== 'issue_update' || !plan.project_id || !plan.issue_id) return null;
  const read = await this.native.getIssue(plan.project_id, plan.issue_id);
  return read.status === 'confirmed' ? read.value : null;
 }

 /** 基线里未被本次写入、但回读时已变化的字段。 */
 private externalDiff(kind: PlaneWriteKind, baseline: PlaneWriteBaseline, observed: PlaneFieldDigests, written: readonly string[]): string[] {
  const fields: string[] = [];
  for (const field of planeObservedFields(kind)) {
   if (written.includes(field)) continue;
   const before = baseline.fields[field] ?? digest(null);
   const after = observed.fields[field] ?? null;
   if (before !== after) fields.push(field);
  }
  return fields;
 }

 private externalDiffEntry(baseline: PlaneWriteBaseline, field: string, observed: PlaneFieldDigests): PlaneWriteDiff {
  return { field, source: 'external', expected_digest: baseline.fields[field] ?? digest(null), observed_digest: observed.fields[field] ?? null };
 }

 /** 镜像写失败不改变远端结论（confirmed），但明确告知调用方本地未落地。 */
 private async commitMirror(record: PlaneMirrorRecord): Promise<boolean> {
  if (!this.mirror) return false;
  try {
   await this.mirror.save(record);
   return true;
  } catch {
   return false;
  }
 }

 private settle(plan: PlaneProtectedWriteRequest, key: string, draft: Draft, store = true): PlaneWriteVerifyResult {
  const external_fields = draft.external_fields ?? [];
  const result: PlaneWriteVerifyResult = {
   request_key: plan.request_key,
   kind: plan.kind,
   outcome: draft.outcome,
   reason: draft.reason,
   diff: draft.diff ?? [],
   external_edit: external_fields.length > 0,
   external_fields,
   baseline: draft.baseline ?? null,
   observed_at: draft.observed_at ?? this.clock().toISOString(),
   http_status: draft.http_status ?? null,
   dispatched: draft.dispatched ?? false,
   replay: false,
   mirror_updated: draft.mirror_updated ?? false,
   fields: draft.fields ?? [],
   object_id: draft.object_id ?? null,
   snapshot: draft.snapshot ?? null,
  };
  if (store) this.memo.set(plan.request_key, { digest: key, result });
  return { ...result };
 }
}