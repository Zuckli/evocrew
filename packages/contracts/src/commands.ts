import { z } from 'zod';
import {
  digestSchema,
  epochMillisSchema,
  evidenceRefSchema,
  idSchema,
  idempotencyKeySchema,
  revisionSchema,
} from './common.js';
import { assetRefSchema, validationLevelSchema } from './assets.js';
import { checkpointRefSchema } from './jobs.js';
import { actionSlotProposalSchema, presentationStepSchema } from './decisions.js';

/**
 * C-BASE · 完整命令边界（CONTRACTS.md §4）。
 *
 * 公共 envelope 为 `{schema_version:2,kind,payload,expected_revision}`；
 * 缺 schema_version 的 v1 请求仍由 ./index.js 解码。Actor/tenant/LeaderProof
 * 不从公共 body 接受——由服务端 ExecutionAuthority 补齐。
 */
export const commandKindSchema = z.enum([
  // 4.1 项目命令
  'CreateProject',
  'Message',
  'RevisePlan',
  'AssignWorkItem',
  'RecordResult',
  'ReviewWorkItem',
  'InvalidateWorkItem',
  'PublishPlanPresentation',
  'RequestApproval',
  'PauseProject',
  'ResumeProject',
  'PauseWorkItem',
  'ResumeWorkItem',
  'RegisterAsset',
  'RequestRecovery',
  'RequestResourceReclaim',
  'ConfirmRecoveryFromScratch',
  'RequestCancellation',
  'AcceptProject',
  'RejectProject',
  'ReopenProject',
  'ArchiveProject',
  // 4.2 团队/经验命令
  'HireMember',
  'ForkMember',
  'SetMemberLifecycle',
  'PublishMemoryCandidate',
  'ValidateMemory',
  'DeprecateMemory',
]);
export type CommandKind = z.infer<typeof commandKindSchema>;

export const runtimeRefSchema = z
  .object({ model: z.object({ provider: idSchema, id: idSchema }).strict() })
  .strict();
export type RuntimeRef = z.infer<typeof runtimeRefSchema>;

/** 资源/执行器需求是新规划 DTO，不把外部估计当资源分配事实。 */
export const resourceRequirementsSchema = z
  .object({
    gpu_count: z.number().int().nonnegative(),
    gpu_class: z.string().min(1).max(100).nullable(),
    memory_mb: z.number().int().nonnegative(),
    estimated_duration_seconds: z.number().int().positive(),
    lease_policy_id: idSchema.nullable(),
  })
  .strict();
export type ResourceRequirements = z.infer<typeof resourceRequirementsSchema>;

export const executorRequirementsSchema = z
  .object({
    capabilities: z.array(idSchema).max(100),
    member_id_preference: idSchema.nullable(),
    environment_digest: digestSchema.nullable(),
  })
  .strict();
export type ExecutorRequirements = z.infer<typeof executorRequirementsSchema>;

export const workItemDependencySchema = z
  .object({
    workitem_id: idSchema,
    accepted_revision: revisionSchema,
    asset_refs: z.array(assetRefSchema).max(100),
  })
  .strict();

export const workItemRevisionSchema = z
  .object({
    id: idSchema,
    title: z.string().min(1).max(500),
    revision: revisionSchema,
    parent_id: idSchema.nullable(),
    state: z.enum([
      'proposed',
      'ready',
      'in_progress',
      'awaiting_leader_review',
      'done',
      'blocked',
      'paused',
      'failed',
      'cancelled',
      'superseded',
    ]),
    dependencies: z.array(workItemDependencySchema).max(500),
    actions: z.array(actionSlotProposalSchema).max(100),
    evidence: z.array(evidenceRefSchema).max(500),
    acceptance_criteria: z.array(z.string().min(1).max(2000)).max(100),
    resource_requirements: resourceRequirementsSchema,
    executor_requirements: executorRequirementsSchema,
  })
  .strict();
export type WorkItemRevision = z.infer<typeof workItemRevisionSchema>;

const createProjectCommon = {
  team_id: idSchema,
  name: z.string().min(1).max(500),
  initial_message: z.string().max(8000).optional(),
  runtime: runtimeRefSchema.optional(),
};

