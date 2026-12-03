import { z } from 'zod';
import { allowedActionSchema, evidenceRefSchema, idSchema, revisionSchema, timestampSchema } from './common.js';
import { bindingStateSchema, memberLifecycleSchema } from './lifecycle.js';

/**
 * C-DATA · 成员与占用契约（CONTRACTS.md §3.2、§3.3、§4.2）。
 *
 * 成员可有多段历史、至多一个活跃 member binding；经验不继承授权。
 * 团队必有唯一固定 Leader，HireMember 不得再造 Leader。
 */
export const bindingViewSchema = z
  .object({
    id: idSchema,
    generation: revisionSchema,
    member_id: idSchema,
    project_id: idSchema,
    workitem_id: idSchema,
    work_revision: revisionSchema,
    role: z.enum(['leader', 'member']),
    state: bindingStateSchema,
    release_evidence: z.array(evidenceRefSchema).max(100),
  })
  .strict();
export type BindingView = z.infer<typeof bindingViewSchema>;

export const memberViewSchema = z
  .object({
    id: idSchema,
    team_id: idSchema,
    role: z.enum(['leader', 'member']),
    parent_member_id: idSchema.nullable(),
    fork_snapshot_id: idSchema.nullable(),
    memory_head: idSchema.nullable(),
    lifecycle: memberLifecycleSchema,
    revision: revisionSchema,
    occupancy: bindingViewSchema.nullable(),
    name: z.string().min(1).max(500).nullable(),
    capabilities: z.array(idSchema).max(100),
  })
  .strict();
export type MemberView = z.infer<typeof memberViewSchema>;

export const forkEdgeSchema = z
  .object({
    parent_member_id: idSchema,
    child_member_id: idSchema,
    snapshot_id: idSchema,
    created_at: timestampSchema,
  })
  .strict();
export type ForkEdge = z.infer<typeof forkEdgeSchema>;

export const teamSummarySchema = z
  .object({
    team_id: idSchema,
    name: z.string().min(1).max(500),
    leader_id: idSchema,
    lifecycle: z.enum(['active', 'archived']),
    revision: revisionSchema,
    available_members: z.number().int().nonnegative(),
    busy_members: z.number().int().nonnegative(),
  })
  .strict();
export type TeamSummary = z.infer<typeof teamSummarySchema>;

export const teamViewSchema = z
  .object({
    team: teamSummarySchema,
    members: z.array(memberViewSchema).max(1000),
    relations: z.array(forkEdgeSchema).max(1000),
    occupancies: z.array(bindingViewSchema).max(1000),
    revision: revisionSchema,
    source_observed_at: timestampSchema,
    allowed_actions: z.array(allowedActionSchema).max(50),
  })
  .strict();
export type TeamView = z.infer<typeof teamViewSchema>;

/** 归属候选：只含有权项目；match_evidence 说明匹配依据。 */
export const routingProjectSchema = z
  .object({
    project_id: idSchema,
    name: z.string().min(1).max(500),
    lifecycle: z.string().min(1).max(100),
    team_id: idSchema,
    source_revision: revisionSchema,
    match_evidence: z.array(evidenceRefSchema).max(100),
  })
  .strict();
export type RoutingProject = z.infer<typeof routingProjectSchema>;