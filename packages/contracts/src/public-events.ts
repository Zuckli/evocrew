import { z } from 'zod';
import {
  digestSchema,
  epochMillisSchema,
  evidenceRefSchema,
  idSchema,
  jsonObjectSchema,
  revisionSchema,
  streamSeqSchema,
  timestampSchema,
} from './common.js';
import { assetAvailabilitySchema, validationLevelSchema } from './assets.js';
import { attemptPhaseSchema, bindingStateSchema, decisionStateSchema, operationStateSchema } from './lifecycle.js';
import { runPhaseSchema, runSummaryV2Schema } from './run-view.js';

/**
 * C-UI · 公共事件投影白名单与 SSE envelope（CONTRACTS.md §5.2、§5.3）。
 *
 * v1 project SSE 保留 `{data:<publicEventData>,observed_at}`；新 run-events 为
 * 独立 schema_version 2。白盒只公开动作摘要、证据与状态——thinking/reasoning、
 * system prompt、完整 manifest、私有经验、token、原始 session 树不得进入公共流。
 */
export const streamIdSchema = z
  .string()
  .regex(/^(?:project|workspace|conversation):[A-Za-z0-9_-]+:(?:run|summary|conversation):v[0-9]+$/, 'stream_id_invalid');
export type StreamId = z.infer<typeof streamIdSchema>;

/** 不得进入公共流的字段名（脱敏后仍出现即视为契约违规）。 */
export const FORBIDDEN_PUBLIC_KEYS = [
  'thinking',
  'reasoning',
  'chain_of_thought',
  'system_prompt',
  'prompt',
  'manifest',
  'token',
  'access_token',
  'refresh_token',
  'secret',
  'password',
  'connection_string',
  'signed_url',
  'session_tree',
  'raw_arguments',
] as const;

function findForbiddenKey(value: unknown, trail: readonly string[] = []): string | null {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findForbiddenKey(item, [...trail, String(index)]);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if ((FORBIDDEN_PUBLIC_KEYS as readonly string[]).includes(key.toLowerCase())) return [...trail, key].join('.');
      const found = findForbiddenKey(item, [...trail, key]);
      if (found) return found;
    }
  }
  return null;
}

/** 公共 payload 的脱敏断言：由 WF6 投影器调用，fixtures 用负例验证。 */
export function hasForbiddenPublicKey(value: unknown): string | null {
  return findForbiddenKey(value);
}

export const publicToolSummarySchema = z.string().min(1).max(2000);

