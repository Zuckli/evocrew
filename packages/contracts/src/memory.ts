import { z } from 'zod';
import { digestSchema, evidenceRefSchema, idSchema, timestampSchema } from './common.js';
import { memoryValidationSchema } from './lifecycle.js';

/**
 * C-DATA · 经验契约（CONTRACTS.md §3.3、§4.2、§8）。
 *
 * validated 需验证证据；deprecated/retracted 为新版本，不改历史；fork 头独立。
 */
export const memoryVisibilitySchema = z.enum(['private', 'team', 'project']);
export type MemoryVisibility = z.infer<typeof memoryVisibilitySchema>;

export const memoryContentRefSchema = z
  .object({
    kind: z.literal('object'),
    object_key: idSchema,
    object_version: idSchema,
    digest: digestSchema,
  })
  .strict();
export type MemoryContentRef = z.infer<typeof memoryContentRefSchema>;

export const memoryApplicabilitySchema = z
  .object({
    tasks: z.array(idSchema).max(100),
    environments: z.array(idSchema).max(100),
    constraints: z.array(z.string().min(1).max(2000)).max(100),
  })
  .strict();
export type MemoryApplicability = z.infer<typeof memoryApplicabilitySchema>;

export const memoryVersionViewSchema = z
  .object({
    memory_id: idSchema,
    version: idSchema,
    member_id: idSchema,
    predecessor: idSchema.nullable(),
    validation: memoryValidationSchema,
    summary: z.string().min(1).max(8000),
    content_ref: memoryContentRefSchema,
    source_refs: z.array(evidenceRefSchema).max(100),
    applicability: memoryApplicabilitySchema,
    counterexamples: z.array(z.string().min(1).max(4000)).max(100),
    visibility: memoryVisibilitySchema,
    validator_id: idSchema.nullable(),
    created_at: timestampSchema,
  })
  .strict();
export type MemoryVersionView = z.infer<typeof memoryVersionViewSchema>;

export const memoryListQuerySchema = z
  .object({
    validation: memoryValidationSchema.optional(),
    cursor: idSchema.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export type MemoryListQuery = z.infer<typeof memoryListQuerySchema>;