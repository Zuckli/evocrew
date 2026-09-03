import { z } from 'zod';
import { digestSchema, evidenceRefSchema, idSchema, jsonObjectSchema, revisionSchema, streamSeqSchema } from './common.js';

/**
 * C-PORTS · Worker 事件严格联合（CONTRACTS.md §6.5）。
 *
 * envelope 为 `{local_seq,kind,payload}`；还须附带 §6.3 ownership 与 batch_id。
 * 原始 Pi usage/thinking 等事件经角色宿主转换，不直接透传原对象。
 */
export const workerEventKindSchema = z.enum([
  'assistant.output_delta',
  'assistant.output_completed',
  'tool.started',
  'tool.finished',
  'runtime.phase',
  'runtime.error',
  'checkpoint.ready',
  'input.consumed',
]);
export type WorkerEventKind = z.infer<typeof workerEventKindSchema>;

export const workerEventPayloadSchemas = {
  /** 只来自可公开 assistant 文本通道；不得包含 thinking/reasoning。 */
  'assistant.output_delta': z.object({ message_id: idSchema, delta: z.string().max(20000) }).strict(),
  'assistant.output_completed': z
    .object({
      message_id: idSchema,
      text: z.string().max(200000),
      usage: z
        .object({
          input_tokens: z.number().int().nonnegative(),
          output_tokens: z.number().int().nonnegative(),
          cached_input_tokens: z.number().int().nonnegative(),
          total_tokens: z.number().int().nonnegative(),
        })
        .strict(),
      finish_reason: z.enum(['stop', 'length', 'tool_use', 'cancelled', 'error']),
    })
    .strict(),
  'tool.started': z
    .object({
      tool_call_id: idSchema,
      effect_id: idSchema.nullable(),
      name: idSchema,
      arguments_digest: digestSchema,
      arguments_summary: z.string().min(1).max(2000),
    })
    .strict(),
  'tool.finished': z
    .object({
      tool_call_id: idSchema,
      effect_id: idSchema.nullable(),
      outcome: z.enum(['succeeded', 'failed', 'unknown']),
      result_digest: digestSchema,
      summary: z.string().min(1).max(2000),
      error_code: idSchema.nullable(),
      evidence_refs: z.array(evidenceRefSchema).max(100),
    })
    .strict(),
  /** 不能仅凭事件把 attempt 标 succeeded/done。 */
  'runtime.phase': z
    .object({
      phase: z.enum(['running', 'waiting_external', 'recovering', 'idle']),
      reason_code: idSchema.nullable(),
    })
    .strict(),
  'runtime.error': z
    .object({
      code: idSchema,
      summary: z.string().min(1).max(2000),
      retryable: z.boolean(),
    })
    .strict(),
  /** 未发布的 checkpoint.ready 不算可恢复点。 */
  'checkpoint.ready': z
    .object({
      generation: revisionSchema,
      entry_count: z.number().int().nonnegative(),
      active_leaf_id: idSchema.nullable(),
      last_appended_entry_id: idSchema.nullable(),
      manifest_digest: digestSchema,
    })
    .strict(),
  'input.consumed': z
    .object({ mailbox_id: idSchema, mailbox_seq: streamSeqSchema, entry_id: idSchema })
    .strict(),
} satisfies Record<WorkerEventKind, z.ZodType>;

export const workerEventSchema = z
  .object({
    local_seq: z.number().int().positive(),
    kind: workerEventKindSchema,
    payload: z.unknown(),
  })
  .strict()
  .superRefine((event, ctx) => {
    const result = workerEventPayloadSchemas[event.kind].safeParse(event.payload);
    if (!result.success) {
      for (const issue of result.error.issues) {
        ctx.addIssue({ code: 'custom', message: issue.message, path: ['payload', ...issue.path] });
      }
    }
  });
export type WorkerEventV2 = z.infer<typeof workerEventSchema>;

/** §6.3 ownership：path activation_id 与 body 必须相符。 */
export const workerEventOwnershipSchema = z
  .object({
    activation_id: idSchema,
    lease_id: idSchema,
    lease_generation: revisionSchema,
    worker_incarnation_id: idSchema,
  })
  .strict();
export type WorkerEventOwnership = z.infer<typeof workerEventOwnershipSchema>;

/** 每批 ≤100，连续序号；同序不同摘要 409（由宿主校验摘要）。 */
export const workerEventBatchSchema = z
  .object({
    batch_id: idSchema,
    events: z.array(workerEventSchema).min(1).max(100),
  })
  .strict()
  .superRefine((batch, ctx) => {
    batch.events.forEach((event, index) => {
      if (index > 0 && event.local_seq !== (batch.events[index - 1]?.local_seq ?? 0) + 1) {
        ctx.addIssue({ code: 'custom', message: 'local_seq_must_be_contiguous', path: ['events', index, 'local_seq'] });
      }
    });
  });
export type WorkerEventBatch = z.infer<typeof workerEventBatchSchema>;

export const workerEventAckSchema = z
  .object({ highwater: z.number().int().nonnegative(), duplicate: z.boolean() })
  .strict();

/** v1 兼容解码：自由 kind/payload 不能绕过新能力入口。 */
export const legacyWorkerEventSchema = z
  .object({
    local_seq: z.number().int().positive(),
    kind: z.string().min(1).max(100),
    payload: jsonObjectSchema,
  })
  .strict();
export type LegacyWorkerEvent = z.infer<typeof legacyWorkerEventSchema>;