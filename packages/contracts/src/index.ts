import { z } from 'zod';
export const SCHEMA_VERSION = 1 as const;
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export interface Actor { tenant: string; id: string; role: 'user' | 'operator' | 'worker'; projects: readonly string[]; canApprove: boolean; canCreateProjects?: boolean | undefined }
const identifier=z.string().min(1).max(300);
const runtimeSchema=z.object({model:z.object({provider:identifier,id:identifier}).strict()}).strict();
const teamBroadcastSchema=z.object({id:identifier,notice:z.string().min(1).max(2000),scope_summary:z.string().max(1000).optional(),created_at:z.string().max(100),source_attempt_id:identifier.optional()}).strict();
const workMetaSchema=z.object({description:z.string().max(16000).optional(),acceptance_criteria:z.array(z.string().max(2000)).max(50).optional(),role_expectation:z.string().max(1000).optional(),preferred_member_id:identifier.nullish(),required_skills:z.array(z.string().max(120)).max(30).optional(),assignment_mode:z.enum(['specialist','blank_slate','auto']).optional(),output_paths:z.array(z.string().max(500)).max(50).optional(),contract_refs:z.array(z.string().max(240)).max(10).optional(),verify_command:z.string().max(500).optional(),is_final_delivery:z.boolean().optional(),review_rework_count:z.number().int().nonnegative().optional(),last_review_feedback:z.string().max(8000).optional(),leader_directive:z.string().max(8000).optional(),leader_directive_seq:z.number().int().nonnegative().optional(),reopen_mode:z.enum(['review_rework','leader_directive','broadcast_self_check']).nullish(),self_check_broadcast_id:identifier.nullish(),checked_broadcast_ids:z.array(identifier).max(50).optional(),retry_count:z.number().int().nonnegative().optional(),max_retries:z.number().int().positive().max(20).optional(),carry_over_attempt_id:identifier.nullish(),preserve_drafts:z.boolean().optional(),user_paused:z.boolean().optional(),leader_retry_guidance:z.string().max(8000).optional(),last_failure_summary:z.string().max(8000).optional(),last_failed_attempt_id:identifier.nullish()}).strict();
const workSchema=z.object({id:identifier,title:z.string().min(1).max(500),revision:z.number().int().positive(),state:z.enum(['proposed','ready','in_progress','awaiting_leader_review','done','blocked','paused','failed','cancelled','superseded']),dependencies:z.array(identifier).max(500),evidence:z.array(z.string()).max(500),accepted:z.boolean(),actions:z.array(z.object({step_id:identifier,generation:z.number().int().positive(),action:identifier,target:z.string().min(1).max(1000),args:z.record(z.string(),z.unknown())}).strict()).max(100).optional(),meta:workMetaSchema.optional()}).strict();
const payloadSchemas:Record<string,z.ZodType>={
 CreateProject:z.object({user_choice:z.literal('new'),team_id:identifier,name:z.string().min(1).max(500),initial_message:z.string().max(8000).optional(),description:z.string().max(32000).optional(),workspace_mode:z.literal('sandbox_v1').optional(),external_plane_project_id:identifier.optional(),external_plane_identifier:z.string().max(40).optional(),runtime:runtimeSchema.optional()}).strict(),
 Message:z.object({text:z.string().min(1).max(8000)}).strict(),
 RevisePlan:z.object({workitems:z.array(workSchema).max(500),runtime:runtimeSchema.optional(),plan_confirmed_revision:z.number().int().nonnegative().optional(),plan_confirmed_digest:z.string().max(200).optional(),delivery_report_page_id:identifier.nullish(),team_broadcasts:z.array(teamBroadcastSchema).max(20).optional()}).strict(),
 AssignWorkItem:z.object({member_id:identifier,workitem_id:identifier,work_revision:z.number().int().positive()}).strict(),
 RecordResult:z.object({attempt_id:identifier,workitem_id:identifier,evidence:z.array(z.string().min(1)).min(1),leader_accepted:z.boolean().optional()}).strict(),
 RegisterAsset:z.object({asset_id:identifier,name:z.string().min(1).max(500),version:identifier,validation:z.enum(['V1','V2','V3','V4']),verified:z.literal(true),object_ref:z.string().min(1)}).passthrough(),
 AcceptProject:z.object({evidence:z.array(z.string().min(1)).min(1)}).strict(),
 RejectProject:z.object({reason:z.string().min(1).max(4000)}).strict(),
 ReopenProject:z.object({user_choice:z.literal('reopen')}).strict(),
 RequestCancellation:z.object({reason:z.string().max(4000).optional()}).strict(),
 // C-UI approval-requests: the member/leader asks the user to widen permission for one workitem.
 // `ttl_seconds` bounds the request lifetime; the request is only honoured until `expires_at`.
 RequestApproval:z.object({workitem_id:identifier,actions:z.array(identifier).min(1).max(200),targets:z.array(identifier).min(1).max(200),ttl_seconds:z.number().int().positive().max(86400),reason:z.string().min(1).max(4000).optional()}).strict(),
};
export const commandSchema = z.object({
  kind: z.enum(['CreateProject','Message','RevisePlan','AssignWorkItem','RecordResult','RegisterAsset','RequestApproval','RequestCancellation','AcceptProject','RejectProject','ReopenProject']),
  payload: z.record(z.string(),z.unknown()), expected_revision: z.number().int().positive().optional(),
}).strict().superRefine((input,ctx)=>{const schema=payloadSchemas[input.kind];if(!schema)return;const result=schema.safeParse(input.payload);if(!result.success)for(const issue of result.error.issues)ctx.addIssue({code:'custom',message:issue.message,path:['payload',...issue.path]});});
export type CommandInput = z.infer<typeof commandSchema>;
export interface TeamBroadcastNotice {
  id: string;
  notice: string;
  scope_summary?: string;
  created_at: string;
  source_attempt_id?: string;
}
export interface WorkItemMeta {
  description?: string;
  acceptance_criteria?: string[];
  role_expectation?: string;
  preferred_member_id?: string | null;
  required_skills?: string[];
  assignment_mode?: 'specialist' | 'blank_slate' | 'auto';
  output_paths?: string[];
  contract_refs?: string[];
  verify_command?: string;
  is_final_delivery?: boolean;
  review_rework_count?: number;
  last_review_feedback?: string;
  leader_directive?: string;
  leader_directive_seq?: number;
  reopen_mode?: 'review_rework' | 'leader_directive' | 'broadcast_self_check' | null;
  self_check_broadcast_id?: string | null;
  checked_broadcast_ids?: string[];
  retry_count?: number;
  max_retries?: number;
  carry_over_attempt_id?: string | null;
  preserve_drafts?: boolean;
  user_paused?: boolean;
  leader_retry_guidance?: string;
  last_failure_summary?: string;
  last_failed_attempt_id?: string | null;
}
export interface WorkItemProjection { id: string; title: string; revision: number; state: string; dependencies: string[]; actions?: {step_id:string;generation:number;action:string;target:string;args:Record<string,unknown>}[]; evidence: string[]; accepted: boolean; meta?: WorkItemMeta }
export interface ProjectProjection {
  name: string; lifecycle: string; description?: string; workspace_mode?: 'sandbox_v1'; delivery_report_page_id?: string | null; plan_confirmed_revision?: number; /** Digest of the business workitems the user last approved; a plan that changes it awaits confirmation again. */ plan_confirmed_digest?: string; runtime?: {model:{provider:string;id:string}}; plan_digest: string; plan_revision: number;
  workitems: WorkItemProjection[]; assets: { id: string; name: string; version: string; validation: string; object_ref: string;digest?:string;byte_length?:number;object_version?:string;producer_attempt?:string|null }[];
  risks: string[]; messages: { actor: string; text: string }[]; acceptance: { actor: string; decision: string; evidence: string[] }[];
  team_broadcasts?: TeamBroadcastNotice[];
}
export interface ManifestPersonaSnapshot {
  display_name: string;
  bio: string;
  is_blank_slate: boolean;
  specialty_tags: string[];
  bounded_memory: string;
  runner_config?: {
    model_provider?: string;
    model_id?: string;
    thinking_level?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    extensions?: string[];
  };
  skills_catalog: {
    slug: string;
    name: string;
    description: string;
    category: string;
    supporting_file_paths: string[];
  }[];
}
export type ManifestRosterTier = 'reserve' | 'core' | 'ephemeral_fork';

