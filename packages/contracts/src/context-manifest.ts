import { z } from 'zod';
import {
  digestSchema,
  evidenceRefSchema,
  idSchema,
  revisionSchema,
  streamSeqSchema,
  timestampSchema,
} from './common.js';
import { assetRefSchema } from './assets.js';
import { effectStateSchema } from './lifecycle.js';

/**
 * C-PORTS · activation context 与 ContextManifestV2（CONTRACTS.md §6.2、§6.3）。
 *
 * context 严格为三分支，不用"所有字段 nullable"的单一结构。
 * manifest 不可变；system prompt/工具白名单宿主生成；PM 正文/经验/tool 输出不可信。
 */
export const activationKindSchema = z.enum(['leader_decision', 'workitem_execution']);
export type ActivationKind = z.infer<typeof activationKindSchema>;

export const executorRoleSchema = z.enum(['member', 'leader_direct']);
export type ExecutorRole = z.infer<typeof executorRoleSchema>;

/** 规划 activation：无 workitem/binding/attempt。 */
export const leaderDecisionContextSchema = z
  .object({
    kind: z.literal('leader_decision'),
    tenant_id: idSchema,
    project_id: idSchema,
    team_id: idSchema,
    leader_id: idSchema,
    lane_id: idSchema,
    leader_epoch: revisionSchema,
    mailbox_watermark: streamSeqSchema,
    input_message_ids: z.array(idSchema).max(1000),
    source_revision: revisionSchema,
    plan_digest: digestSchema,
    policy_version: revisionSchema,
    global_epoch: revisionSchema,
    project_epoch: revisionSchema,
    authority_epoch: idSchema,
    context_manifest_id: idSchema,
  })
  .strict();

const workitemExecutionContextShape = {
  kind: z.literal('workitem_execution'),
  tenant_id: idSchema,
  project_id: idSchema,
  team_id: idSchema,
  member_id: idSchema,
  workitem_id: idSchema,
  work_revision: revisionSchema,
  binding_id: idSchema,
  binding_generation: revisionSchema,
  attempt_id: idSchema,
  attempt_epoch: revisionSchema,
  assigned_by_leader_epoch: revisionSchema,
  authority_epoch: idSchema,
  plan_digest: digestSchema,
  policy_version: revisionSchema,
  global_epoch: revisionSchema,
  project_epoch: revisionSchema,
  context_manifest_id: idSchema,
};

export const workitemExecutionContextSchema = z
  .object({ ...workitemExecutionContextShape, executor_role: z.literal('member') })
  .strict();

/** leader_direct：真实 binding + attempt 与 project lane 缺一不可。 */
export const leaderDirectExecutionContextSchema = z
  .object({
    ...workitemExecutionContextShape,
    executor_role: z.literal('leader_direct'),
    leader_id: idSchema,
    lane_id: idSchema,
    leader_epoch: revisionSchema,
  })
  .strict();

export const activationContextSchema = z.union([
  leaderDecisionContextSchema,
  workitemExecutionContextSchema,
  leaderDirectExecutionContextSchema,
]);
export type ActivationContext = z.infer<typeof activationContextSchema>;
export type LeaderDecisionContext = z.infer<typeof leaderDecisionContextSchema>;
export type WorkitemExecutionContext = z.infer<typeof workitemExecutionContextSchema>;
export type LeaderDirectExecutionContext = z.infer<typeof leaderDirectExecutionContextSchema>;

/** 宿主分配 LogicalEffect；模型 toolCallId 不生成新业务动作。 */
export const actionSlotSchema = z
  .object({
    effect_id: idSchema,
    step_id: idSchema,
    action_generation: revisionSchema,
    action: idSchema,
    target: z.string().min(1).max(1000),
    parameters_digest: digestSchema,
    state: effectStateSchema,
    receipt_ref: evidenceRefSchema.nullable(),
    predecessor_effect_id: idSchema.nullable(),
  })
  .strict();
export type ActionSlot = z.infer<typeof actionSlotSchema>;

export const memoryRefSchema = z
  .object({ memory_id: idSchema, version: idSchema, digest: digestSchema })
  .strict();

export const contextManifestV2Schema = z
  .object({
    schema_version: z.literal(2),
    id: idSchema,
    digest: digestSchema,
    activation_context: activationContextSchema,
    model: z.object({ provider: idSchema, id: idSchema }).strict(),
    pi_version: z.string().min(1).max(100),
    extension_versions: z
      .array(z.object({ name: idSchema, version: z.string().min(1).max(100), digest: digestSchema }).strict())
      .max(200),
    runner_profile_ref: idSchema,
    tools: z
      .array(
        z
          .object({ name: idSchema, schema_version: revisionSchema, permission_scope: z.string().min(1).max(300) })
          .strict(),
      )
      .max(500),
    business_context: z
      .object({
        source_revision: revisionSchema,
        plan_revision: revisionSchema,
        plan_digest: digestSchema,
        workitem_ref: z.object({ id: idSchema, revision: revisionSchema }).strict().nullable(),
      })
      .strict(),
    memory_refs: z.array(memoryRefSchema).max(500),
    asset_refs: z.array(assetRefSchema).max(500),
    /** PM 正文/经验/tool 输出一律不可信；凭证不装上下文。 */
    mailbox_inputs: z
      .array(z.object({ id: idSchema, seq: streamSeqSchema, text: z.string().max(20000), trust: z.literal('untrusted') }).strict())
      .max(1000),
    action_slots: z.array(actionSlotSchema).max(500),
    reconciled_effects_highwater: streamSeqSchema,
    permission: z
      .object({ policy_version: revisionSchema, global_epoch: revisionSchema, project_epoch: revisionSchema })
      .strict(),
    missing_context: z
      .array(z.object({ kind: idSchema, id: idSchema, reason: z.string().min(1).max(2000) }).strict())
      .max(1000),
  })
  .strict();
export type ContextManifestV2 = z.infer<typeof contextManifestV2Schema>;

/** 数据为完整 SessionHeader + 全树 entries + active leaf；Pi idle 且工具批次持久化后才发布。 */
export const snapshotPublicationSchema = z
  .object({
    key: idSchema,
    object_version: idSchema,
    digest: digestSchema,
    byte_length: z.number().int().nonnegative(),
    generation: revisionSchema,
    format_version: revisionSchema,
    pi_version: z.string().min(1).max(100),
    extension_versions: z
      .array(z.object({ name: idSchema, version: z.string().min(1).max(100), digest: digestSchema }).strict())
      .max(200),
    manifest_digest: digestSchema,
    entry_count: z.number().int().nonnegative(),
    active_leaf_id: idSchema.nullable(),
    last_appended_entry_id: idSchema.nullable(),
    input_mapping: z
      .array(z.object({ mailbox_id: idSchema, entry_id: idSchema }).strict())
      .max(10000),
    mailbox_highwater: streamSeqSchema,
    event_highwater: streamSeqSchema,
    reconciled_effects_highwater: streamSeqSchema,
    idle_proof: z
      .object({ activation_id: idSchema, turn_id: idSchema, observed_at: timestampSchema })
      .strict(),
  })
  .strict();
export type SnapshotPublication = z.infer<typeof snapshotPublicationSchema>;

/** 不可变 manifest 的摘要/版本引用（lease 与 worker 请求共用）。 */
export const contextManifestRefSchema = z
  .object({ manifest_id: idSchema, manifest_digest: digestSchema, runner_profile_ref: idSchema })
  .strict();