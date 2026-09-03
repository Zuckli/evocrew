import { z } from 'zod';
import { idSchema, revisionSchema, streamSeqSchema } from './common.js';

/**
 * C-BASE · 错误码与客户端恢复契约（CONTRACTS.md §9）。
 *
 * 这是**新增 v2/BFF 显式归一化契约**：v1 保持旧 status 并保留 source_error。
 * 客户端不得按中文文案判断错误。
 */
export const errorCodeSchema = z.enum([
  // 400
  'invalid_request',
  'invalid_json',
  // 401
  'auth_required',
  'service_auth_required',
  // 403
  'tenant_forbidden',
  'project_forbidden',
  'workspace_forbidden',
  'service_role_forbidden',
  'approver_forbidden',
  'self_approval_forbidden',
  'permission_unconfigured',
  'approval_required',
  'approval_scope_mismatch',
  'revocation_barrier',
  'policy_unproven',
  // 409
  'capability_unavailable',
  'idempotency_payload_conflict',
  'revision_conflict',
  'work_revision_conflict',
  'decision_revision_conflict',
  'approval_request_revision_conflict',
  'cursor_expired',
  'invalid_cursor',
  'approval_plan_stale',
  'policy_epoch_stale',
  'presentation_stale',
  'authority_fenced',
  'leader_fenced',
  'attempt_fenced',
  'execution_lease_fenced',
  'binding_fenced',
  'event_sequence_gap',
  'event_sequence_conflict',
  'snapshot_revision_conflict',
  'settle_replay_conflict',
  'member_busy',
  'leader_fork_forbidden',
  'dependency_cycle',
  'dependency_not_ready',
  'conflicting_target_unknown',
  'outcome_unknown',
  'resource_lease_unproven',
  'job_observation_unknown',
  'checkpoint_incompatible',
  'asset_verification_required',
  'asset_version_unavailable',
  'asset_registration_pending',
  'acceptance_active_or_unknown_resources',
  // 429
  'capacity_exhausted',
  // 503
  'harness_unavailable',
  'pm_unavailable',
  'server_draining',
]);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

const STATUS_BY_CODE: Readonly<Record<ErrorCode, number>> = {
  invalid_request: 400,
  invalid_json: 400,
  auth_required: 401,
  service_auth_required: 401,
  tenant_forbidden: 403,
  project_forbidden: 403,
  workspace_forbidden: 403,
  service_role_forbidden: 403,
  approver_forbidden: 403,
  self_approval_forbidden: 403,
  permission_unconfigured: 403,
  approval_required: 403,
  approval_scope_mismatch: 403,
  revocation_barrier: 403,
  policy_unproven: 403,
  capability_unavailable: 409,
  idempotency_payload_conflict: 409,
  revision_conflict: 409,
  work_revision_conflict: 409,
  decision_revision_conflict: 409,
  approval_request_revision_conflict: 409,
  cursor_expired: 409,
  invalid_cursor: 409,
  approval_plan_stale: 409,
  policy_epoch_stale: 409,
  presentation_stale: 409,
  authority_fenced: 409,
  leader_fenced: 409,
  attempt_fenced: 409,
  execution_lease_fenced: 409,
  binding_fenced: 409,
  event_sequence_gap: 409,
  event_sequence_conflict: 409,
  snapshot_revision_conflict: 409,
  settle_replay_conflict: 409,
  member_busy: 409,
  leader_fork_forbidden: 409,
  dependency_cycle: 409,
  dependency_not_ready: 409,
  conflicting_target_unknown: 409,
  outcome_unknown: 409,
  resource_lease_unproven: 409,
  job_observation_unknown: 409,
  checkpoint_incompatible: 409,
  asset_verification_required: 409,
  asset_version_unavailable: 409,
  asset_registration_pending: 409,
  acceptance_active_or_unknown_resources: 409,
  capacity_exhausted: 429,
  harness_unavailable: 503,
  pm_unavailable: 503,
  server_draining: 503,
};

/** v2 归一化 HTTP status；`*_not_found` 统一 404（对象 owner 抛出）。 */
export function httpStatusForErrorCode(code: ErrorCode | `${string}_not_found`): number {
  if (code.endsWith('_not_found')) return 404;
  return STATUS_BY_CODE[code as ErrorCode];
}

export const inputIssueSchema = z.object({ path: z.string().max(1000), message: z.string().max(2000) }).strict();

export const errorDetailsSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('input_issues'), input_issues: z.array(inputIssueSchema).max(100) }).strict(),
  z
    .object({
      kind: z.literal('conflict'),
      conflict: z
        .object({ entity_id: idSchema, expected_revision: revisionSchema, actual_revision: revisionSchema })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('cursor'),
      cursor: z
        .object({
          stream_id: idSchema,
          retention_floor: streamSeqSchema,
          snapshot_url: z.string().min(1).max(2000),
          reload_snapshot: z.literal(true),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('authorization'),
      authorization: z.object({ scope: idSchema, request_id: idSchema.nullable() }).strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('reconciliation'),
      reconciliation: z
        .object({ operation_id: idSchema, request_key: idSchema, observed_state: z.string().min(1).max(300) })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('capability'),
      capability: z
        .object({ name: idSchema, status: z.enum(['verified', 'unverified', 'unavailable']), evidence_ref: idSchema.nullable() })
        .strict(),
    })
    .strict(),
  z.object({ kind: z.literal('none') }).strict(),
]);
export type ErrorDetails = z.infer<typeof errorDetailsSchema>;

/** 统一 v2 形状；不得返回 token、SQL、原 prompt。 */
export const errorEnvelopeSchema = z
  .object({
    error: z
      .object({
        code: errorCodeSchema.or(z.string().regex(/^[a-z0-9_]+_not_found$/)),
        message: z.string().min(1).max(2000),
        retryable: z.boolean(),
        request_id: idSchema,
        source_error: z
          .object({ service: z.string().min(1).max(100), code: z.string().min(1).max(300), status: z.number().int().min(100).max(599) })
          .strict()
          .nullable(),
        details: errorDetailsSchema,
      })
      .strict(),
    status_url: z.string().min(1).max(2000).nullable(),
  })
  .strict();
export type ErrorEnvelope = z.infer<typeof errorEnvelopeSchema>;