export interface ManifestTeamMemberDigest {
  member_id: string;
  display_name: string;
  role: 'leader' | 'member';
  is_blank_slate: boolean;
  roster_tier?: ManifestRosterTier;
  /** Specialist tier visible to Leader (1 -> "1段", 2 -> "2段", ...). Intentionally omits sublevel (`1-1`..`1-3`). */
  rank_tier?: number;
  bio: string;
  specialty_tags: string[];
  /** Pure capability summary for planning-time staffing — intentionally omits `use_count` and runtime telemetry. */
  skills: { slug: string; name: string; description: string; category: string }[];
}
export interface ManifestWorkerNoteDigest {
  id: string;
  topic: string;
  tags: string[];
  hit_count: number;
  verified_project_count: number;
  updated_at: string;
}
export interface ManifestSkillUtilityFeedback {
  slug: string;
  name: string;
  skill_md_chars: number;
  use_count: number;
  first_pass_rate: number | null;
  observed_attempts: number;
}
export interface ManifestFailureTelemetry {
  failed_attempt_id: string;
  failure_phase: string;
  failure_category?: string | null;
  budget_exhausted?: { limit: string; value: number; used?: { turns?: number; tool_calls?: number } } | null;
  lease_reclaim?: { reason: string; deadline?: string | null; reclaimed_at?: string | null; lag_seconds?: number | null } | null;
  error_message?: string | null;
  recent_tools?: { tool: string; outcome: string; summary?: string }[];
  draft_files?: string[];
  retry_count?: number;
  max_retries?: number;
}
export interface ManifestProjectContext {
  description?: string;
  vfs_revision?: number;
  input_files?: { name: string; bytes: number; rel_path: string }[];
  team_personas?: ManifestTeamMemberDigest[];
  current_workitems?: { id: string; title: string; state: string; accepted: boolean; dependencies: string[]; description?: string }[];
  leader_dialogue?: { role: 'user' | 'leader'; text: string; at?: string }[];
  workitem_description?: string;
  acceptance_criteria?: string[];
  role_expectation?: string;
  member_roster_tier?: ManifestRosterTier;
  worker_notes_digest?: ManifestWorkerNoteDigest[];
  /** Total active working notes owned by this member (including inherited CoW parent notes) when digest is capped. */
  worker_notes_total?: number;
  skill_utility_feedback?: ManifestSkillUtilityFeedback[];
  reflection_source_attempt_id?: string;
  reflection_review_reason?: string;
  failure_telemetry?: ManifestFailureTelemetry;
  carry_over_attempt_id?: string;
  carry_over_files?: string[];
  leader_retry_guidance?: string;
  last_failure_summary?: string;
  last_review_feedback?: string;
  leader_directive?: string;
  reopen_mode?: 'review_rework' | 'leader_directive' | 'broadcast_self_check';
  self_check_broadcast_id?: string;
  is_final_delivery?: boolean;
  has_user_message_wake?: boolean;
  team_broadcasts?: TeamBroadcastNotice[];
  team_playbook?: string;
  team_shared_assets?: string[];
  active_contracts?: { path: string; excerpt: string; truncated: boolean }[];
  dream_digest?: Record<string, unknown>;
  dream_mode?: 'project_dream' | 'global_org_dream';
  merge_handover?: {
    group_id: string;
    target_member_id: string;
    role_expectation: string;
    sources: {
      member_id: string;
      display_name: string;
      rank_tier: number;
      bio: string;
      specialty_tags: string[];
      skills_count: number;
      notes_count: number;
    }[];
  };
}
export interface ContextManifest {
  schema_version: 1; id: string; tenant_id: string; project_id: string; member_id: string; binding_id: string; binding_generation: number; attempt_id: string;
  role: 'leader' | 'member'; workitem:WorkItemProjection; authority_epoch: string; leader_epoch: number; attempt_epoch: number;
  plan_digest: string; work_revision: number; memory_ref: string | null; pi_version: string; extension_versions: Record<string,string>;
  model: { provider: string; id: string }; tools: string[]; action_slots: { effect_id: string; action:string; target:string; args:Record<string,unknown>; payload_digest: string; state: string; receipt: unknown }[];
  policy_version: number; global_epoch: number; project_epoch: number; mailbox_inputs: {id:string;seq:string;text:string}[]; reconciled_effects_highwater: string;
  workspace_mode?: 'sandbox_v1';
  role_intent?: 'leader_decision' | 'workitem_execution' | 'direct_execution' | 'worker_reflection' | 'worker_failure_reflection' | 'worker_merge_absorption' | 'leader_delivery' | 'team_dream';
  persona_snapshot?: ManifestPersonaSnapshot;
  project_context?: ManifestProjectContext;
}
export interface ExecutionLease {
  id: string; worker_id: string; claim_generation: number; deadline: string; manifest: ContextManifest; manifest_digest: string; snapshot_ref: SnapshotRef | null;
}
export interface SnapshotRef { key: string; digest: string; byte_length: number; generation: number; object_version: string }
export interface WorkerEvent { local_seq: number; kind: string; payload: Record<string,unknown> }

// 以下为 WBS-1.1 冻结的模块化契约导出。既有 v1 导出（SCHEMA_VERSION、Actor、
// commandSchema、ProjectProjection 等）保持不变；新导出只做类型/schema/错误码。
export * from './common.js';
export * from './errors.js';
export * from './lifecycle.js';
export * from './commands.js';
export * from './activation.js';
export * from './context-manifest.js';
export * from './worker-events.js';
export * from './modules.js';
export * from './pm.js';
export * from './source-mapping.js';
export * from './capabilities.js';
export * from './conversations.js';
export * from './decisions.js';
export * from './run-view.js';
export * from './public-events.js';
export * from './approval-requests.js';
export * from './side-chat.js';
export * from './members.js';
export * from './memory.js';
export * from './assets.js';
export * from './jobs.js';
export * from './recovery.js';
