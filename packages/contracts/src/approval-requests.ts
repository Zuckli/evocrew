import { z } from 'zod';
import {
  allowedActionSchema,
  digestSchema,
  epochMillisSchema,
  idSchema,
  revisionSchema,
} from './common.js';
import { approvalRequestStateSchema } from './lifecycle.js';
import { planPresentationSchema } from './decisions.js';

/**
 * C-UI · 审批请求与政策契约（CONTRACTS.md §3.1、§3.2、§3.3、§8）。
 *
 * 被批准范围只能为请求子集；reject 必须 reason；Leader/Member 不可自批。
 * expires_at / max_expires_at 为 Unix 毫秒整数（审批专用）。
 */
export const approvalRequestViewSchema = z
  .object({
    request_id: idSchema,
    revision: revisionSchema,
    project_id: idSchema,
    presentation_id: idSchema,
    presentation: planPresentationSchema,
    plan_digest: digestSchema,
    policy_version: revisionSchema,
    global_epoch: revisionSchema,
    project_epoch: revisionSchema,
    requested_actions: z.array(idSchema).max(200),
    requested_targets: z.array(idSchema).max(200),
    max_expires_at: epochMillisSchema,
    state: approvalRequestStateSchema,
    approval_id: idSchema.nullable(),
    resolution_reason: z.string().min(1).max(4000).nullable(),
    allowed_actions: z.array(allowedActionSchema).max(50),
  })
  .strict();
export type ApprovalRequestView = z.infer<typeof approvalRequestViewSchema>;

export const approvalDecisionSchema = z.enum(['approved', 'rejected']);
export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

/** v2 嵌套路由 body：CAS 依据 expected_request_revision。 */
export const approvalRequestDecisionBodySchema = z
  .object({
    expected_request_revision: revisionSchema,
    plan_digest: digestSchema,
    policy_version: revisionSchema,
    decision: approvalDecisionSchema,
    expires_at: epochMillisSchema,
    actions: z.array(idSchema).min(1).max(200),
    targets: z.array(idSchema).min(1).max(200),
    reason: z.string().max(4000).optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.decision === 'rejected' && !body.reason) {
      ctx.addIssue({ code: 'custom', message: 'rejection_reason_required', path: ['reason'] });
    }
  });
export type ApprovalRequestDecisionBody = z.infer<typeof approvalRequestDecisionBodySchema>;

/** 200 = 已确认；202 = 已受理但 PM 结果未知。 */
export const approvalRequestDecisionResultSchema = z.union([
  z
    .object({
      confirmed: z.literal(true),
      approval_id: idSchema,
      request_revision: revisionSchema,
    })
    .strict(),
  z
    .object({
      confirmed: z.literal(false),
      command_id: idSchema,
      status_url: z.string().min(1).max(2000),
      status: z.literal('outcome_unknown'),
    })
    .strict(),
]);
export type ApprovalRequestDecisionResult = z.infer<typeof approvalRequestDecisionResultSchema>;

/** 旧 POST /v1/projects/:p/approvals 兼容 body。 */
export const legacyApprovalBodySchema = z
  .object({
    plan_digest: digestSchema,
    policy_version: revisionSchema,
    decision: approvalDecisionSchema,
    expires_at: epochMillisSchema,
    actions: z.array(idSchema).min(1).max(200),
    targets: z.array(idSchema).min(1).max(200),
  })
  .strict();

export const legacyApprovalResponseSchema = z
  .object({ confirmed: z.literal(true), approval_id: idSchema })
  .strict();

export const permissionModeSchema = z.enum(['request_approval', 'full_access']);
export type PermissionModeWire = z.infer<typeof permissionModeSchema>;

/** global scope=`*` 仅管理员；提权需 PM 确认。 */
export const policySetRequestSchema = z
  .object({
    mode: permissionModeSchema.nullable(),
    expected_version: revisionSchema,
    lift_barrier: z.boolean().optional(),
    expected_epoch: revisionSchema.optional(),
  })
  .strict();
export type PolicySetRequest = z.infer<typeof policySetRequestSchema>;

export const pmSyncStateSchema = z.enum(['applied', 'pending', 'failed', 'unavailable']);
export type PmSyncState = z.infer<typeof pmSyncStateSchema>;

/** 本地先冻结；PM 失败不回滚冻结。 */
export const policyRevokeResponseSchema = z
  .object({
    frozen: z.literal(true),
    barrier_id: idSchema,
    epoch: revisionSchema,
    pm_sync: pmSyncStateSchema,
  })
  .strict();
export type PolicyRevokeResponse = z.infer<typeof policyRevokeResponseSchema>;

/** 撤销后已过 dispatch_committed 的动作只能显示"可能在途"并进入对账。 */
export const policyChangeEventStateSchema = z.enum(['frozen', 'pending_pm', 'confirmed', 'pm_failed']);
export type PolicyChangeEventState = z.infer<typeof policyChangeEventStateSchema>;