/** 两分支互斥；自动分支必须匹配宿主已校验的有效 Decision。 */
export const createProjectPayloadSchema = z.union([
  z.object({ user_choice: z.literal('new'), ...createProjectCommon }).strict(),
  z
    .object({
      creation_basis: z
        .object({ kind: z.literal('superagent_decision'), decision_id: idSchema, decision_revision: revisionSchema })
        .strict(),
      ...createProjectCommon,
    })
    .strict(),
]);
export type CreateProjectPayload = z.infer<typeof createProjectPayloadSchema>;

export const revisePlanPayloadSchema = z
  .object({
    workitems: z.array(workItemRevisionSchema).max(500),
    reason: z.string().min(1).max(4000),
    runtime: runtimeRefSchema.optional(),
  })
  .strict();

export const reviewWorkItemPayloadSchema = z
  .object({
    workitem_id: idSchema,
    work_revision: revisionSchema,
    attempt_id: idSchema,
    decision: z.enum(['accepted', 'rework']),
    evidence: z.array(evidenceRefSchema).min(1).max(500),
    reason: z.string().min(1).max(4000),
    required_changes: z.array(z.string().min(1).max(2000)).max(100),
  })
  .strict();

export const publishPlanPresentationPayloadSchema = z
  .object({
    kind: z.enum(['execution', 'reclaim', 'recovery', 'scope_change']),
    plan_revision: revisionSchema,
    plan_digest: digestSchema,
    summary: z.string().min(1).max(8000),
    steps: z.array(presentationStepSchema).max(500),
    risks: z.array(z.string().min(1).max(2000)).max(100),
    expected_effects: z.array(z.string().min(1).max(2000)).max(100),
    required_assets: z.array(assetRefSchema).max(100),
  })
  .strict();

export const requestApprovalPayloadSchema = z
  .object({
    presentation_id: idSchema,
    requested_actions: z.array(idSchema).min(1).max(200),
    requested_targets: z.array(idSchema).min(1).max(200),
    max_expires_at: epochMillisSchema,
    reason: z.string().min(1).max(4000),
  })
  .strict();

export const requestRecoveryPayloadSchema = z
  .object({
    workitem_id: idSchema,
    work_revision: revisionSchema,
    predecessor_attempt_id: idSchema,
    job_id: idSchema.nullable(),
    mode: z.enum(['reattach', 'finalize', 'restart', 'quarantine']),
    presentation_id: idSchema,
    checkpoint: checkpointRefSchema.nullable(),
    reason: z.string().min(1).max(4000),
  })
  .strict();

export const registerAssetPayloadSchema = z
  .object({
    asset_id: idSchema,
    version: idSchema,
    transfer_id: idSchema,
    verification_receipt_id: idSchema,
    validation: validationLevelSchema,
    source_refs: z.array(evidenceRefSchema).max(100),
  })
  .strict();

/** 4.2 团队/经验命令；团队管理不构成执行许可。 */
export const hireMemberPayloadSchema = z
  .object({
    client_request_id: idempotencyKeySchema,
    role: z.literal('member'),
    name: z.string().min(1).max(500),
    capabilities: z.array(idSchema).max(100),
    reason: z.string().min(1).max(4000),
  })
  .strict();

export const forkMemberPayloadSchema = z
  .object({
    source_member_id: idSchema,
    source_memory_version: idSchema.nullable(),
    branch_snapshot_id: idSchema,
    target_team_id: idSchema,
    client_request_id: idempotencyKeySchema,
    reason: z.string().min(1).max(4000),
  })
  .strict();

export const setMemberLifecyclePayloadSchema = z
  .object({
    member_id: idSchema,
    expected_member_revision: revisionSchema,
    lifecycle: z.enum(['active', 'suspended', 'retired']),
    reason: z.string().min(1).max(4000),
  })
  .strict();

export const publishMemoryCandidatePayloadSchema = z
  .object({
    member_id: idSchema,
    predecessor: idSchema.nullable(),
    summary: z.string().min(1).max(8000),
    content_ref: idSchema,
    source_refs: z.array(evidenceRefSchema).max(100),
    applicability: z
      .object({
        tasks: z.array(idSchema).max(100),
        environments: z.array(idSchema).max(100),
        constraints: z.array(z.string().min(1).max(2000)).max(100),
      })
      .strict(),
    counterexamples: z.array(z.string().min(1).max(4000)).max(100),
    visibility: z.enum(['private', 'team', 'project']),
  })
  .strict();

