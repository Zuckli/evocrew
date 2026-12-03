import { z } from 'zod';
import { evidenceRefSchema, idSchema, revisionSchema, timestampSchema } from './common.js';

/**
 * C-UI · side-chat 契约（CONTRACTS.md §3.1、§3.2）。
 *
 * 只读查询：只能建 query/audit 记录，禁止 commands、mailbox、approval、Worker tool。
 * `client_question_id` 同键重送不重复模型费用。
 */
export const sideChatContextSchema = z
  .object({
    project_id: idSchema,
    workitem_id: idSchema.nullable(),
    attempt_id: idSchema.nullable(),
    source_revision: revisionSchema,
    snapshot_at: timestampSchema,
    source_observed_at: timestampSchema,
    stale_reason: z.string().min(1).max(2000).nullable(),
  })
  .strict();
export type SideChatContext = z.infer<typeof sideChatContextSchema>;

/** 旧同步模板 body（保留降级并明示时间）。 */
export const legacySideChatRequestSchema = z
  .object({ question: z.string().min(1).max(2000), workitem_id: idSchema.optional(), attempt_id: idSchema.optional() })
  .strict();

/** v2 幂等查询 body。 */
export const sideChatRequestSchema = z
  .object({
    client_question_id: idSchema,
    question: z.string().min(1).max(2000),
    context: z
      .object({ workitem_id: idSchema.nullable(), attempt_id: idSchema.nullable() })
      .strict(),
  })
  .strict();
export type SideChatRequest = z.infer<typeof sideChatRequestSchema>;

export const sideChatResponseSchema = z
  .object({
    read_only: z.literal(true),
    answer: z.string().max(20000),
    context: sideChatContextSchema,
    snapshot_at: timestampSchema,
    source_observed_at: timestampSchema,
    stale_reason: z.string().min(1).max(2000).nullable(),
    citations: z.array(evidenceRefSchema).max(100),
    leader_conversation_url: z.string().min(1).max(2000).nullable(),
  })
  .strict();
export type SideChatResponse = z.infer<typeof sideChatResponseSchema>;

/** "交给 Leader" 仅生成用户可编辑草稿；发送仍经 messages 入口。 */
export const sideChatDraftSchema = z
  .object({ draft_text: z.string().min(1).max(8000), editable: z.literal(true) })
  .strict();
export type SideChatDraft = z.infer<typeof sideChatDraftSchema>;