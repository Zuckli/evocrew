import { z } from 'zod';

/**
 * C-BASE · 公共基础类型（CONTRACTS.md §2）。
 *
 * 本模块只冻结 wire schema 与推导类型，不实现业务。v1 兼容入口仍在 ./index.js，
 * v2 判别联合为新增；两者不得混用字段语义（例如 Unix 毫秒与 RFC3339 时间）。
 */
export const CONTRACT_VERSION = 2 as const;

/** Id 非空字符串 ≤300。 */
export const idSchema = z.string().min(1).max(300);
export type Id = z.infer<typeof idSchema>;

/** Revision 正整数（CAS 版本）。 */
export const revisionSchema = z.number().int().positive();
export type Revision = z.infer<typeof revisionSchema>;

/** 计数/水位等允许 0 的非负整数。 */
export const counterSchema = z.number().int().nonnegative();

/** Digest = 算法前缀 + 十六进制，当前 `sha256:`。 */
export const digestSchema = z.string().regex(/^[a-z0-9]+:[0-9a-f]{32,}$/, 'digest_algorithm_prefix_required');
export type Digest = z.infer<typeof digestSchema>;

/** StreamSeq 为十进制字符串，JSON 中禁止用 JS number 表示 bigint。 */
export const streamSeqSchema = z.string().regex(/^(?:0|[1-9][0-9]*)$/, 'stream_seq_must_be_decimal_string');
export type StreamSeq = z.infer<typeof streamSeqSchema>;

/** PageCursor 为不透明签名游标，与 StreamSeq 不可互换。 */
export const pageCursorSchema = z.string().min(1).max(2000);
export type PageCursor = z.infer<typeof pageCursorSchema>;

/** 时间统一 UTC RFC3339（`Z` 结尾）。 */
export const timestampSchema = z.iso.datetime();
export type Timestamp = z.infer<typeof timestampSchema>;

/** 审批请求/响应专用：Unix 毫秒整数。 */
export const epochMillisSchema = z.number().int().nonnegative();
export type EpochMillis = z.infer<typeof epochMillisSchema>;

/** 幂等键：全部新增写入必填。 */
export const idempotencyKeySchema = z.string().min(1).max(300);
export type IdempotencyKey = z.infer<typeof idempotencyKeySchema>;

/** 列表分页参数：default 50 / max 100；summary 列表 max 50。 */
export const listLimitSchema = z.number().int().min(1).max(100).optional();
export const summaryLimitSchema = z.number().int().min(1).max(50).optional();

/** JSON 自由值：只允许出现在受控扩展边界（例如按适配器 action schema 校验后）。 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

/** JSON 对象：拒绝非 JSON 值（undefined/函数/Date）。 */
export const jsonObjectSchema = z.record(z.string(), jsonValueSchema);
export type JsonObject = z.infer<typeof jsonObjectSchema>;

export const principalKindSchema = z.enum(['user', 'service']);
export type PrincipalKind = z.infer<typeof principalKindSchema>;

/**
 * ActorContext 由认证层生成，含可追溯 delegation；
 * 不接受浏览器 `canApprove` 作为证明。
 */
export const actorContextSchema = z
  .object({
    tenant_id: idSchema,
    actor_id: idSchema,
    principal_kind: principalKindSchema,
    roles: z.array(idSchema).max(50),
    project_scope: z.array(idSchema).max(500),
    workspace_scope: z.array(idSchema).max(500),
    delegation: z
      .object({ delegated_by: idSchema, grant_id: idSchema, issued_at: timestampSchema })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();
export type ActorContext = z.infer<typeof actorContextSchema>;

/** EvidenceRef 不存签名 URL/访问凭证；每种 kind 对应受控读取与 ACL。 */
export const evidenceKindSchema = z.enum(['event', 'operation', 'asset_version', 'pm_receipt', 'external_observation']);
export type EvidenceKind = z.infer<typeof evidenceKindSchema>;
export const evidenceRefSchema = z
  .object({
    kind: evidenceKindSchema,
    id: idSchema,
    version: z.string().min(1).max(300).nullable(),
    digest: digestSchema.nullable(),
  })
  .strict();
export type EvidenceRef = z.infer<typeof evidenceRefSchema>;

/** HTTP 202 表示受理，不表示远端成功；status 为命令状态机当前值。 */
export const commandAcceptedStatusSchema = z.enum([
  'accepted',
  'awaiting_pm',
  'awaiting_approval',
  'running',
  'confirmed',
  'rejected',
  'conflict',
  'outcome_unknown',
]);
export type CommandAcceptedStatus = z.infer<typeof commandAcceptedStatusSchema>;

export const commandAcceptedSchema = z
  .object({
    command_id: idSchema,
    status: commandAcceptedStatusSchema,
    status_url: z.string().min(1).max(2000),
    events_url: z.string().min(1).max(2000),
  })
  .strict();
export type CommandAccepted = z.infer<typeof commandAcceptedSchema>;

/** 列表页元数据；游标绑定 tenant/actor/filter/order/snapshot 水位。 */
export function pageSchema<T extends z.ZodType>(itemSchema: T, maxItems = 100) {
  return z
    .object({
      items: z.array(itemSchema).max(maxItems),
      next_cursor: pageCursorSchema.nullable(),
      has_more: z.boolean(),
      snapshot_at: timestampSchema,
      source_observed_at: timestampSchema,
      projection_revision: revisionSchema,
    })
    .strict()
    .superRefine((page, ctx) => {
      if (page.has_more && page.next_cursor === null) {
        ctx.addIssue({ code: 'custom', message: 'next_cursor_required_when_has_more', path: ['next_cursor'] });
      }
      if (!page.has_more && page.next_cursor !== null) {
        ctx.addIssue({ code: 'custom', message: 'next_cursor_forbidden_without_has_more', path: ['next_cursor'] });
      }
    });
}

export interface Page<T> {
  items: T[];
  next_cursor: PageCursor | null;
  has_more: boolean;
  snapshot_at: Timestamp;
  source_observed_at: Timestamp;
  projection_revision: Revision;
}

/** Harness revision 与 PM source_revision 不混用。 */
export const sourceVersionSchema = z
  .object({
    authority: z.literal('pm'),
    source_revision: revisionSchema,
    receipt_id: idSchema,
    observed_at: timestampSchema,
    stale_reason: z.string().min(1).max(2000).nullable(),
  })
  .strict();
export type SourceVersion = z.infer<typeof sourceVersionSchema>;

/** 仅 UI 提示；后端每次重新鉴权。 */
export const allowedActionSchema = z.enum([
  'message_leader',
  'view_runtime',
  'approve',
  'reject_approval',
  'override_decision',
  'accept_project',
  'reject_project',
  'reopen_project',
  'request_cancellation',
  'view_team',
  'view_asset',
  'request_recovery',
]);
export type AllowedAction = z.infer<typeof allowedActionSchema>;