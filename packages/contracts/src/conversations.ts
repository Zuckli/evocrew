import { z } from 'zod';
import {
  evidenceRefSchema,
  idSchema,
  revisionSchema,
  streamSeqSchema,
  timestampSchema,
} from './common.js';
import { decisionStateSchema } from './lifecycle.js';

/**
 * C-UI · 会话 wire 契约（CONTRACTS.md §3.1、§5.1）。
 *
 * 消息 seq 与事件 seq 独立；公开查询去除内部 client_message_id。
 * v1 扁平 wire 保持不变（`id:<seq>` / `event:<kind>` / `data:{...event,observed_at}`）。
 */
export const conversationRoleSchema = z.enum(['user', 'superagent', 'system']);
export type ConversationRole = z.infer<typeof conversationRoleSchema>;

export const conversationMessageStatusSchema = z.enum(['streaming', 'complete']);
export type ConversationMessageStatus = z.infer<typeof conversationMessageStatusSchema>;

/** v1 wire：seq 为安全范围内的 JSON number（消息游标，不作事件游标）。 */
export const conversationMessageWireSchema = z
  .object({
    id: idSchema,
    seq: z.number().int().nonnegative(),
    role: conversationRoleSchema,
    content: z.string().max(200000),
    status: conversationMessageStatusSchema,
    decision_id: idSchema.nullable(),
    project_ref: idSchema.nullable(),
    command_id: idSchema,
    created_at: timestampSchema,
  })
  .strict();
export type ConversationMessageWire = z.infer<typeof conversationMessageWireSchema>;

export const conversationSummarySchema = z
  .object({
    id: idSchema,
    title: z.string().max(500),
    created_at: timestampSchema,
    /** v2 新增；v1 客户端可忽略。 */
    workspace_slug: idSchema.nullable().optional(),
    revision: revisionSchema.optional(),
  })
  .strict();

export const conversationSnapshotSchemaV1 = z
  .object({
    conversation: conversationSummarySchema,
    messages: z
      .object({
        items: z.array(conversationMessageWireSchema).max(400),
        next_cursor: streamSeqSchema.nullable(),
        has_more: z.boolean(),
      })
      .strict(),
    /** v2 新增：独立事件游标与 conversation revision。 */
    event_cursor: streamSeqSchema.optional(),
    revision: revisionSchema.optional(),
  })
  .strict();

export const conversationMessagesPageSchemaV1 = z
  .object({
    items: z.array(conversationMessageWireSchema).max(400),
    next_cursor: streamSeqSchema.nullable(),
    has_more: z.boolean(),
    max_seq: z.number().int().nonnegative(),
  })
  .strict();

/** v1 body：`{client_message_id,text,project_ref?}`。 */
export const postConversationMessageSchemaV1 = z
  .object({
    client_message_id: idSchema,
    text: z.string().min(1).max(8000),
    project_ref: idSchema.optional(),
  })
  .strict();

/** v2 body：新增显式 context 与 CAS revision；重复客户端消息不重复调模型。 */
export const postConversationMessageSchemaV2 = z
  .object({
    client_message_id: idSchema,
    text: z.string().min(1).max(8000),
    project_ref: idSchema.optional(),
    context: z
      .object({
        workspace_slug: idSchema,
        project_id: idSchema.nullable(),
        workitem_id: idSchema.nullable(),
      })
      .strict(),
    expected_conversation_revision: revisionSchema,
  })
  .strict();
export type PostConversationMessage = z.infer<typeof postConversationMessageSchemaV2>;

export const postConversationMessageAcceptedSchema = z
  .object({
    command_id: idSchema,
    status_url: z.string().min(1).max(2000),
    message_id: idSchema,
    seq: z.number().int().nonnegative(),
    idempotent_replay: z.boolean().optional(),
  })
  .strict();

/** 5.1 会话事件（扁平 wire，不含 `{data:...}` 包裹）。 */
export const conversationEventDataSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('message.created'), message: conversationMessageWireSchema, backfilled: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal('message.delta'), message_id: idSchema, delta: z.string().max(20000) }).strict(),
  z
    .object({
      kind: z.literal('message.completed'),
      message: conversationMessageWireSchema,
      decision_id: idSchema.nullable(),
      fallback_reason: z.string().max(2000).nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('decision.recorded'),
      decision_id: idSchema,
      decision: z.enum(['new_project', 'attach_to_existing', 'ask_user']),
      intent: z.string().min(1).max(100),
      status: decisionStateSchema,
      project_id: idSchema.nullable(),
      team_id: idSchema.nullable(),
      rationale: z.string().max(8000),
      requires_user_confirm: z.boolean(),
      engine: z.enum(['rules', 'pi']),
      fallback_reason: z.string().max(2000).nullable(),
    })
    .strict(),
]);
export type ConversationEventData = z.infer<typeof conversationEventDataSchema>;

/** 线上 wire：`data:{...eventData, observed_at}`。 */
export const conversationSseWireEventSchema = z.discriminatedUnion('event', [
  z
    .object({ event: z.literal('message.created'), data: z.object({ message: conversationMessageWireSchema, backfilled: z.boolean().optional(), observed_at: timestampSchema }).strict() })
    .strict(),
  z
    .object({
      event: z.literal('message.delta'),
      data: z.object({ message_id: idSchema, delta: z.string(), observed_at: timestampSchema }).strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('message.completed'),
      data: z
        .object({
          message: conversationMessageWireSchema,
          decision_id: idSchema.nullable(),
          fallback_reason: z.string().nullable(),
          observed_at: timestampSchema,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      event: z.literal('decision.recorded'),
      data: z
        .object({
          decision_id: idSchema,
          decision: z.enum(['new_project', 'attach_to_existing', 'ask_user']),
          intent: z.string(),
          status: decisionStateSchema,
          project_id: idSchema.nullable(),
          team_id: idSchema.nullable(),
          rationale: z.string(),
          requires_user_confirm: z.boolean(),
          engine: z.enum(['rules', 'pi']),
          fallback_reason: z.string().nullable(),
          observed_at: timestampSchema,
        })
        .strict(),
    })
    .strict(),
]);
export type ConversationSseWireEvent = z.infer<typeof conversationSseWireEventSchema>;

/** 会话详情页只暴露受控证据引用。 */
export const conversationEvidenceSchema = z.array(evidenceRefSchema).max(100);