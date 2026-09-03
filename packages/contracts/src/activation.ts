import { z } from 'zod';
import {
  digestSchema,
  evidenceRefSchema,
  idSchema,
  revisionSchema,
  streamSeqSchema,
  timestampSchema,
} from './common.js';
import { activationKindSchema, activationContextSchema, snapshotPublicationSchema } from './context-manifest.js';
import { workerEventBatchSchema } from './worker-events.js';
import { recoveryDirectiveSchema } from './recovery.js';

/**
 * C-PORTS · activation 判别联合与内部 v2 协议（CONTRACTS.md §6.2、§6.3）。
 *
 * lease_generation 是现 claim_generation 的新 wire 名；v1 入口显式转换。
 * 每次 Worker 进程启动新 incarnation；旧进程不可重用新租约。
 */
export const snapshotRefV2Schema = z
  .object({
    key: idSchema,
    object_version: idSchema,
    digest: digestSchema,
    byte_length: z.number().int().nonnegative(),
    generation: revisionSchema,
  })
  .strict();
export type SnapshotRefV2 = z.infer<typeof snapshotRefV2Schema>;

export const activationLeaseSchema = z
  .object({
    schema_version: z.literal(2),
    activation_id: idSchema,
    lease_id: idSchema,
    lease_generation: revisionSchema,
    worker_incarnation_id: idSchema,
    expires_at: timestampSchema,
    manifest_digest: digestSchema,
    context: activationContextSchema,
    snapshot_ref: snapshotRefV2Schema.nullable(),
    runner_profile_ref: idSchema,
  })
  .strict();
export type ActivationLease = z.infer<typeof activationLeaseSchema>;

/** member 只含 authority/attempt/binding 及 plan/policy epochs。 */
export const memberExecutionFenceSchema = z
  .object({
    kind: z.literal('member'),
    authority_epoch: idSchema,
    attempt_epoch: revisionSchema,
    binding_generation: revisionSchema,
    plan_digest: digestSchema,
    policy_version: revisionSchema,
    global_epoch: revisionSchema,
    project_epoch: revisionSchema,
  })
  .strict();

/** leader_direct 额外 lane_id/leader_epoch；禁止把 member 绑定当前 leader epoch。 */
export const leaderDirectExecutionFenceSchema = z
  .object({
    kind: z.literal('leader_direct'),
    authority_epoch: idSchema,
    attempt_epoch: revisionSchema,
    binding_generation: revisionSchema,
    plan_digest: digestSchema,
    policy_version: revisionSchema,
    global_epoch: revisionSchema,
    project_epoch: revisionSchema,
    lane_id: idSchema,
    leader_epoch: revisionSchema,
  })
  .strict();

export const executionFenceSchema = z.discriminatedUnion('kind', [
  memberExecutionFenceSchema,
  leaderDirectExecutionFenceSchema,
]);
export type ExecutionFence = z.infer<typeof executionFenceSchema>;

export const claimActivationRequestSchema = z
  .object({
    worker_incarnation_id: idSchema,
    accepted_kinds: z.array(activationKindSchema).min(1).max(2),
    runner_profile_ref: idSchema,
    ttl_ms: z.number().int().positive(),
  })
  .strict();
export type ClaimActivationRequest = z.infer<typeof claimActivationRequestSchema>;

/** 旧 `/internal/leases/claim` 只接受 workitem_execution。 */
export const claimActivationResponseSchema = z.object({ lease: activationLeaseSchema.nullable() }).strict();

export const renewActivationRequestSchema = z
  .object({
    lease_id: idSchema,
    lease_generation: revisionSchema,
    worker_incarnation_id: idSchema,
    ttl_ms: z.number().int().positive(),
  })
  .strict();

/** 失租拒绝 events/checkpoint/settle。 */
export const renewActivationResponseSchema = z.object({ expires_at: timestampSchema }).strict();

export const appendActivationEventsRequestSchema = z
  .object({
    batch_id: idSchema,
    events: workerEventBatchSchema.shape.events,
  })
  .strict();

export const publishCheckpointRequestSchema = z
  .object({
    expected_snapshot_generation: revisionSchema,
    snapshot: snapshotPublicationSchema,
  })
  .strict();

/** CAS 失败对象为孤立字节，宽限 GC，不能覆盖已发布 ref。 */
export const publishCheckpointResponseSchema = z
  .object({ published: z.literal(true), snapshot_ref: snapshotRefV2Schema })
  .strict();

export const restoreActivationResponseSchema = z
  .object({
    snapshot_ref: snapshotRefV2Schema,
    download: z
      .object({ method: z.enum(['GET']), url: z.string().min(1).max(4000), headers: z.record(z.string(), z.string().max(2000)) })
      .strict(),
    manifest_digest: digestSchema,
    recovery_directive: recoveryDirectiveSchema,
  })
  .strict();

/** settle 不自动 done/释放。 */
export const settleActivationRequestSchema = z
  .object({
    expected_snapshot_generation: revisionSchema,
    snapshot_ref: snapshotRefV2Schema,
    outcome: z.enum(['succeeded', 'failed', 'cancelled', 'unknown']),
    evidence_refs: z.array(evidenceRefSchema).max(100),
    mailbox_highwater: streamSeqSchema,
    event_highwater: streamSeqSchema,
  })
  .strict();

export const settleActivationResponseSchema = z
  .object({ persisted: z.literal(true), revision: revisionSchema })
  .strict();

/** gateway 扩展：leader_decision 不能调成员执行工具。 */
export const gatewayProposalRequestSchema = z
  .object({
    effect_id: idSchema,
    tool_call_id: idSchema,
    payload_digest: digestSchema,
    arguments: z.record(z.string(), z.unknown()),
    fence: executionFenceSchema,
  })
  .strict();