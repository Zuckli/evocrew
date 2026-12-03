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
import { decisionStateSchema } from './lifecycle.js';

/**
 * C-UI · 决策与计划呈现契约（CONTRACTS.md §3.3、§4、§5.3）。
 *
 * confidence 不独自授权；不同理由/状态不能用自由字符串覆盖。
 */
export const decisionIntentSchema = z.enum([
  'ask_status',
  'clarify',
  'deliver_project',
  'change_requirement',
  'accept_delivery',
]);
export type DecisionIntent = z.infer<typeof decisionIntentSchema>;

export const routingDecisionSchema = z.enum(['new_project', 'attach_to_existing', 'ask_user']);
export type RoutingDecision = z.infer<typeof routingDecisionSchema>;

export const teamChoiceSchema = z
  .object({
    decision: z.enum(['reuse', 'create']),
    team_id: idSchema.nullable(),
    leader_id: idSchema.nullable(),
    member_strategy: z.enum(['reuse', 'hire', 'fork_member']),
  })
  .strict();
export type TeamChoice = z.infer<typeof teamChoiceSchema>;

/** Harness revision 与 PM source_revision 不混用。 */
export const inputVersionsSchema = z
  .object({
    conversation_revision: revisionSchema,
    project_source_revisions: z
      .array(z.object({ project_id: idSchema, source_revision: revisionSchema }).strict())
      .max(100),
    team_revisions: z.array(z.object({ team_id: idSchema, revision: revisionSchema }).strict()).max(100),
  })
  .strict();
export type InputVersions = z.infer<typeof inputVersionsSchema>;

export const decisionViewSchema = z
  .object({
    decision_id: idSchema,
    revision: revisionSchema,
    conversation_id: idSchema,
    message_id: idSchema,
    intent: decisionIntentSchema,
    decision: routingDecisionSchema,
    project_id: idSchema.nullable(),
    proposed_project_name: z.string().min(1).max(500).nullable(),
    team_choice: teamChoiceSchema,
    rationale: z.string().min(1).max(8000),
    evidence_refs: z.array(evidenceRefSchema).max(100),
    input_versions: inputVersionsSchema,
    confidence: z.number().min(0).max(1).nullable(),
    requires_user_confirm: z.boolean(),
    confirmation_reasons: z.array(z.string().min(1).max(300)).max(50),
    state: decisionStateSchema,
    supersedes: idSchema.nullable(),
    engine: z.enum(['rules', 'pi']),
    fallback_reason: z.string().min(1).max(2000).nullable(),
  })
  .strict();
export type DecisionView = z.infer<typeof decisionViewSchema>;

export const planKindSchema = z.enum(['execution', 'reclaim', 'recovery', 'scope_change']);
export type PlanKind = z.infer<typeof planKindSchema>;

/** 按适配器已注册 action 的 discriminated schema 解析；未知 action 拒绝。 */
export const actionArgumentsSchema = jsonObjectSchema;
export type ActionArguments = z.infer<typeof actionArgumentsSchema>;

export const actionSlotProposalSchema = z
  .object({
    step_id: idSchema,
    action_generation: revisionSchema,
    action: idSchema,
    target: z.string().min(1).max(1000),
    parameters_digest: digestSchema,
    arguments: actionArgumentsSchema,
    predecessor_effect_id: idSchema.nullable(),
  })
  .strict();
export type ActionSlotProposal = z.infer<typeof actionSlotProposalSchema>;

export const presentationStepSchema = z
  .object({
    step_id: idSchema,
    action: idSchema,
    target: z.string().min(1).max(1000),
    parameters_digest: digestSchema,
    reason: z.string().max(2000).nullable(),
  })
  .strict();

export const planPresentationSchema = z
  .object({
    presentation_id: idSchema,
    project_id: idSchema,
    plan_revision: revisionSchema,
    plan_digest: digestSchema,
    kind: planKindSchema,
    summary: z.string().min(1).max(8000),
    steps: z.array(presentationStepSchema).max(500),
    risks: z.array(z.string().min(1).max(2000)).max(100),
    expected_effects: z.array(z.string().min(1).max(2000)).max(100),
    required_assets: z.array(assetRefSchema).max(100),
    global_epoch: revisionSchema,
    project_epoch: revisionSchema,
    policy_version: revisionSchema,
    source_revision: revisionSchema,
    published_at: timestampSchema,
    expires_at: timestampSchema.nullable(),
    supersedes: idSchema.nullable(),
  })
  .strict();
export type PlanPresentation = z.infer<typeof planPresentationSchema>;

/** 覆盖写入：CAS 依据 expected_decision_revision。 */
export const decisionOverrideRequestSchema = z
  .object({
    expected_decision_revision: revisionSchema,
    choice: z.enum(['new_project', 'attach_to_existing', 'ask_user']),
    project_id: idSchema.nullable(),
    team_id: idSchema.nullable(),
    reason: z.string().min(1).max(4000),
  })
  .strict();
export type DecisionOverrideRequest = z.infer<typeof decisionOverrideRequestSchema>;

export const decisionOverrideResponseSchema = z
  .object({
    command_id: idSchema,
    status_url: z.string().min(1).max(2000),
    decision_id: idSchema,
    revision: revisionSchema,
    state: decisionStateSchema,
  })
  .strict();
export type DecisionOverrideResponse = z.infer<typeof decisionOverrideResponseSchema>;

export const decisionApplicationStepSchema = z.enum([
  'create_project',
  'attach_project',
  'create_team',
  'reuse_team',
  'create_leader',
  'overridden',
]);
export type DecisionApplicationStep = z.infer<typeof decisionApplicationStepSchema>;