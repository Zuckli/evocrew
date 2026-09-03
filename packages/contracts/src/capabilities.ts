import { z } from 'zod';
import { idSchema, timestampSchema } from './common.js';

/**
 * C-PM · 能力探测契约（CONTRACTS.md §3.1、§6.1）。
 *
 * 每能力返回 verified/unverified/unavailable + evidence_at；
 * inference 独立报告 engine 与 model，不假装已就绪。
 */
export const capabilityEntrySchema = z
  .object({
    name: idSchema,
    status: z.enum(['verified', 'unverified', 'unavailable']),
    evidence_at: timestampSchema,
    evidence_ref: idSchema.nullable(),
  })
  .strict();
export type CapabilityEntry = z.infer<typeof capabilityEntrySchema>;

export const inferenceCapabilitySchema = z
  .object({
    engine: z.enum(['fixture', 'pi', 'unknown']),
    model: z.object({ provider: idSchema, id: idSchema }).strict().nullable(),
  })
  .strict();
export type InferenceCapability = z.infer<typeof inferenceCapabilitySchema>;

export const jobCapabilitySchema = z
  .object({
    platform: idSchema,
    configured: z.boolean(),
    capabilities: z.array(capabilityEntrySchema).max(200),
  })
  .strict();
export type JobCapability = z.infer<typeof jobCapabilitySchema>;

export const pmCapabilitySchema = z
  .object({
    backend: idSchema,
    version: z.string().min(1).max(100),
    fixture: z.boolean(),
    capabilities: z.array(capabilityEntrySchema).max(200),
  })
  .strict();

export const capabilitiesResponseSchema = z
  .object({
    pm: pmCapabilitySchema,
    jobs: jobCapabilitySchema,
    inference: inferenceCapabilitySchema,
    observed_at: timestampSchema,
  })
  .strict();
export type CapabilitiesResponse = z.infer<typeof capabilitiesResponseSchema>;

/** 未验证的真实 provider 必须在能力探测/真实 smoke 后才升级为 verified。 */
export const capabilityUpgradeRuleSchema = z
  .object({
    name: idSchema,
    from: z.enum(['unverified', 'unavailable']),
    to: z.literal('verified'),
    required_evidence: z.array(z.enum(['probe_run', 'real_smoke', 'provider_receipt'])).min(1),
  })
  .strict();