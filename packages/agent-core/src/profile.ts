import { z } from 'zod';
import { digestOf } from './hash.js';
import { AgentCoreError } from './errors.js';

/**
 * AgentProfile: the only thing that distinguishes one layer from another at
 * this level. It is data — never a branch in core code.
 */

export const sectionSpecSchema = z
  .object({
    key: z.string().min(1).max(64),
    title: z.string().min(1).max(200),
    /** Where the items come from. `external` items are untrusted by construction. */
    source: z.enum(['input', 'restore', 'external']),
    trust: z.enum(['trusted', 'untrusted']),
    /** Higher survives trimming longer. 0 = first to go. */
    priority: z.number().int().min(0).max(100),
    /** Per-section ceiling; null = no independent ceiling. */
    budget_tokens: z.number().int().positive().nullable(),
    /** true = missing items reject the run instead of shrinking the section. */
    required: z.boolean(),
  })
  .strict();
export type SectionSpec = z.infer<typeof sectionSpecSchema>;

export const profileToolSchema = z
  .object({
    name: z.string().min(1).max(80),
    version: z.number().int().positive(),
    required: z.boolean(),
    kind: z.enum(['read', 'write', 'external']),
  })
  .strict();
export type ProfileTool = z.infer<typeof profileToolSchema>;

export const budgetSchema = z
  .object({
    /** 0 = 不限制（Pi 默认：由模型自己结束）。 */
    max_turns: z.number().int().min(0).max(1000000),
    /** 0 = 不限制。 */
    max_tool_calls: z.number().int().min(0).max(1000000),
    /** 静默窗口（毫秒），不是墙钟预算；0 = 关闭判据。 */
    timeout_ms: z.number().int().min(0).max(3600000),
    token_budget: z.number().int().min(200).max(1000000),
  })
  .strict();
export type Budget = z.infer<typeof budgetSchema>;

export const capabilitiesSchema = z
  .object({
    planning: z.boolean(),
    /** Experience write-back is opened per layer; only workers enable it today. */
    experience: z
      .object({
        enabled: z.boolean(),
        write_back: z.enum(['none', 'candidate']),
      })
      .strict(),
    checkpoint: z.enum(['settle', 'idle']),
    steering: z.boolean(),
  })
  .strict();
export type Capabilities = z.infer<typeof capabilitiesSchema>;

export const agentProfileSchema = z
  .object({
    id: z.string().min(1).max(80),
    version: z.number().int().positive(),
    model: z
      .object({
        provider: z.string().min(1).max(80),
        id: z.string().min(1).max(120),
        thinking: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
      })
      .strict(),
    prompt: z
      .object({
        identity: z.array(z.string().min(1).max(2000)).max(20),
        rules: z.array(z.string().min(1).max(2000)).max(40),
        sections: z.array(sectionSpecSchema).max(30),
      })
      .strict(),
    tools: z.array(profileToolSchema).max(200),
    budget: budgetSchema,
    capabilities: capabilitiesSchema,
    limits: z
      .object({
        workspace: z.enum(['ephemeral', 'persistent']),
        network: z.enum(['deny', 'allowlist']),
      })
      .strict(),
  })
  .strict();

export type AgentProfileInput = z.infer<typeof agentProfileSchema>;
export type AgentProfile = AgentProfileInput & { digest: string };

/** Validate a profile and stamp its digest. Throws `profile_invalid`. */
export function defineProfile(input: unknown): AgentProfile {
  const parsed = agentProfileSchema.safeParse(input);
  if (!parsed.success) {
    throw new AgentCoreError('profile_invalid', {
      issues: parsed.error.issues.slice(0, 20).map(i => `${i.path.join('.')}: ${i.message}`),
    });
  }
  const profile = parsed.data;
  const duplicateSections = findDuplicates(profile.prompt.sections.map(s => s.key));
  if (duplicateSections.length) {
    throw new AgentCoreError('profile_invalid', { duplicate_sections: duplicateSections });
  }
  const duplicateTools = findDuplicates(profile.tools.map(t => t.name));
  if (duplicateTools.length) {
    throw new AgentCoreError('profile_invalid', { duplicate_tools: duplicateTools });
  }
  if (profile.capabilities.experience.write_back === 'candidate' && !profile.capabilities.experience.enabled) {
    throw new AgentCoreError('profile_invalid', { reason: 'experience_write_back_requires_enabled' });
  }
  return { ...profile, digest: `sha256:${digestOf(profile)}` };
}

function findDuplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicated.add(value);
    seen.add(value);
  }
  return [...duplicated];
}

/**
 * Host-supplied tightening. A run may lower a budget; it can never raise it.
 * Returns a new object so the profile itself stays immutable.
 */
export function effectiveBudget(profile: AgentProfile, override: Partial<Budget> | null): Budget {
  const base = profile.budget;
  if (!override) return { ...base };
  const take = (key: keyof Budget): number => {
    const proposed = override[key];
    if (typeof proposed !== 'number' || !Number.isSafeInteger(proposed) || proposed <= 0) return base[key];
    return Math.min(proposed, base[key]);
  };
  return {
    max_turns: take('max_turns'),
    max_tool_calls: take('max_tool_calls'),
    timeout_ms: take('timeout_ms'),
    token_budget: take('token_budget'),
  };
}

/** The declared tool surface. Nothing outside this list is reachable. */
export function declaredTools(profile: AgentProfile): string[] {
  return profile.tools.map(tool => tool.name);
}