import { z } from 'zod';
import { idSchema, revisionSchema, timestampSchema } from './common.js';

/**
 * C-PM · PM 来源映射契约（CONTRACTS.md §3.2、§7.3）。
 *
 * 项目行必须 plane_issue_id/workitem_id 为 null；issue 行必须二者非空且归属
 * 同一项目。不得"把 issue ID 当 workitem ID"。ACL 不通过统一 `{linked:false}`。
 */
export const sourceMappingStateSchema = z.enum(['active', 'invalidated', 'pending']);
export type SourceMappingState = z.infer<typeof sourceMappingStateSchema>;

export const projectSourceMappingSchema = z
  .object({
    kind: z.literal('project'),
    source: idSchema,
    workspace_id: idSchema,
    plane_project_id: idSchema,
    plane_issue_id: z.null(),
    project_id: idSchema,
    workitem_id: z.null(),
    work_revision: z.null(),
    source_revision: revisionSchema,
    mapping_revision: revisionSchema,
    state: sourceMappingStateSchema,
    observed_at: timestampSchema,
  })
  .strict();

export const issueSourceMappingSchema = z
  .object({
    kind: z.literal('issue'),
    source: idSchema,
    workspace_id: idSchema,
    plane_project_id: idSchema,
    plane_issue_id: idSchema,
    project_id: idSchema,
    workitem_id: idSchema,
    work_revision: revisionSchema,
    source_revision: revisionSchema,
    mapping_revision: revisionSchema,
    state: sourceMappingStateSchema,
    observed_at: timestampSchema,
  })
  .strict();

export const sourceMappingSchema = z.discriminatedUnion('kind', [projectSourceMappingSchema, issueSourceMappingSchema]);
export type SourceMapping = z.infer<typeof sourceMappingSchema>;

/** `GET /v1/pm/issue-links`：ACL 失败与不存在同为 linked:false。 */
export const issueLinkResponseSchema = z.union([
  z.object({ linked: z.literal(false) }).strict(),
  z
    .object({
      linked: z.literal(true),
      project_id: idSchema,
      workitem_id: idSchema,
      work_revision: revisionSchema,
      plane_project_id: idSchema,
      plane_issue_id: idSchema,
      mapping_revision: revisionSchema,
      run_url: z.string().min(1).max(2000),
    })
    .strict(),
]);
export type IssueLinkResponse = z.infer<typeof issueLinkResponseSchema>;

/** PM webhook inbox ACK：202 不表示业务已应用。 */
export const pmWebhookEnvelopeSchema = z
  .object({
    event_id: idSchema,
    project_id: idSchema,
    source_revision: revisionSchema.nullable(),
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();
export type PmWebhookEnvelope = z.infer<typeof pmWebhookEnvelopeSchema>;

/** 交叉项目移动：先失效旧映射再有显式新 revision。 */
export const sourceMappingMoveSchema = z
  .object({
    plane_project_id: idSchema,
    plane_issue_id: idSchema,
    from_project_id: idSchema,
    to_project_id: idSchema,
    invalidated_mapping_revision: revisionSchema,
    new_mapping_revision: revisionSchema,
  })
  .strict();