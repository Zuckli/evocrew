import { z } from 'zod';
import {
  allowedActionSchema,
  evidenceRefSchema,
  idSchema,
  revisionSchema,
  streamSeqSchema,
  timestampSchema,
} from './common.js';
import { attemptPhaseSchema } from './lifecycle.js';

/**
 * C-UI · 运行视图与投影契约（CONTRACTS.md §3.3、§5）。
 *
 * 计数来自 canonical records；全部 workitem done 仍可能资源未释放。
 * run-view / event_cursor / retention_floor 必须来自同一投影提交。
 */
export const runPhaseSchema = z.enum([
  'clarifying',
  'routing',
  'planning',
  'awaiting_approval',
  'executing',
  'leader_review',
  'awaiting_user_acceptance',
  'accepted',
  'rework',
  'cancelled',
]);
export type RunPhase = z.infer<typeof runPhaseSchema>;

export const runProgressV2Schema = z
  .object({
    accepted: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    percent: z.number().int().min(0).max(100).nullable(),
    plan_revision: revisionSchema,
  })
  .strict();

export const runSummaryV2Schema = z
  .object({
    project_id: idSchema,
    team_id: idSchema,
    phase: runPhaseSchema,
    active_workitems: z.number().int().nonnegative(),
    awaiting_approval: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative(),
    progress: runProgressV2Schema,
    acceptance: z.enum(['pending_user', 'accepted', 'rejected']),
    delivery_ready: z.boolean(),
    delivery_blockers: z.array(z.string().min(1).max(2000)).max(100),
    current_tool: z.object({ attempt_id: idSchema, name: idSchema }).strict().nullable(),
    source_revision: revisionSchema,
    projection_revision: revisionSchema,
    source_observed_at: timestampSchema,
    stale_reason: z.string().min(1).max(2000).nullable(),
    allowed_actions: z.array(allowedActionSchema).max(50),
  })
  .strict();
export type RunSummary = z.infer<typeof runSummaryV2Schema>;

export const attemptViewSchema = z
  .object({
    id: idSchema,
    predecessor: idSchema.nullable(),
    binding_id: idSchema,
    binding_generation: revisionSchema,
    workitem_id: idSchema,
    work_revision: revisionSchema,
    member_id: idSchema,
    role: z.enum(['leader', 'member']),
    epoch: revisionSchema,
    phase: attemptPhaseSchema,
    writable: z.boolean(),
    snapshot_generation: z.number().int().nonnegative(),
    started_at: timestampSchema.nullable(),
    settled_at: timestampSchema.nullable(),
    recovery_reason: z.string().min(1).max(2000).nullable(),
  })
  .strict();
export type AttemptView = z.infer<typeof attemptViewSchema>;

export const planeViewSchema = z
  .object({
    status: z.enum(['synced', 'pending', 'conflict', 'unavailable']),
    pending: z.boolean(),
    source_revision: revisionSchema.nullable(),
  })
  .strict();
export type PlaneView = z.infer<typeof planeViewSchema>;

export const runViewSchema = z
  .object({
    project_id: idSchema,
    plane_ref: z.object({ project_id: idSchema, project_url: z.string().min(1).max(2000) }).strict().nullable(),
    stream_id: idSchema,
    event_cursor: streamSeqSchema,
    retention_floor: streamSeqSchema,
    projection_revision: revisionSchema,
    source_revision: revisionSchema,
    snapshot_at: timestampSchema,
    source_observed_at: timestampSchema,
    stale_reason: z.string().min(1).max(2000).nullable(),
    summary: runSummaryV2Schema,
    active_attempts: z.array(attemptViewSchema).max(1000),
    plane_view: planeViewSchema,
    allowed_actions: z.array(allowedActionSchema).max(50),
  })
  .strict();
export type RunView = z.infer<typeof runViewSchema>;

/** 页内 stream_seq 升序；完整脱敏详情按 evidence ref 读取。 */
export const timelineEventSchema = z
  .object({
    stream_seq: streamSeqSchema,
    event_id: idSchema,
    kind: idSchema,
    occurred_at: timestampSchema,
    workitem_id: idSchema.nullable(),
    attempt_id: idSchema.nullable(),
    summary: z.string().min(1).max(2000),
    evidence_refs: z.array(evidenceRefSchema).max(100),
  })
  .strict();
export type TimelineEvent = z.infer<typeof timelineEventSchema>;

/** 旧 run-summary 字段名/类型保留（兼容映射输出，不原地换 v2 计数名）。 */
export const legacyRunSummarySchema = z
  .object({
    project_id: idSchema,
    lifecycle: z.string().min(1).max(100),
    phase: runPhaseSchema,
    progress: z
      .object({
        done: z.number().int().nonnegative(),
        accepted: z.number().int().nonnegative(),
        total: z.number().int().nonnegative(),
        percent: z.number().int().min(0).max(100).nullable(),
        plan_revision: revisionSchema,
      })
      .strict(),
    active_attempts: z.number().int().nonnegative(),
    pending_approvals: z.number().int().nonnegative(),
    blocked: z
      .array(z.object({ workitem_id: idSchema.nullable(), reason: z.string().min(1).max(2000), since: timestampSchema }).strict())
      .max(500),
    last_event_at: timestampSchema,
    recent_events: z
      .array(z.object({ type: idSchema, at: timestampSchema, summary: z.string().min(1).max(2000) }).strict())
      .max(100),
    leader: z.object({ member_id: idSchema.nullable(), state: z.enum(['active', 'idle', 'unknown']) }).strict(),
    stale: z.boolean(),
    delivery_ready: z.boolean(),
  })
  .strict();
export type LegacyRunSummary = z.infer<typeof legacyRunSummarySchema>;