export const validateMemoryPayloadSchema = z
  .object({
    member_id: idSchema,
    memory_version: idSchema,
    decision: z.enum(['validated', 'retracted']),
    evidence: z.array(evidenceRefSchema).min(1).max(100),
    reason: z.string().min(1).max(4000),
  })
  .strict();

export const deprecateMemoryPayloadSchema = z
  .object({
    member_id: idSchema,
    memory_version: idSchema,
    replacement_version: idSchema.nullable(),
    reason: z.string().min(1).max(4000),
    evidence: z.array(evidenceRefSchema).max(100),
  })
  .strict();

/** kind → payload schema 注册表；未知 kind 或多余字段一律拒绝。 */
export const commandPayloadSchemas = {
  CreateProject: createProjectPayloadSchema,
  Message: z.object({ text: z.string().min(1).max(8000) }).strict(),
  RevisePlan: revisePlanPayloadSchema,
  AssignWorkItem: z
    .object({ member_id: idSchema, workitem_id: idSchema, work_revision: revisionSchema })
    .strict(),
  /** Worker 仅提交证据；不接受客户端 `leader_accepted:true` 自证。 */
  RecordResult: z
    .object({ attempt_id: idSchema, workitem_id: idSchema, evidence: z.array(evidenceRefSchema).min(1).max(500) })
    .strict(),
  ReviewWorkItem: reviewWorkItemPayloadSchema,
  InvalidateWorkItem: z
    .object({
      workitem_id: idSchema,
      work_revision: revisionSchema,
      reason: z.string().min(1).max(4000),
      affected_workitems: z.array(idSchema).max(500),
    })
    .strict(),
  PublishPlanPresentation: publishPlanPresentationPayloadSchema,
  RequestApproval: requestApprovalPayloadSchema,
  PauseProject: z.object({ reason: z.string().min(1).max(4000) }).strict(),
  ResumeProject: z.object({ reason: z.string().min(1).max(4000), presentation_id: idSchema }).strict(),
  PauseWorkItem: z
    .object({ workitem_id: idSchema, work_revision: revisionSchema, reason: z.string().min(1).max(4000) })
    .strict(),
  ResumeWorkItem: z
    .object({
      workitem_id: idSchema,
      work_revision: revisionSchema,
      reason: z.string().min(1).max(4000),
      presentation_id: idSchema,
    })
    .strict(),
  RegisterAsset: registerAssetPayloadSchema,
  RequestRecovery: requestRecoveryPayloadSchema,
  RequestResourceReclaim: z
    .object({ job_id: idSchema, lease_id: idSchema, presentation_id: idSchema, reason: z.string().min(1).max(4000) })
    .strict(),
  ConfirmRecoveryFromScratch: z
    .object({
      workitem_id: idSchema,
      work_revision: revisionSchema,
      predecessor_attempt_id: idSchema,
      job_id: idSchema,
      presentation_id: idSchema,
      reason: z.string().min(1).max(4000),
    })
    .strict(),
  RequestCancellation: z.object({ reason: z.string().max(4000).optional() }).strict(),
  AcceptProject: z.object({ evidence: z.array(evidenceRefSchema).min(1).max(500) }).strict(),
  RejectProject: z.object({ reason: z.string().min(1).max(4000) }).strict(),
  ReopenProject: z
    .object({ user_choice: z.literal('reopen'), reason: z.string().min(1).max(4000), presentation_id: idSchema.nullable() })
    .strict(),
  ArchiveProject: z.object({ reason: z.string().min(1).max(4000) }).strict(),
  HireMember: hireMemberPayloadSchema,
  ForkMember: forkMemberPayloadSchema,
  SetMemberLifecycle: setMemberLifecyclePayloadSchema,
  PublishMemoryCandidate: publishMemoryCandidatePayloadSchema,
  ValidateMemory: validateMemoryPayloadSchema,
  DeprecateMemory: deprecateMemoryPayloadSchema,
} satisfies Record<CommandKind, z.ZodType>;

export const TEAM_COMMAND_KINDS = [
  'HireMember',
  'ForkMember',
  'SetMemberLifecycle',
  'PublishMemoryCandidate',
  'ValidateMemory',
  'DeprecateMemory',
] as const satisfies readonly CommandKind[];

