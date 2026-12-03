import { z } from 'zod';
import {
  digestSchema,
  evidenceRefSchema,
  idSchema,
  jsonObjectSchema,
  revisionSchema,
  timestampSchema,
} from './common.js';
import { assetRefSchema } from './assets.js';

/**
 * C-PM · PM 权威记录与受保护写（CONTRACTS.md §6.1、§7.3）。
 *
 * PM 是唯一业务权威；Harness 只存待提交意图与投影。每记录含 tenant/workspace/
 * project/actor/correlation/source_revision；Plane 同事务校验 expected_revision
 * 与 request_key/payload_digest，掉响应按 request_key 查回 receipt。
 */
export const pmRecordEnvelopeSchema = z
  .object({
    tenant_id: idSchema,
    workspace_id: idSchema,
    project_id: idSchema,
    actor_id: idSchema,
    correlation_id: idSchema,
    source_revision: revisionSchema,
  })
  .strict();
export type PmRecordEnvelope = z.infer<typeof pmRecordEnvelopeSchema>;

export const pmRecordKindSchema = z.enum([
  'project_business_state',
  'plan_revision',
  'workitem_revision',
  'business_decision',
  'risk_record',
  'plan_presentation',
  'approval_request',
  'policy_version',
  'approval_decision',
  'result_review',
  'asset_registration',
  'project_acceptance',
  'source_mapping',
  'request_receipt',
]);
export type PmRecordKind = z.infer<typeof pmRecordKindSchema>;

/** 稳定 request key + 摘要；同键异摘要冲突。 */
export const pmProtectedCommandSchema = z
  .object({
    kind: pmRecordKindSchema,
    request_key: idSchema,
    payload_digest: digestSchema,
    expected_revision: revisionSchema.nullable(),
    payload: jsonObjectSchema,
  })
  .strict();
export type PmProtectedCommand = z.infer<typeof pmProtectedCommandSchema>;

export const pmReceiptSchema = z
  .object({
    receipt_id: idSchema,
    request_key: idSchema,
    payload_digest: digestSchema,
    source_revision: revisionSchema,
    outcome: z.enum(['confirmed', 'rejected']),
    observed_at: timestampSchema,
    record_refs: z.array(evidenceRefSchema).max(100),
  })
  .strict();
export type PmReceipt = z.infer<typeof pmReceiptSchema>;

/** 条件写能力必须以 verified 证据声明；preflight GET+PATCH 不能标原子 CAS。 */
export const pmConditionalWriteSchema = z
  .object({
    mode: z.enum(['atomic', 'preflight_only', 'none']),
    verified: z.boolean(),
    evidence_ref: idSchema.nullable(),
  })
  .strict();
export type PmConditionalWrite = z.infer<typeof pmConditionalWriteSchema>;

export const pmIdempotencySchema = z
  .object({
    atomic: z.boolean(),
    scope: z.string().min(1).max(300),
    retention_ms: z.number().int().nonnegative(),
    parameter_conflict: z.boolean(),
    verified: z.boolean(),
  })
  .strict();
export type PmIdempotency = z.infer<typeof pmIdempotencySchema>;

/** PlanRevision：计划摘要/验收标准。 */
export const pmPlanRevisionRecordSchema = pmRecordEnvelopeSchema
  .extend({
    plan_revision: revisionSchema,
    plan_digest: digestSchema,
    summary: z.string().min(1).max(8000),
    acceptance_criteria: z.array(z.string().min(1).max(2000)).max(100),
    supersedes: revisionSchema.nullable(),
  })
  .strict();

/** WorkItemRevision：父子边不算依赖；依赖固定 accepted_revision + 固定资产。 */
export const pmWorkItemRevisionRecordSchema = pmRecordEnvelopeSchema
  .extend({
    workitem_id: idSchema,
    work_revision: revisionSchema,
    parent_id: idSchema.nullable(),
    title: z.string().min(1).max(500),
    state: z.string().min(1).max(100),
    dependencies: z
      .array(
        z
          .object({ workitem_id: idSchema, accepted_revision: revisionSchema, asset_refs: z.array(assetRefSchema).max(100) })
          .strict(),
      )
      .max(500),
    evidence: z.array(evidenceRefSchema).max(500),
    acceptance_criteria: z.array(z.string().min(1).max(2000)).max(100),
  })
  .strict();

/** 三种事实独立：Plane issue Done、Leader 接受、用户项目验收。 */
export const pmResultReviewRecordSchema = pmRecordEnvelopeSchema
  .extend({
    workitem_id: idSchema,
    work_revision: revisionSchema,
    attempt_id: idSchema,
    decision: z.enum(['accepted', 'rework']),
    evidence: z.array(evidenceRefSchema).min(1).max(500),
    reason: z.string().min(1).max(4000),
  })
  .strict();

export const pmAcceptanceRecordSchema = pmRecordEnvelopeSchema
  .extend({
    decision: z.enum(['accepted', 'rejected']),
    evidence: z.array(evidenceRefSchema).max(500),
    reason: z.string().max(4000).nullable(),
  })
  .strict();

export const pmAssetRegistrationRecordSchema = pmRecordEnvelopeSchema
  .extend({
    asset_id: idSchema,
    version: idSchema,
    object_version: idSchema,
    digest: digestSchema,
    byte_length: z.number().int().nonnegative(),
    validation: z.enum(['V1', 'V2', 'V3', 'V4']),
    registration: z.enum(['pending', 'confirmed', 'conflict']),
  })
  .strict();

export const pmPolicyVersionRecordSchema = pmRecordEnvelopeSchema
  .extend({
    scope: idSchema,
    mode: z.enum(['request_approval', 'full_access']).nullable(),
    policy_version: revisionSchema,
    global_epoch: revisionSchema,
    project_epoch: revisionSchema,
  })
  .strict();