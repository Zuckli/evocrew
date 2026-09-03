import { z } from 'zod';
import { evidenceRefSchema, idSchema, revisionSchema } from './common.js';
import { checkpointRefSchema } from './jobs.js';
import { reclaimPhaseSchema, recoveryModeSchema, recoveryStateSchema } from './lifecycle.js';

/**
 * C-DATA · 作业恢复与资源回收契约（CONTRACTS.md §6.4、§8）。
 *
 * mode 是请求；宿主根据观测拒绝不合法分支。unknown 不允许绕过创建新 job。
 */
export const recoveryPlanSchema = z
  .object({
    recovery_id: idSchema,
    predecessor_attempt_id: idSchema,
    workitem_id: idSchema,
    work_revision: revisionSchema,
    mode: recoveryModeSchema,
    job_id: idSchema,
    job_observation_version: idSchema,
    lease_observation_version: idSchema,
    checkpoint: checkpointRefSchema.nullable(),
    presentation_id: idSchema,
    reason: z.string().min(1).max(4000),
    evidence_refs: z.array(evidenceRefSchema).max(100),
  })
  .strict();
export type RecoveryPlan = z.infer<typeof recoveryPlanSchema>;

export const recoveryViewSchema = z
  .object({
    recovery_id: idSchema,
    predecessor_attempt_id: idSchema,
    workitem_id: idSchema,
    work_revision: revisionSchema,
    state: recoveryStateSchema,
    mode: recoveryModeSchema,
    new_attempt_id: idSchema.nullable(),
    job_id: idSchema,
    quarantine_reason: z.string().min(1).max(4000).nullable(),
    revision: revisionSchema,
  })
  .strict();
export type RecoveryView = z.infer<typeof recoveryViewSchema>;

/** restore 返回的恢复指令；只有证实边界或 context_rebuilt 才可安全回退。 */
export const recoveryDirectiveSchema = z
  .object({
    mode: recoveryModeSchema,
    reason: z.string().min(1).max(4000),
    presentation_id: idSchema.nullable(),
    context_rebuilt: z.boolean(),
  })
  .strict();
export type RecoveryDirective = z.infer<typeof recoveryDirectiveSchema>;

export const reclaimRequestSchema = z
  .object({
    job_id: idSchema,
    lease_id: idSchema,
    presentation_id: idSchema,
    reason: z.string().min(1).max(4000),
  })
  .strict();
export type ReclaimRequest = z.infer<typeof reclaimRequestSchema>;

/** 通知不授予 save/stop/release 权；强抢占单独记损失。 */
export const reclaimWorkflowSchema = z
  .object({
    reclaim_id: idSchema,
    job_id: idSchema,
    lease_id: idSchema,
    phase: reclaimPhaseSchema,
    presentation_id: idSchema,
    required_effects: z.array(idSchema).max(100),
    proof_refs: z.array(evidenceRefSchema).max(100),
    loss_recorded: z.boolean(),
    revision: revisionSchema,
  })
  .strict();
export type ReclaimWorkflow = z.infer<typeof reclaimWorkflowSchema>;