/** §5.3 事件目录 payload（全部 strict）。 */
export const publicRunEventPayloadSchemas = {
  'message.accepted': z
    .object({ message_id: idSchema, command_id: idSchema, conversation_revision: revisionSchema })
    .strict(),
  'message.delta': z.object({ message_id: idSchema, delta: z.string().max(20000) }).strict(),
  'message.completed': z
    .object({
      message_id: idSchema,
      text: z.string().max(200000),
      decision_id: idSchema.nullable(),
      fallback_reason: z.string().max(2000).nullable(),
    })
    .strict(),
  'message.interrupted': z
    .object({
      message_id: idSchema,
      reason: z.enum(['worker_lost', 'model_failed', 'cancelled', 'server_restart']),
      retryable: z.boolean(),
      status_url: z.string().min(1).max(2000),
    })
    .strict(),
  'decision.proposed': z
    .object({
      decision_id: idSchema,
      decision_revision: revisionSchema,
      decision: z.enum(['new_project', 'attach_to_existing', 'ask_user']),
      requires_user_confirm: z.boolean(),
      confirmation_reasons: z.array(z.string().min(1).max(300)).max(50),
      rationale: z.string().max(8000),
      evidence_refs: z.array(evidenceRefSchema).max(100),
    })
    .strict(),
  'decision.applied': z
    .object({
      decision_id: idSchema,
      decision_revision: revisionSchema,
      application_step: idSchema,
      status: decisionStateSchema,
      project_id: idSchema.nullable(),
      team_id: idSchema.nullable(),
      supersedes: idSchema.nullable(),
    })
    .strict(),
  'decision.overridden': z
    .object({
      decision_id: idSchema,
      decision_revision: revisionSchema,
      application_step: idSchema,
      status: decisionStateSchema,
      project_id: idSchema.nullable(),
      team_id: idSchema.nullable(),
      supersedes: idSchema.nullable(),
    })
    .strict(),
  'plan.published': z
    .object({
      presentation_id: idSchema,
      plan_revision: revisionSchema,
      plan_digest: digestSchema,
      summary: z.string().min(1).max(8000),
      step_count: z.number().int().nonnegative(),
      source_revision: revisionSchema,
    })
    .strict(),
  'run.phase_changed': z
    .object({
      previous_phase: runPhaseSchema.nullable(),
      phase: runPhaseSchema,
      reason: z.string().min(1).max(2000),
      delivery_ready: z.boolean(),
      delivery_blockers: z.array(z.string().min(1).max(2000)).max(100),
    })
    .strict(),
  'attempt.started': z
    .object({
      attempt_epoch: revisionSchema,
      binding_generation: revisionSchema,
      predecessor: idSchema.nullable(),
      recovery_mode: z.enum(['reattach', 'finalize', 'restart', 'quarantine']).nullable(),
    })
    .strict(),
  'attempt.recovering': z
    .object({
      attempt_epoch: revisionSchema,
      binding_generation: revisionSchema,
      predecessor: idSchema.nullable(),
      recovery_mode: z.enum(['reattach', 'finalize', 'restart', 'quarantine']).nullable(),
    })
    .strict(),
  'attempt.settled': z
    .object({
      phase: attemptPhaseSchema,
      evidence_refs: z.array(evidenceRefSchema).max(100),
      snapshot_generation: z.number().int().nonnegative(),
      leader_review_pending: z.boolean(),
    })
    .strict(),
  'tool.started': z
    .object({
      tool_call_id: idSchema,
      effect_id: idSchema.nullable(),
      name: idSchema,
      display_name: z.string().min(1).max(300),
      arguments_summary: publicToolSummarySchema,
      truncated: z.boolean(),
    })
    .strict(),
  'tool.finished': z
    .object({
      tool_call_id: idSchema,
      effect_id: idSchema.nullable(),
      outcome: z.enum(['succeeded', 'failed', 'unknown']),
      summary: publicToolSummarySchema,
      error_code: idSchema.nullable(),
      evidence_refs: z.array(evidenceRefSchema).max(100),
      truncated: z.boolean(),
    })
    .strict(),
  'operation.observed': z
    .object({
      operation_id: idSchema,
      effect_id: idSchema,
      state: operationStateSchema,
      external_observed_at: timestampSchema.nullable(),
      evidence_refs: z.array(evidenceRefSchema).max(100),
      unknown_reason: z.string().min(1).max(2000).nullable(),
    })
    .strict(),
  'snapshot.published': z
    .object({
      activation_id: idSchema,
      snapshot_generation: revisionSchema,
      manifest_digest: digestSchema,
      entry_count: z.number().int().nonnegative(),
      active_leaf_id: idSchema.nullable(),
      mailbox_highwater: streamSeqSchema,
    })
    .strict(),
  'artifact.candidate': z
    .object({
      asset_id: idSchema,
      version: idSchema,
      transfer_id: idSchema,
      validation: validationLevelSchema,
      availability: assetAvailabilitySchema,
      pm_receipt_id: idSchema.nullable(),
    })
    .strict(),
  'artifact.registered': z
    .object({
      asset_id: idSchema,
      version: idSchema,
      transfer_id: idSchema,
      validation: validationLevelSchema,
      availability: assetAvailabilitySchema,
      pm_receipt_id: idSchema.nullable(),
    })
    .strict(),
  'approval.requested': z
    .object({
      request_id: idSchema,
      request_revision: revisionSchema,
      presentation_id: idSchema,
      summary: z.string().min(1).max(8000),
      requested_actions: z.array(idSchema).max(200),
      requested_targets: z.array(idSchema).max(200),
      max_expires_at: epochMillisSchema,
    })
    .strict(),
  'approval.resolved': z
    .object({
      request_id: idSchema,
      request_revision: revisionSchema,
      approval_id: idSchema.nullable(),
      state: z.enum(['approved', 'rejected', 'expired', 'superseded', 'revoked']),
      reason: z.string().min(1).max(4000).nullable(),
    })
    .strict(),
  'policy.changed': z
    .object({
      scope: idSchema,
      policy_version: revisionSchema,
      global_epoch: revisionSchema,
      project_epoch: revisionSchema,
      mode: z.enum(['request_approval', 'full_access']).nullable(),
      barrier: z.boolean(),
      confirmed: z.boolean(),
    })
    .strict(),
  'run.blocked': z
    .object({
      blocker_id: idSchema,
      reason_code: idSchema,
      request_id: idSchema.nullable(),
      summary: z.string().min(1).max(2000),
    })
    .strict(),
  'run.unblocked': z
    .object({
      blocker_id: idSchema,
      reason_code: idSchema,
      request_id: idSchema.nullable(),
      summary: z.string().min(1).max(2000),
    })
    .strict(),
  'member.forked': z
    .object({
      source_member_id: idSchema,
      child_member_id: idSchema,
      source_team_id: idSchema,
      target_team_id: idSchema,
      branch_snapshot_id: idSchema,
      memory_version: idSchema.nullable(),
    })
    .strict(),
  'binding.changed': z
    .object({
      binding_id: idSchema,
      generation: revisionSchema,
      member_id: idSchema,
      previous_state: bindingStateSchema,
      state: bindingStateSchema,
      release_evidence: z.array(evidenceRefSchema).max(100),
    })
    .strict(),
  'run.summary_updated': z.object({ summary: runSummaryV2Schema }).strict(),
  'plane.sync_changed': z
    .object({
      status: z.enum(['synced', 'pending', 'conflict', 'unavailable']),
      pending: z.boolean(),
      source_revision: revisionSchema.nullable(),
      last_error_code: idSchema.nullable(),
    })
    .strict(),
  'acceptance.changed': z
    .object({
      decision: z.enum(['pending_user', 'accepted', 'rejected']),
      source_revision: revisionSchema,
      evidence_refs: z.array(evidenceRefSchema).max(100),
      actor_display: z.string().min(1).max(300),
    })
    .strict(),
} satisfies Record<string, z.ZodType>;