/** 团队命令走 team_commands，不伪造 project。 */
export function isTeamCommandKind(kind: CommandKind): boolean {
  return (TEAM_COMMAND_KINDS as readonly string[]).includes(kind);
}

export const commandEnvelopeV2Schema = z
  .object({
    schema_version: z.literal(2),
    kind: commandKindSchema,
    payload: z.unknown(),
    expected_revision: revisionSchema.optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    const payloadResult = commandPayloadSchemas[input.kind].safeParse(input.payload);
    if (!payloadResult.success) {
      for (const issue of payloadResult.error.issues) {
        ctx.addIssue({ code: 'custom', message: issue.message, path: ['payload', ...issue.path] });
      }
    }
    const lifecycleWrite = input.kind !== 'CreateProject' && !isTeamCommandKind(input.kind);
    if (lifecycleWrite && input.expected_revision === undefined) {
      ctx.addIssue({ code: 'custom', message: 'expected_revision_required', path: ['expected_revision'] });
    }
    if (input.kind === 'CreateProject' && input.expected_revision !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'expected_revision_not_applicable', path: ['expected_revision'] });
    }
  });
export type CommandEnvelopeV2 = z.infer<typeof commandEnvelopeV2Schema>;

/** 团队命令 envelope：CAS 字段在 payload 内（expected_member_revision 等）。 */
export const teamCommandEnvelopeSchema = z
  .object({
    schema_version: z.literal(2),
    kind: z.enum(TEAM_COMMAND_KINDS),
    payload: z.unknown(),
  })
  .strict()
  .superRefine((input, ctx) => {
    const result = commandPayloadSchemas[input.kind].safeParse(input.payload);
    if (!result.success) {
      for (const issue of result.error.issues) {
        ctx.addIssue({ code: 'custom', message: issue.message, path: ['payload', ...issue.path] });
      }
    }
  });
export type TeamCommandEnvelope = z.infer<typeof teamCommandEnvelopeSchema>;

export const riskProposalPayloadSchema = z
  .object({
    risk_id: idSchema,
    category: z.enum(['scope', 'dependency', 'resource', 'security', 'quality']),
    severity: z.enum(['low', 'medium', 'high']),
    description: z.string().min(1).max(4000),
    affected_workitem_ids: z.array(idSchema).max(500),
    evidence_refs: z.array(evidenceRefSchema).max(100),
    mitigation: z.string().min(1).max(4000),
  })
  .strict();

export const questionProposalPayloadSchema = z
  .object({
    question_id: idSchema,
    text: z.string().min(1).max(8000),
    answer_options: z.array(z.string().min(1).max(2000)).max(50),
    blocking: z.boolean(),
    affected_workitem_ids: z.array(idSchema).max(500),
  })
  .strict();

/** 受控 Leader 提案出口（§6.5）：不能借 proposal 调 Worker 工具、自批或发明资产回执。 */
export const leaderProposalSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('plan'), payload: revisePlanPayloadSchema }).strict(),
  z.object({ kind: z.literal('review'), payload: reviewWorkItemPayloadSchema }).strict(),
  z.object({ kind: z.literal('assign'), payload: commandPayloadSchemas.AssignWorkItem }).strict(),
  z.object({ kind: z.literal('presentation'), payload: publishPlanPresentationPayloadSchema }).strict(),
  z.object({ kind: z.literal('risk'), payload: riskProposalPayloadSchema }).strict(),
  z.object({ kind: z.literal('question'), payload: questionProposalPayloadSchema }).strict(),
]);
export type LeaderProposal = z.infer<typeof leaderProposalSchema>;

export const leaderProposalRequestSchema = z
  .object({
    activation_id: idSchema,
    lease_id: idSchema,
    lease_generation: revisionSchema,
    worker_incarnation_id: idSchema,
    proposal_id: idSchema,
    expected_source_revision: revisionSchema,
    expected_plan_revision: revisionSchema,
    fence: z.object({ authority_epoch: idSchema, lane_id: idSchema, leader_epoch: revisionSchema }).strict(),
    proposal: leaderProposalSchema,
  })
  .strict();
export type LeaderProposalRequest = z.infer<typeof leaderProposalRequestSchema>;

export const leaderProposalAcceptedSchema = z
  .object({
    proposal_id: idSchema,
    command_id: idSchema,
    status_url: z.string().min(1).max(2000),
    status: z.string().min(1).max(100),
  })
  .strict();