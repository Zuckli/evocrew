import { z } from 'zod';
import { digestSchema, evidenceRefSchema, idSchema, revisionSchema, timestampSchema } from './common.js';
import { assetRefSchema, validationLevelSchema } from './assets.js';
import {
  jobDesiredStateSchema,
  jobObservedStateSchema,
  resourceLeaseStateSchema,
} from './lifecycle.js';

/**
 * C-DATA · 外部作业与资源租约契约（CONTRACTS.md §3.3、§6.4、§7.2）。
 *
 * 真实作业/资源系统是权威；本地只有意图与观测。unknown 或缺 lease 证明都不能显示已安全释放。
 */
export const resourceShapeSchema = z
  .object({
    gpu_count: z.number().int().nonnegative(),
    gpu_class: z.string().min(1).max(100).nullable(),
    memory_mb: z.number().int().nonnegative(),
  })
  .strict();
export type ResourceShape = z.infer<typeof resourceShapeSchema>;

export const leaseTerminalProofSchema = z
  .object({
    kind: z.enum(['provider_release_receipt', 'provider_expiry', 'provider_revocation']),
    receipt_id: idSchema,
    observed_at: timestampSchema,
  })
  .strict();
export type LeaseTerminalProof = z.infer<typeof leaseTerminalProofSchema>;

export const leaseOwnerSchema = z
  .object({
    tenant_id: idSchema,
    project_id: idSchema,
    job_id: idSchema.nullable(),
  })
  .strict();

/**
 * terminal_proof 仅真实资源权威可证明；本地 test 开关、GPU 利用率 0、
 * job 不在列表、lease_state=null 都不能替代。
 */
export const resourceLeaseObservationSchema = z
  .object({
    lease_id: idSchema,
    provider: idSchema,
    namespace: idSchema,
    external_lease_id: idSchema,
    owner: leaseOwnerSchema,
    state: resourceLeaseStateSchema,
    resource_shape: resourceShapeSchema,
    authority_version: idSchema,
    observed_at: timestampSchema,
    expires_at: timestampSchema.nullable(),
    terminal_proof: leaseTerminalProofSchema.nullable(),
  })
  .strict();
export type ResourceLeaseObservation = z.infer<typeof resourceLeaseObservationSchema>;

export const leaseRefSchema = z
  .object({
    lease_id: idSchema,
    provider: idSchema,
    namespace: idSchema,
    external_lease_id: idSchema,
    authority_version: idSchema,
  })
  .strict();
export type LeaseRef = z.infer<typeof leaseRefSchema>;

export const checkpointRefSchema = z
  .object({
    asset_id: idSchema,
    version: idSchema,
    object_version: idSchema,
    digest: digestSchema,
    validation: validationLevelSchema,
    job_id: idSchema,
    step: z.number().int().nonnegative(),
    environment_digest: digestSchema,
    configuration_digest: digestSchema,
    resource_shape: resourceShapeSchema,
    compatibility_evidence: z.array(evidenceRefSchema).max(100),
  })
  .strict();
export type CheckpointRef = z.infer<typeof checkpointRefSchema>;

/** command_ref 引用已批准配置，不能以任意 shell 绕 action schema。 */
export const jobSubmissionSchema = z
  .object({
    job_id: idSchema,
    request_key: idSchema,
    execution_intent_id: idSchema,
    effect_id: idSchema,
    payload_digest: digestSchema,
    lease_ref: leaseRefSchema,
    environment_digest: digestSchema,
    configuration_digest: digestSchema,
    checkpoint: checkpointRefSchema.nullable(),
    resources: resourceShapeSchema,
    command_ref: z
      .object({ kind: z.enum(['approved_action', 'image_entrypoint']), ref_id: idSchema, digest: digestSchema })
      .strict(),
  })
  .strict();
export type JobSubmission = z.infer<typeof jobSubmissionSchema>;

export const jobTerminalProofSchema = z
  .object({
    state: z.enum(['succeeded', 'failed', 'stopped']),
    receipt_id: idSchema,
  })
  .strict();

/** 只有验证同键幂等/参数冲突/保留期或终局 tombstone/fence 才可重送。 */
export const lateAcceptanceImpossibleProofSchema = z
  .object({
    kind: z.enum(['idempotent_same_key', 'tombstone', 'external_fence']),
    scope: z.string().min(1).max(300),
    valid_until: timestampSchema.nullable(),
    receipt_id: idSchema,
  })
  .strict();

export const jobObservationSchema = z
  .object({
    job_id: idSchema,
    external_job_id: idSchema.nullable(),
    observed_state: jobObservedStateSchema,
    observed_at: timestampSchema,
    provider_revision: idSchema.nullable(),
    evidence_refs: z.array(evidenceRefSchema).max(100),
    terminal_proof: jobTerminalProofSchema.nullable(),
    late_acceptance_impossible_proof: lateAcceptanceImpossibleProofSchema.nullable(),
  })
  .strict();
export type JobObservation = z.infer<typeof jobObservationSchema>;

export const reconciliationStateSchema = z.enum(['pending', 'in_sync', 'reconciling', 'unknown', 'quarantined']);
export type ReconciliationState = z.infer<typeof reconciliationStateSchema>;

/** desired/observed/lease/checkpoint/reconcile 证据分离。 */
export const jobViewSchema = z
  .object({
    job_id: idSchema,
    project_id: idSchema,
    workitem_id: idSchema,
    platform: idSchema,
    namespace: idSchema,
    external_job_id: idSchema.nullable(),
    request_key: idSchema,
    origin_attempt: idSchema,
    predecessor_job: idSchema.nullable(),
    desired_state: jobDesiredStateSchema,
    observed_state: jobObservedStateSchema,
    observed_at: timestampSchema.nullable(),
    reconciliation_state: reconciliationStateSchema,
    lease: resourceLeaseObservationSchema.nullable(),
    checkpoints: z.array(checkpointRefSchema).max(1000),
    last_evidence: z.array(evidenceRefSchema).max(100),
    revision: revisionSchema,
  })
  .strict();
export type JobView = z.infer<typeof jobViewSchema>;

/** 已验真固定 checkpoint 的资产引用，供恢复/回收共用。 */
export const checkpointAssetRefSchema = assetRefSchema;