export const publicRunEventKindSchema = z.enum(
  Object.keys(publicRunEventPayloadSchemas) as [keyof typeof publicRunEventPayloadSchemas, ...(keyof typeof publicRunEventPayloadSchemas)[]],
);
export type PublicRunEventKind = keyof typeof publicRunEventPayloadSchemas;

/** 公共 header 必填；不适用的 workitem/attempt/member 为 null。 */
export const runEventHeaderSchema = z
  .object({
    schema_version: z.literal(2),
    stream_id: streamIdSchema,
    event_id: idSchema,
    source_key: idSchema,
    project_id: idSchema,
    workitem_id: idSchema.nullable(),
    attempt_id: idSchema.nullable(),
    member_id: idSchema.nullable(),
    occurred_at: timestampSchema,
    projection_revision: revisionSchema,
  })
  .strict();
export type RunEventHeader = z.infer<typeof runEventHeaderSchema>;

export const runEventV2Schema = z
  .object({
    schema_version: z.literal(2),
    stream_id: streamIdSchema,
    event_id: idSchema,
    source_key: idSchema,
    project_id: idSchema,
    workitem_id: idSchema.nullable(),
    attempt_id: idSchema.nullable(),
    member_id: idSchema.nullable(),
    occurred_at: timestampSchema,
    projection_revision: revisionSchema,
    kind: publicRunEventKindSchema,
    payload: z.unknown(),
  })
  .strict()
  .superRefine((event, ctx) => {
    const payloadSchema = publicRunEventPayloadSchemas[event.kind];
    const result = payloadSchema.safeParse(event.payload);
    if (!result.success) {
      for (const issue of result.error.issues) {
        ctx.addIssue({ code: 'custom', message: issue.message, path: ['payload', ...issue.path] });
      }
    }
    const forbidden = hasForbiddenPublicKey(event.payload);
    if (forbidden) {
      ctx.addIssue({ code: 'custom', message: `forbidden_public_key:${forbidden}`, path: ['payload'] });
    }
  });
export type RunEventV2 = z.infer<typeof runEventV2Schema>;

/** 新 SSE wire：`data: {"data":<runEventV2>,"observed_at":...}`。 */
export const runEventSseWireSchema = z
  .object({ data: runEventV2Schema, observed_at: timestampSchema })
  .strict();
export type RunEventSseWire = z.infer<typeof runEventSseWireSchema>;

/** legacy project SSE wire：事件名保留，`{data,observed_at}` 包裹，不作 commit 水位。 */
export const legacyProjectSseWireSchema = z
  .object({ data: jsonObjectSchema, observed_at: timestampSchema })
  .strict();
export type LegacyProjectSseWire = z.infer<typeof legacyProjectSseWireSchema>;

/** 游标错误与快照重载的共享形状（§5.2 第 5 条）。 */
export const cursorReloadHintSchema = z
  .object({
    stream_id: idSchema,
    retention_floor: streamSeqSchema,
    event_cursor: streamSeqSchema,
    reload_snapshot: z.literal(true),
    snapshot_url: z.string().min(1).max(2000),
  })
  .strict();
export type CursorReloadHint = z.infer<typeof cursorReloadHintSchema>;

/** workspace 摘要流：stream_id 属于 workspace，payload 内保留 project_id。 */
export const workspaceRunSummaryListSchema = z
  .object({
    items: z.array(runSummaryV2Schema).max(50),
    next_cursor: z.string().min(1).max(2000).nullable(),
    has_more: z.boolean(),
    snapshot_at: timestampSchema,
    source_observed_at: timestampSchema,
    projection_revision: revisionSchema,
    stream_id: streamIdSchema,
    event_cursor: streamSeqSchema,
    retention_floor: streamSeqSchema,
  })
  .strict();
export type WorkspaceRunSummaryList = z.infer<typeof workspaceRunSummaryListSchema>;

/** 诊断：`resource_lease_unproven` 类事件不公开未证实 state 的自由文本。 */
export const runBlockedReasonCodeSchema = z.enum([
  'resource_lease_unproven',
  'job_observation_unknown',
  'checkpoint_incompatible',
  'approval_required',
  'dependency_not_ready',
  'asset_verification_required',
  'outcome_unknown',
  'member_busy',
  'permission_unconfigured',
]);
export type RunBlockedReasonCode = z.infer<typeof runBlockedReasonCodeSchema>;
