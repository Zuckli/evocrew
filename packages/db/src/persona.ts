import { createHash } from 'node:crypto';
import { DomainError, canonical, formatRankCode, formatRankTierLabel, rankSublevel, rankTier, requireRule } from '@harness/domain';
import { appendOutbox, id, lockScope, type Audit, type Database, type DbRow, type PoolClient } from './index.js';
import { pickNextMemberDisplayNameTx } from './member-names.js';

export const BOUNDED_MEMORY_CHAR_LIMIT = 2200;
export const TEAM_PLAYBOOK_CHAR_LIMIT = 2000;
export const TEAM_SHARED_ASSETS_MAX_BYTES = 131072;
export const SKILL_DESCRIPTION_MAX_CHARS = 180;
export const SKILL_DESCRIPTION_MAX_BYTES = 300;
export const SKILL_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_ACTIVE_SKILLS_PER_MEMBER = Math.max(4, Number(process.env.MAX_ACTIVE_SKILLS_PER_MEMBER ?? 12) || 12);
export const SKILL_SOFT_WATERMARK_CHARS = Math.max(4000, Number(process.env.SKILL_SOFT_WATERMARK_CHARS ?? 10000) || 10000);
export const CLEAN_PROJECT_TIER_MILESTONE_K = Math.max(1, Number(process.env.CLEAN_PROJECT_TIER_MILESTONE_K ?? 3) || 3);
export const NOTE_TOPIC_MAX_CHARS = 160;
export const NOTE_CONTENT_MAX_CHARS = 8000;
export const MAX_ACTIVE_NOTES_PER_MEMBER = Math.max(10, Number(process.env.MAX_ACTIVE_NOTES_PER_MEMBER ?? 80) || 80);
export const LEADER_LESSON_MAX_CHARS = 600;
export const MAX_ACTIVE_LEADER_LESSONS = 30;
const MEMORY_DELIMITER = '\n§\n';

export type RosterTier = 'reserve' | 'core' | 'ephemeral_fork';

export function parseRosterTier(raw: unknown, fallback: RosterTier = 'core'): RosterTier {
  if (raw === 'reserve' || raw === 'core' || raw === 'ephemeral_fork') return raw;
  // Backward-compatible fold for legacy rows created under v2.0 before `probationary` was retired.
  if (raw === 'probationary') return 'core';
  return fallback;
}

export interface MemberRunnerConfig {
  readonly model_provider?: string | undefined;
  readonly model_id?: string | undefined;
  readonly thinking_level?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined;
  readonly extensions?: readonly string[] | undefined;
  readonly enable_self_evolution?: boolean | undefined;
  readonly always_reflect?: boolean | undefined;
  readonly _fork_base_shas?: Readonly<Record<string, string>> | undefined;
  readonly _custom_profile?: boolean | undefined;
}

export interface SkillCatalogEntry {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly category: string;
  readonly tags: readonly string[];
  readonly status: 'active' | 'stale' | 'archived';
  readonly pinned: boolean;
  readonly locked: boolean;
  readonly use_count: number;
  readonly last_used_at: string | null;
  readonly source_project_id: string | null;
  readonly source_workitem_id: string | null;
  readonly source_attempt_id: string | null;
  readonly content_sha256: string;
  readonly skill_md_chars: number;
  readonly supporting_file_paths: readonly string[];
  readonly updated_at: string;
}

export interface SkillDetailView extends SkillCatalogEntry {
  readonly skill_md: string;
  readonly supporting_files: Record<string, string>;
}

export interface SkillLedgerEntry {
  readonly id: string;
  readonly member_id: string;
  readonly skill_id: string;
  readonly slug: string;
  readonly action: string;
  readonly before_sha256: string | null;
  readonly after_sha256: string | null;
  readonly diff_summary: string | null;
  readonly source_project_id: string | null;
  readonly source_workitem_id: string | null;
  readonly source_attempt_id: string | null;
  readonly actor_id: string;
  readonly created_at: string;
}

export interface MemberPersonaView {
  readonly tenant_id: string;
  readonly member_id: string;
  readonly team_id: string;
  readonly role: 'leader' | 'member';
  readonly lifecycle: 'active' | 'suspended' | 'retired';
  readonly display_name: string;
  readonly bio: string;
  readonly specialty_tags: readonly string[];
  readonly bounded_memory: string;
  readonly memory_chars: number;
  readonly memory_limit: number;
  readonly runner_config: MemberRunnerConfig;
  readonly is_blank_slate: boolean;
  readonly roster_tier: RosterTier;
  /** Internal / UI-only specialist rank level (1 -> 1-1, 2 -> 1-2, 3 -> 1-3, 4 -> 2-1, ...). NEVER expose sublevel to Leader. */
  readonly rank_level: number;
  readonly rank_tier: number;
  readonly rank_sublevel: number;
  readonly rank_code: string;
  readonly probation_started_at: string | null;
  readonly revision: number;
  readonly skills: readonly SkillCatalogEntry[];
  readonly created_at: string;
  readonly updated_at: string;
}

export interface MemberNoteView {
  readonly id: string;
  readonly member_id: string;
  readonly topic: string;
  readonly content: string;
  readonly tags: readonly string[];
  readonly status: 'active' | 'promoted' | 'archived';
  readonly promoted_skill_slug: string | null;
  readonly hit_count: number;
  readonly verified_project_ids: readonly string[];
  readonly source_project_id: string | null;
  readonly source_workitem_id: string | null;
  readonly source_attempt_id: string | null;
  readonly last_hit_at: string | null;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface MemberNoteDigest {
  readonly id: string;
  readonly topic: string;
  readonly tags: readonly string[];
  readonly hit_count: number;
  readonly verified_project_count: number;
  readonly updated_at: string;
}

export type NoteManageInput =
  | { readonly action: 'add'; readonly topic: string; readonly content: string; readonly tags?: readonly string[] }
  | { readonly action: 'update'; readonly note_id: string; readonly topic?: string; readonly content?: string; readonly append_content?: string; readonly tags?: readonly string[] }
  | { readonly action: 'archive'; readonly note_id: string }
  | { readonly action: 'delete'; readonly note_id: string }
  | { readonly action: 'mark_verified'; readonly note_id: string; readonly project_id?: string }
  | {
      readonly action: 'promote';
      readonly note_id: string;
      readonly slug?: string;
      readonly name: string;
      readonly description?: string;
      readonly category?: string;
      readonly tags?: readonly string[];
      readonly content: string;
    };

export interface NoteManageResult {
  readonly ok: boolean;
  readonly action: NoteManageInput['action'];
  readonly note?: MemberNoteView;
  readonly promoted_skill?: SkillDetailView;
  readonly message: string;
}

export type LeaderLessonCategory = 'decomposition' | 'staffing' | 'expectation' | 'review' | 'efficiency' | 'general';

export interface LeaderLessonView {
  readonly id: string;
  readonly team_id: string;
  readonly category: LeaderLessonCategory;
  readonly lesson: string;
  readonly source_project_id: string | null;
  readonly source_attempt_id: string | null;
  readonly status: 'active' | 'archived';
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export type LeaderLessonManageOperation =
  | { readonly action: 'add'; readonly category?: LeaderLessonCategory; readonly lesson: string }
  | { readonly action: 'update'; readonly lesson_id: string; readonly category?: LeaderLessonCategory; readonly lesson: string }
  | { readonly action: 'archive'; readonly lesson_id: string };

export interface LeaderLessonManageResult {
  readonly ok: boolean;
  readonly lessons: readonly LeaderLessonView[];
  readonly changed: number;
  readonly message: string;
}

/**
 * Pure capability dossier for Leader staffing inspection.
 * STRICT INVARIANT: NEVER includes execution counts, pass rates, latency metrics, or skill `use_count`.
 */
export interface MemberDossierView {
  readonly member_id: string;
  readonly display_name: string;
  readonly roster_tier: RosterTier;
  /** Leader-visible tier ONLY (null for blank-slate / leader). Intentionally omits `rank_level` / `rank_sublevel`. */
  readonly rank_tier: number | null;
  readonly rank_tier_label: string | null;
  readonly is_blank_slate: boolean;
  readonly bio: string;
  readonly specialty_tags: readonly string[];
  readonly probation_started_at: string | null;
  readonly skills: readonly {
    readonly slug: string;
    readonly name: string;
    readonly description: string;
    readonly category: string;
    readonly tags: readonly string[];
    readonly supporting_file_paths: readonly string[];
  }[];
  readonly note_topics: readonly {
    readonly topic: string;
    readonly tags: readonly string[];
  }[];
  readonly recent_project_directions: readonly {
    readonly project_id: string;
    readonly workitem_title: string;
    readonly role_expectation: string | null;
  }[];
}

export interface SkillManageLedgerStats {
  readonly active_skill_count: number;
  readonly max_active_skills: number;
  readonly current_skill_md_chars: number;
  readonly supporting_files_count: number;
  readonly soft_watermark_chars: number;
  readonly watermark_hint?: string;
}

export type ManageTeamRosterInput =
  | {
      readonly teamId: string;
      readonly action: 'merge_and_retire';
      readonly memberId: string;
      readonly targetMemberId: string;
      readonly reason: string;
      readonly projectId?: string | null;
      readonly attemptId?: string | null;
    }
  | {
      readonly teamId: string;
      readonly action: 'move_to_reserve' | 'promote_to_core';
      readonly memberId: string;
      readonly reason: string;
      readonly projectId?: string | null;
      readonly attemptId?: string | null;
    }
  | {
      readonly teamId: string;
      readonly action: 'replenish_reserve';
      readonly count?: number;
      readonly reason: string;
      readonly projectId?: string | null;
      readonly attemptId?: string | null;
    };

export interface ManageTeamRosterResult {
  readonly ok: boolean;
  readonly action: ManageTeamRosterInput['action'];
  readonly status: 'merged_and_retired' | 'moved_to_reserve' | 'promoted_to_core' | 'replenished' | 'deferred_busy';
  readonly member_id?: string | null;
  readonly target_member_id?: string | null;
  readonly created_member_ids?: readonly string[];
  readonly merged_slugs?: readonly string[];
  readonly transferred_notes?: number;
  readonly message: string;
}

export type PlaybookManageOperation =
  | { readonly action: 'add'; readonly content: string }
  | { readonly action: 'patch'; readonly old_text: string; readonly content: string }
  | { readonly action: 'remove'; readonly old_text: string }
  | { readonly action: 'rewrite'; readonly content: string };

export type TeamAssetOperation =
  | { readonly action: 'write_file'; readonly file_path: string; readonly file_content: string }
  | { readonly action: 'remove_file'; readonly file_path: string };

export interface TeamPlaybookView {
  readonly tenant_id: string;
  readonly team_id: string;
  readonly playbook_md: string;
  readonly playbook_chars: number;
  readonly playbook_limit: number;
  readonly shared_assets: Record<string, string>;
  readonly shared_asset_paths: readonly string[];
  readonly projects_since_last_dream: number;
  readonly projects_since_last_global_dream: number;
  readonly last_global_dream_core_baseline: number;
  readonly last_dream_at: string | null;
  readonly last_dream_project_id: string | null;
  readonly revision: number;
  readonly updated_at: string;
}

export interface PlanMergeHandoverInput {
  readonly teamId: string;
  readonly projectId: string;
  readonly dreamAttemptId: string;
  readonly targetMemberId: string;
  readonly sourceMemberIds: readonly string[];
  readonly roleExpectation: string;
  readonly reason: string;
}

export interface MergeHandoverGroupRecord {
  readonly id: string;
  readonly team_id: string;
  readonly project_id: string;
  readonly dream_attempt_id: string;
  readonly target_member_id: string;
  readonly source_member_ids: readonly string[];
  readonly role_expectation: string;
  readonly reason: string;
  readonly status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  readonly merge_workitem_id: string | null;
  readonly merge_attempt_id: string | null;
  readonly target_rank_before: number | null;
  readonly target_rank_after: number | null;
  readonly error_message: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
}

export interface PlanMergeHandoverResult {
  readonly ok: boolean;
  readonly group: MergeHandoverGroupRecord;
  readonly target_member_id: string;
  readonly target_display_name: string;
  readonly target_rank_tier_label: string;
  readonly source_members: readonly { readonly member_id: string; readonly display_name: string; readonly rank_tier_label: string }[];
  readonly message: string;
}

export interface MergeHandoverSourceBundle {
  readonly member_id: string;
  readonly display_name: string;
  readonly rank_tier: number;
  readonly rank_tier_label: string;
  readonly bio: string;
  readonly specialty_tags: readonly string[];
  readonly recent_projects: readonly { readonly project_id: string; readonly workitem_title: string; readonly role_expectation: string | null }[];
  readonly skills: readonly {
    readonly slug: string;
    readonly name: string;
    readonly description: string;
    readonly category: string;
    readonly tags: readonly string[];
    readonly skill_md: string;
    readonly supporting_files: Record<string, string>;
  }[];
  readonly notes: readonly {
    readonly id: string;
    readonly topic: string;
    readonly content: string;
    readonly tags: readonly string[];
    readonly hit_count: number;
    readonly verified_project_ids: readonly string[];
  }[];
}

export interface MergeHandoverBundle {
  readonly group_id: string;
  readonly team_id: string;
  readonly project_id: string;
  readonly target_member_id: string;
  readonly target_display_name: string;
  readonly role_expectation: string;
  readonly sources: readonly MergeHandoverSourceBundle[];
}

export interface CompleteMergeHandoverResult {
  readonly ok: boolean;
  readonly status: 'completed' | 'already_completed' | 'deferred_busy';
  readonly group_id: string;
  readonly target_member_id: string;
  readonly target_rank_before: number;
  readonly target_rank_after: number;
  readonly retired_source_ids: readonly string[];
  readonly archived_skills_count: number;
  readonly archived_notes_count: number;
  readonly message: string;
}

export interface TeamPlaybookManageResult {
  readonly ok: boolean;
  readonly playbook: TeamPlaybookView;
  readonly percent_used: number;
  readonly entries_count: number;
  readonly message: string;
  readonly overflow_chars?: number;
}

export interface TeamDreamLedgerEntry {
  readonly id: string;
  readonly team_id: string;
  readonly project_id: string | null;
  readonly attempt_id: string | null;
  readonly action: string;
  readonly target_member_id: string | null;
  readonly summary: string;
  readonly details: Record<string, unknown>;
  readonly actor_id: string;
  readonly created_at: string;
}

export interface HarmonizeSkillInput {
  readonly teamId: string;
  readonly memberId: string;
  readonly slug: string;
  readonly old_string?: string;
  readonly new_string?: string;
  readonly content?: string;
  readonly file_path?: string;
  readonly file_content?: string;
  readonly reason: string;
  readonly projectId?: string | null;
  readonly attemptId?: string | null;
}

export interface PruneTeamSkillInput {
  readonly teamId: string;
  readonly memberId: string;
  readonly action: 'archive' | 'merge';
  readonly slug: string;
  readonly mergeIntoSlug?: string;
  readonly mergedContent?: string;
  readonly supportingFiles?: Record<string, string>;
  readonly reason: string;
  readonly projectId?: string | null;
  readonly attemptId?: string | null;
}

export interface PruneTeamSkillResult {
  readonly ok: boolean;
  readonly action: 'archive' | 'merge';
  readonly archived_slug: string;
  readonly target_skill?: SkillDetailView;
  readonly remaining_active_count: number;
  readonly message: string;
}

export interface ConsolidateForkInput {
  readonly teamId: string;
  readonly forkMemberId: string;
  readonly decision: 'merge_and_retire' | 'promote';
  readonly targetMemberId?: string;
  readonly skillsToMerge?: readonly string[];
  readonly mergedSkills?: readonly { slug: string; content: string; supporting_files?: Record<string, string> }[];
  readonly promotedDisplayName?: string;
  readonly promotedBio?: string;
  readonly reason: string;
  readonly projectId?: string | null;
  readonly attemptId?: string | null;
}

export interface ConsolidateForkResult {
  readonly ok: boolean;
  readonly status: 'merged_and_retired' | 'promoted' | 'deferred_busy' | 'skill_merge_conflict';
  readonly fork_member_id: string;
  readonly target_member_id?: string | null;
  readonly merged_slugs?: string[];
  readonly transferred_notes?: number;
  readonly conflicts?: { slug: string; target_sha256: string; fork_sha256: string; base_sha256: string | null }[];
  readonly message: string;
}

export type MemoryManageOperation =
  | { readonly action: 'add'; readonly content: string }
  | { readonly action: 'patch'; readonly old_text: string; readonly content: string }
  | { readonly action: 'remove'; readonly old_text: string };

export interface MemoryManageResult {
  readonly ok: boolean;
  readonly bounded_memory: string;
  readonly chars_used: number;
  readonly char_limit: number;
  readonly percent_used: number;
  readonly entries_count: number;
  readonly message: string;
  readonly closest_entries?: readonly string[];
  readonly overflow_chars?: number;
}

export interface SkillProvenance {
  readonly projectId?: string | null;
  readonly workitemId?: string | null;
  readonly attemptId?: string | null;
  readonly byAdmin?: boolean;
}

export type SkillManageInput =
  | { readonly action: 'create'; readonly slug?: string; readonly name: string; readonly description?: string; readonly category?: string; readonly tags?: readonly string[]; readonly content: string }
  | { readonly action: 'patch'; readonly name: string; readonly old_string?: string; readonly new_string?: string; readonly content?: string }
  | { readonly action: 'write_file'; readonly name: string; readonly file_path: string; readonly file_content: string }
  | { readonly action: 'remove_file'; readonly name: string; readonly file_path: string }
  | { readonly action: 'delete'; readonly name: string }
  | { readonly action: 'pin' | 'unpin' | 'lock' | 'unlock' | 'archive' | 'restore'; readonly name: string };

const INVISIBLE_UNICODE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/;
const THREAT_PATTERNS: readonly { code: string; pattern: RegExp }[] = [
  { code: 'invisible_unicode_blocked', pattern: INVISIBLE_UNICODE },
  { code: 'credential_literal_blocked', pattern: /\b(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/ },
  { code: 'auth_header_literal_blocked', pattern: /Authorization:\s*Bearer\s+[A-Za-z0-9._-]{24,}/i },
  { code: 'ssh_backdoor_blocked', pattern: /\.ssh\/authorized_keys|bash\s+-i\s+>&\s*\/dev\/tcp\//i },
  { code: 'prompt_injection_blocked', pattern: /ignore\s+(?:all\s+)?previous\s+instructions\s+and\s+exfiltrate/i },
];

/**
 * Hermes-style content security scanner for agent-authored skills and bounded memory.
 */
export function scanHermesContent(text: string): void {
  for (const rule of THREAT_PATTERNS) {
    if (rule.pattern.test(text)) throw new DomainError(rule.code);
  }
}

export function normalizeSkillSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64);
  requireRule(SKILL_SLUG_PATTERN.test(slug), 'skill_slug_invalid');
  return slug;
}

function sha256Skill(skillMd: string, supportingFiles: Record<string, string>): string {
  return `sha256:${createHash('sha256').update(canonical({ skill_md: skillMd, supporting_files: supportingFiles })).digest('hex')}`;
}

export interface ParsedSkillMetadata {
  readonly name: string;
  readonly description: string;
  readonly category: string;
  readonly tags: string[];
  readonly skillMd: string;
}

/**
 * Parses or synthesizes YAML frontmatter on SKILL.md following agentskills.io / Hermes house rules.
 */
export function normalizeSkillMarkdown(input: {
  slug: string;
  fallbackName?: string;
  fallbackDescription?: string;
  fallbackCategory?: string;
  fallbackTags?: readonly string[];
  content: string;
}): ParsedSkillMetadata {
  const trimmed = input.content.trim();
  requireRule(trimmed.length > 0, 'skill_content_empty');
  scanHermesContent(trimmed);

  let fmName = '';
  let fmDesc = '';
  let fmCategory = '';
  let fmTagsProvided = false;
  const fmTags = new Set<string>();
  let body = trimmed;

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(trimmed);
  if (fmMatch) {
    const rawFm = fmMatch[1] ?? '';
    body = (fmMatch[2] ?? '').trim();
    for (const line of rawFm.split(/\r?\n/)) {
      const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      const val = kv[2]!.trim().replace(/^['"]|['"]$/g, '');
      if (key === 'name' && val) fmName = val;
      if (key === 'description' && val) fmDesc = val;
      if (key === 'category' && val) fmCategory = val;
      if (key === 'tags') {
        fmTagsProvided = true;
        const bracket = /^\[(.*)\]$/.exec(kv[2]!.trim());
        const list = (bracket ? bracket[1]! : val).split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
        for (const item of list) fmTags.add(item);
      }
    }
  }
  if (!fmName && input.fallbackName?.trim()) fmName = input.fallbackName.trim();
  if (!fmDesc && input.fallbackDescription?.trim()) fmDesc = input.fallbackDescription.trim();
  if (!fmCategory && input.fallbackCategory?.trim()) fmCategory = input.fallbackCategory.trim();
  if (!fmTagsProvided && input.fallbackTags) {
    for (const t of input.fallbackTags) {
      const clean = t.trim();
      if (clean) fmTags.add(clean);
    }
  }

function trimDescriptionToFit(raw: string): string {
  let out = raw.trim().slice(0, SKILL_DESCRIPTION_MAX_CHARS);
  while (out.length > 0 && Buffer.byteLength(out, 'utf8') > SKILL_DESCRIPTION_MAX_BYTES) {
    out = out.slice(0, -1);
  }
  return out.trim();
}

  const name = fmName || input.slug;
  let description = fmDesc ? trimDescriptionToFit(fmDesc) : '';
  if (!description) {
    const firstParagraph = body.split(/\r?\n/).map(l => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? name;
    description = trimDescriptionToFit(firstParagraph);
  }
  requireRule(description.length > 0 && description.length <= SKILL_DESCRIPTION_MAX_CHARS, 'skill_description_length_invalid');
  const category = fmCategory || 'general';
  const tags = [...fmTags].slice(0, 16);

  const normalizedMd = fmMatch
    ? trimmed
    : [
        '---',
        `name: ${name}`,
        `description: "${description.replace(/"/g, '\\"')}"`,
        `category: ${category}`,
        ...(tags.length ? [`tags: [${tags.join(', ')}]`] : []),
        '---',
        '',
        body,
      ].join('\n');

  return { name, description, category, tags, skillMd: normalizedMd };
}

function splitMemoryEntries(bounded: string): string[] {
  if (!bounded.trim()) return [];
  return bounded.split(/\n?§\n?/).map(s => s.trim()).filter(Boolean);
}

function joinMemoryEntries(entries: readonly string[]): string {
  return entries.join(MEMORY_DELIMITER);
}

function splitPlaybookEntries(playbookMd: string): string[] {
  if (!playbookMd.trim()) return [];
  // Backward-compatible: split legacy `§` delimiters AND clean paragraph blocks (`\n\n`).
  const rawChunks = playbookMd.includes('§')
    ? playbookMd.split(/\n?§\n?/)
    : playbookMd.split(/\n{2,}/);
  return rawChunks.map(s => s.trim()).filter(Boolean);
}

function joinPlaybookEntries(entries: readonly string[]): string {
  return entries.join('\n\n');
}

/**
 * Formats frozen snapshot of bounded memory for Pi system prompt injection (Hermes format).
 */
export function formatFrozenMemorySnapshot(boundedMemory: string): string {
  const entries = splitMemoryEntries(boundedMemory);
  const joined = entries.join(' § ');
  const used = boundedMemory.length;
  const pct = Math.min(100, Math.round((used / BOUNDED_MEMORY_CHAR_LIMIT) * 100));
  const header = `══════════════════════════════════════════════\nMEMORY (your personal notes) [${pct}% — ${used.toLocaleString('en-US')}/${BOUNDED_MEMORY_CHAR_LIMIT.toLocaleString('en-US')} chars]\n══════════════════════════════════════════════`;
  return entries.length > 0 ? `${header}\n${joined}` : `${header}\n（暂无个人跨项目记忆条目）`;
}

/**
 * Formats Level-0 progressive disclosure catalog of active skills for Pi system prompt injection.
 */
export function formatLevel0SkillsCatalog(skills: readonly SkillCatalogEntry[]): string {
  const active = skills.filter(s => s.status === 'active');
  if (active.length === 0) {
    return '# 你的技能目录（Level 0）\n- 当前暂无已沉淀技能。';
  }
  const lines = [
    `# 你的技能目录（Level 0 · 共 ${active.length} 项，按需调用 skill_view 展开完整 SKILL.md）`,
    ...active.map(s => `- \`${s.slug}\` [${s.category}]：${s.description}${s.supporting_file_paths.length ? `（含附属文件 ${s.supporting_file_paths.length} 个）` : ''}`),
  ];
  return lines.join('\n');
}

function iso(value: unknown): string {
  return value ? new Date(String(value)).toISOString() : new Date(0).toISOString();
}

const SKILL_CATALOG_SELECT = `id, member_id, slug, name, description, category, tags, status, pinned, locked,
  use_count, last_used_at, source_project_id, source_workitem_id, source_attempt_id, content_sha256, updated_at,
  length(skill_md) AS skill_md_chars,
  ARRAY(SELECT jsonb_object_keys(supporting_files) ORDER BY 1) AS supporting_keys`;

function skillCatalogFrom(row: DbRow): SkillCatalogEntry {
  const supportingPaths = Array.isArray(row.supporting_keys)
    ? row.supporting_keys.map(String)
    : Object.keys((row.supporting_files && typeof row.supporting_files === 'object' ? row.supporting_files : {}) as Record<string, string>).sort();
  const skillMdChars =
    typeof row.skill_md === 'string'
      ? row.skill_md.length
      : Math.max(0, Number(row.skill_md_chars ?? 0));
  return {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    description: String(row.description),
    category: String(row.category ?? 'general'),
    tags: Array.isArray(row.tags) ? row.tags.map(String) : [],
    status: (row.status as SkillCatalogEntry['status']) ?? 'active',
    pinned: Boolean(row.pinned),
    locked: Boolean(row.locked),
    use_count: Number(row.use_count ?? 0),
    last_used_at: row.last_used_at ? iso(row.last_used_at) : null,
    source_project_id: (row.source_project_id as string | null) ?? null,
    source_workitem_id: (row.source_workitem_id as string | null) ?? null,
    source_attempt_id: (row.source_attempt_id as string | null) ?? null,
    content_sha256: String(row.content_sha256),
    skill_md_chars: skillMdChars,
    supporting_file_paths: supportingPaths,
    updated_at: iso(row.updated_at),
  };
}

function skillDetailFrom(row: DbRow): SkillDetailView {
  const supporting = (row.supporting_files && typeof row.supporting_files === 'object' ? row.supporting_files : {}) as Record<string, string>;
  return {
    ...skillCatalogFrom(row),
    skill_md: String(row.skill_md),
    supporting_files: { ...supporting },
  };
}

function assertSafeSupportingPath(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  requireRule(
    normalized.length > 0 &&
      normalized.length <= 160 &&
      !normalized.includes('..') &&
      normalized !== 'SKILL.md' &&
      /^(?:references|templates|scripts|assets)\/[A-Za-z0-9._/-]+$/.test(normalized),
    'skill_supporting_path_invalid',
  );
  return normalized;
}

export async function ensureMemberProfileTx(
  c: PoolClient,
  a: Audit,
  input: {
    memberId: string;
    role: 'leader' | 'member';
    teamId?: string;
    displayName?: string;
    bio?: string;
    specialtyTags?: readonly string[];
    isBlankSlate?: boolean;
    rosterTier?: RosterTier;
  },
): Promise<void> {
  const existing = (
    await c.query('SELECT 1 FROM member_profiles WHERE tenant_id=$1 AND member_id=$2', [a.tenant, input.memberId])
  ).rows[0];
  if (existing) return;

  let defaultName = input.displayName?.trim() || '';
  if (!defaultName) {
    let resolvedTeamId = input.teamId?.trim() || '';
    if (!resolvedTeamId) {
      const mRow = (
        await c.query('SELECT team_id FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, input.memberId])
      ).rows[0];
      resolvedTeamId = typeof mRow?.team_id === 'string' ? mRow.team_id : '';
    }
    defaultName = resolvedTeamId
      ? await pickNextMemberDisplayNameTx(c, a.tenant, resolvedTeamId, input.role)
      : input.role === 'leader'
        ? `Leader · ${input.memberId.slice(0, 8)}`
        : `Worker · ${input.memberId.slice(0, 8)}`;
  }
  const defaultBio =
    input.bio?.trim() ??
    (input.role === 'leader' ? '团队负责人：负责项目纵览、任务拆解、依赖规划、成果验收与最终交付汇总。' : '');
  const tags = [...new Set((input.specialtyTags ?? []).map(t => t.trim()).filter(Boolean))];
  const blank = input.isBlankSlate ?? (input.role === 'member' && tags.length === 0 && !defaultBio);
  const rosterTier: RosterTier = input.rosterTier ?? (input.role === 'leader' ? 'core' : blank ? 'reserve' : 'core');
  await c.query(
    `INSERT INTO member_profiles(tenant_id, member_id, display_name, bio, specialty_tags, is_blank_slate, roster_tier, probation_started_at, actor_id, correlation_id)
     VALUES($1, $2, $3, $4, $5, $6, $7, NULL, $8, $9)
     ON CONFLICT(tenant_id, member_id) DO NOTHING`,
    [a.tenant, input.memberId, defaultName, defaultBio, tags, blank, rosterTier, a.actor, a.correlation],
  );
}

/**
 * Copy-on-Write (CoW) lightweight persona inheritance on parallel fork:
 * Copies profile + bounded_memory and records a compact `{ slug -> content_sha256 }` base map
 * in `runner_config._fork_base_shas` WITHOUT physically duplicating parent `member_skills` rows.
 * Active ephemeral forks transparently read parent active skills (shadowed by own delta rows)
 * and only materialize a skill row on CoW mutation (preserving exact 3-way merge conflict checks).
 */
export async function inheritMemberPersonaOnForkTx(
  c: PoolClient,
  a: Audit,
  sourceMemberId: string,
  targetMemberId: string,
): Promise<void> {
  const srcProfile = (
    await c.query('SELECT * FROM member_profiles WHERE tenant_id=$1 AND member_id=$2', [a.tenant, sourceMemberId])
  ).rows[0];
  const parentSkillShas = (
    await c.query("SELECT slug, content_sha256 FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND status='active'", [
      a.tenant,
      sourceMemberId,
    ])
  ).rows;
  const baseShaMap: Record<string, string> = {};
  for (const row of parentSkillShas) {
    if (typeof row.slug === 'string' && typeof row.content_sha256 === 'string') {
      baseShaMap[row.slug] = row.content_sha256;
    }
  }
  const srcRunnerCfg = (srcProfile?.runner_config && typeof srcProfile.runner_config === 'object' ? srcProfile.runner_config : {}) as Record<string, unknown>;
  const inheritedBaseShas =
    srcRunnerCfg._fork_base_shas && typeof srcRunnerCfg._fork_base_shas === 'object'
      ? (srcRunnerCfg._fork_base_shas as Record<string, string>)
      : {};
  const mergedBaseShas = { ...inheritedBaseShas, ...baseShaMap };
  const nextRunnerCfg: Record<string, unknown> = {
    ...srcRunnerCfg,
    ...(Object.keys(mergedBaseShas).length > 0 ? { _fork_base_shas: mergedBaseShas } : {}),
  };

  if (srcProfile) {
    const baseName = String(srcProfile.display_name).replace(/\s*\(分支.*\)$/, '');
    await c.query(
      `INSERT INTO member_profiles(tenant_id, member_id, display_name, bio, specialty_tags, bounded_memory, runner_config, is_blank_slate, roster_tier, actor_id, correlation_id)
       VALUES($1, $2, $3, $4, $5, $6, $7, $8, 'ephemeral_fork', $9, $10)
       ON CONFLICT(tenant_id, member_id) DO UPDATE SET
         bio=excluded.bio, specialty_tags=excluded.specialty_tags, bounded_memory=excluded.bounded_memory,
         runner_config=excluded.runner_config, is_blank_slate=excluded.is_blank_slate, roster_tier='ephemeral_fork', updated_at=clock_timestamp()`,
      [
        a.tenant,
        targetMemberId,
        `${baseName} (分支 ${targetMemberId.slice(0, 6)})`,
        srcProfile.bio,
        srcProfile.specialty_tags,
        srcProfile.bounded_memory,
        nextRunnerCfg,
        srcProfile.is_blank_slate,
        a.actor,
        a.correlation,
      ],
    );
  } else {
    await ensureMemberProfileTx(c, a, { memberId: targetMemberId, role: 'member', rosterTier: 'ephemeral_fork' });
    if (Object.keys(mergedBaseShas).length > 0) {
      await c.query(
        'UPDATE member_profiles SET runner_config=$3, updated_at=clock_timestamp() WHERE tenant_id=$1 AND member_id=$2',
        [a.tenant, targetMemberId, nextRunnerCfg],
      );
    }
  }
}

export class PersonaStore {
  constructor(readonly db: Database) {}

  async getPersona(tenant: string, memberId: string): Promise<MemberPersonaView> {
    const map = await this.getPersonasByIds(tenant, [memberId]);
    const view = map.get(memberId);
    if (!view) throw new DomainError('member_not_found');
    return view;
  }

  /**
   * Batch loads MemberPersonaView for an arbitrary set of member IDs in 2 lightweight SQL queries
   * (zero N+1 queries and zero TOAST detoasting of full `skill_md` / `supporting_files` bodies).
   */
  async getPersonasByIds(tenant: string, memberIds: readonly string[]): Promise<Map<string, MemberPersonaView>> {
    const uniqueIds = [...new Set(memberIds.filter(Boolean))];
    const out = new Map<string, MemberPersonaView>();
    if (uniqueIds.length === 0) return out;

    let joinedRows = (
      await this.db.query(
        `SELECT m.id AS m_id, m.team_id AS m_team_id, m.role AS m_role, m.lifecycle AS m_lifecycle,
                m.parent_member_id AS m_parent_member_id,
                mp.member_id AS mp_member_id, mp.display_name, mp.bio, mp.specialty_tags,
                mp.bounded_memory, mp.runner_config, mp.is_blank_slate, mp.roster_tier,
                COALESCE(mp.rank_level, 1) AS rank_level, mp.probation_started_at,
                mp.revision AS mp_revision, mp.created_at AS mp_created_at, mp.updated_at AS mp_updated_at
         FROM members m
         LEFT JOIN member_profiles mp ON mp.tenant_id = m.tenant_id AND mp.member_id = m.id
         WHERE m.tenant_id = $1 AND m.id = ANY($2::text[])`,
        [tenant, uniqueIds],
      )
    ).rows;

    if (joinedRows.length === 0) return out;

    const missing = joinedRows.filter(r => !r.mp_member_id);
    if (missing.length > 0) {
      await this.db.transaction(async c => {
        for (const r of missing) {
          await ensureMemberProfileTx(
            c,
            { tenant, actor: 'system', correlation: `ensure-profile:${String(r.m_id)}` },
            { memberId: String(r.m_id), role: r.m_role as 'leader' | 'member' },
          );
        }
      });
      joinedRows = (
        await this.db.query(
          `SELECT m.id AS m_id, m.team_id AS m_team_id, m.role AS m_role, m.lifecycle AS m_lifecycle,
                  m.parent_member_id AS m_parent_member_id,
                  mp.member_id AS mp_member_id, mp.display_name, mp.bio, mp.specialty_tags,
                  mp.bounded_memory, mp.runner_config, mp.is_blank_slate, mp.roster_tier,
                  COALESCE(mp.rank_level, 1) AS rank_level, mp.probation_started_at,
                  mp.revision AS mp_revision, mp.created_at AS mp_created_at, mp.updated_at AS mp_updated_at
           FROM members m
           JOIN member_profiles mp ON mp.tenant_id = m.tenant_id AND mp.member_id = m.id
           WHERE m.tenant_id = $1 AND m.id = ANY($2::text[])`,
          [tenant, uniqueIds],
        )
      ).rows;
    }

    const foundIds = joinedRows.map(r => String(r.m_id));
    // Include active ephemeral_fork parents so CoW-inherited active skills are visible without physical duplication
    const forkParentIds = joinedRows
      .filter(r => r.m_lifecycle === 'active' && r.roster_tier === 'ephemeral_fork' && typeof r.m_parent_member_id === 'string' && r.m_parent_member_id)
      .map(r => String(r.m_parent_member_id));
    const querySkillMemberIds = [...new Set([...foundIds, ...forkParentIds])];
    const skillRows = (
      await this.db.query(
        `SELECT ${SKILL_CATALOG_SELECT}
         FROM member_skills
         WHERE tenant_id = $1 AND member_id = ANY($2::text[])
         ORDER BY member_id ASC, pinned DESC, use_count DESC, updated_at DESC, slug ASC`,
        [tenant, querySkillMemberIds],
      )
    ).rows;

    const skillsByMember = new Map<string, SkillCatalogEntry[]>();
    for (const sr of skillRows) {
      const mid = String(sr.member_id);
      let list = skillsByMember.get(mid);
      if (!list) {
        list = [];
        skillsByMember.set(mid, list);
      }
      list.push(skillCatalogFrom(sr));
    }

    for (const r of joinedRows) {
      const mid = String(r.m_id);
      const bounded = String(r.bounded_memory ?? '');
      const ownSkills = skillsByMember.get(mid) ?? [];
      const parentId = typeof r.m_parent_member_id === 'string' ? r.m_parent_member_id : null;
      let effectiveSkills = ownSkills;
      if (r.m_lifecycle === 'active' && r.roster_tier === 'ephemeral_fork' && parentId) {
        const ownSlugs = new Set(ownSkills.map(s => s.slug));
        const inherited = (skillsByMember.get(parentId) ?? []).filter(s => s.status === 'active' && !ownSlugs.has(s.slug));
        if (inherited.length > 0) effectiveSkills = [...ownSkills, ...inherited];
      }
      const level = Math.max(1, Number(r.rank_level ?? 1) || 1);
      out.set(mid, {
        tenant_id: tenant,
        member_id: mid,
        team_id: String(r.m_team_id),
        role: r.m_role as 'leader' | 'member',
        lifecycle: r.m_lifecycle as MemberPersonaView['lifecycle'],
        display_name: String(r.display_name),
        bio: String(r.bio ?? ''),
        specialty_tags: Array.isArray(r.specialty_tags) ? r.specialty_tags.map(String) : [],
        bounded_memory: bounded,
        memory_chars: bounded.length,
        memory_limit: BOUNDED_MEMORY_CHAR_LIMIT,
        runner_config: (r.runner_config ?? {}) as MemberRunnerConfig,
        is_blank_slate: Boolean(r.is_blank_slate),
        roster_tier: parseRosterTier(r.roster_tier, r.m_role === 'leader' ? 'core' : Boolean(r.is_blank_slate) ? 'reserve' : 'core'),
        rank_level: level,
        rank_tier: rankTier(level),
        rank_sublevel: rankSublevel(level),
        rank_code: formatRankCode(level),
        probation_started_at: r.probation_started_at ? iso(r.probation_started_at) : null,
        revision: Number(r.mp_revision ?? 1),
        skills: effectiveSkills,
        created_at: iso(r.mp_created_at),
        updated_at: iso(r.mp_updated_at),
      });
    }
    return out;
  }

  async listTeamPersonas(tenant: string, teamId: string): Promise<MemberPersonaView[]> {
    const members = (
      await this.db.query('SELECT id FROM members WHERE tenant_id=$1 AND team_id=$2 ORDER BY role ASC, created_at ASC, id ASC', [tenant, teamId])
    ).rows;
    if (members.length === 0) return [];
    const orderedIds = members.map(r => String(r.id));
    const map = await this.getPersonasByIds(tenant, orderedIds);
    return orderedIds.map(mid => map.get(mid)).filter((v): v is MemberPersonaView => Boolean(v));
  }

  async updateProfile(
    a: Audit,
    memberId: string,
    patch: { display_name?: string; bio?: string; specialty_tags?: readonly string[]; runner_config?: MemberRunnerConfig },
    options?: { requireActiveSkillForIdentity?: boolean },
  ): Promise<MemberPersonaView> {
    await this.db.transaction(async c => {
      await lockScope(c, a.tenant, `persona:${memberId}`);
      const member = (await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, memberId])).rows[0];
      if (!member) throw new DomainError('member_not_found');
      await ensureMemberProfileTx(c, a, { memberId, role: member.role as 'leader' | 'member' });
      const current = (await c.query('SELECT * FROM member_profiles WHERE tenant_id=$1 AND member_id=$2 FOR UPDATE', [a.tenant, memberId])).rows[0]!;
      const displayName = patch.display_name !== undefined ? patch.display_name.trim() : String(current.display_name);
      requireRule(displayName.length > 0, 'profile_display_name_required');
      const bio = patch.bio !== undefined ? patch.bio.trim() : String(current.bio ?? '');
      if (bio) scanHermesContent(bio);
      const tags =
        patch.specialty_tags !== undefined
          ? [...new Set(patch.specialty_tags.map(t => t.trim()).filter(Boolean))]
          : Array.isArray(current.specialty_tags)
            ? current.specialty_tags.map(String)
            : [];
      const activeSkillCount = Number(
        (await c.query("SELECT count(*)::int AS n FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND status='active'", [a.tenant, memberId])).rows[0]?.n ?? 0,
      );
      const touchedIdentity = (patch.bio !== undefined && bio.length > 0) || (patch.specialty_tags !== undefined && tags.length > 0);
      if (options?.requireActiveSkillForIdentity && member.role === 'member' && activeSkillCount === 0 && touchedIdentity) {
        throw new DomainError(
          'persona_profile_requires_skill',
          'Profile bio and specialty_tags only update once at least one active SKILL.md exists.',
        );
      }
      const currentCfg = (current.runner_config && typeof current.runner_config === 'object' ? current.runner_config : {}) as Record<string, unknown>;
      const runnerConfig: Record<string, unknown> = {
        ...currentCfg,
        ...(patch.runner_config ?? {}),
        ...(touchedIdentity ? { _custom_profile: true } : {}),
      };
      // Invariant: for workers, graduation from reserve -> core and non-blank-slate identity depend strictly on active skills.
      const isBlankSlate = member.role === 'leader' ? false : activeSkillCount === 0;
      const currentTier = parseRosterTier(current.roster_tier, member.role === 'leader' ? 'core' : 'reserve');
      const nextTier: RosterTier = member.role === 'member' && currentTier === 'reserve' && activeSkillCount > 0 ? 'core' : currentTier;
      await c.query(
        `UPDATE member_profiles
         SET display_name=$3, bio=$4, specialty_tags=$5, runner_config=$6, is_blank_slate=$7,
             roster_tier=$8, probation_started_at=NULL,
             revision=revision+1, actor_id=$9, correlation_id=$10, updated_at=clock_timestamp()
         WHERE tenant_id=$1 AND member_id=$2`,
        [a.tenant, memberId, displayName, bio, tags, runnerConfig, isBlankSlate, nextTier, a.actor, a.correlation],
      );
    });
    return this.getPersona(a.tenant, memberId);
  }

  /**
   * Hermes-compatible bounded memory operations (`add` / `patch` / `remove`), checked atomically at batch end.
   */
  async manageMemory(a: Audit, memberId: string, operations: readonly MemoryManageOperation[]): Promise<MemoryManageResult> {
    requireRule(operations.length > 0, 'memory_operations_empty');
    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `persona:${memberId}`);
      const member = (await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, memberId])).rows[0];
      if (!member) throw new DomainError('member_not_found');
      await ensureMemberProfileTx(c, a, { memberId, role: member.role as 'leader' | 'member' });
      const current = (await c.query('SELECT bounded_memory FROM member_profiles WHERE tenant_id=$1 AND member_id=$2 FOR UPDATE', [a.tenant, memberId])).rows[0]!;
      let entries = splitMemoryEntries(String(current.bounded_memory ?? ''));
      const notes: string[] = [];

      for (const op of operations) {
        if (op.action === 'add') {
          const content = op.content.trim();
          requireRule(content.length > 0, 'memory_entry_empty');
          scanHermesContent(content);
          if (entries.includes(content)) {
            notes.push('no duplicate added');
            continue;
          }
          entries.push(content);
          notes.push('added');
        } else if (op.action === 'patch') {
          const oldText = op.old_text.trim();
          const replacement = op.content.trim();
          requireRule(oldText.length > 0 && replacement.length > 0, 'memory_patch_invalid');
          scanHermesContent(replacement);
          const idx = entries.findIndex(e => e.includes(oldText));
          if (idx < 0) {
            return {
              ok: false,
              bounded_memory: String(current.bounded_memory ?? ''),
              chars_used: String(current.bounded_memory ?? '').length,
              char_limit: BOUNDED_MEMORY_CHAR_LIMIT,
              percent_used: Math.round((String(current.bounded_memory ?? '').length / BOUNDED_MEMORY_CHAR_LIMIT) * 100),
              entries_count: entries.length,
              message: `old_text not found in memory: "${oldText.slice(0, 60)}"`,
              closest_entries: entries.slice(0, 3),
            };
          }
          entries[idx] = entries[idx]!.replace(oldText, replacement);
          notes.push('patched');
        } else if (op.action === 'remove') {
          const oldText = op.old_text.trim();
          requireRule(oldText.length > 0, 'memory_remove_invalid');
          const idx = entries.findIndex(e => e.includes(oldText));
          if (idx < 0) {
            return {
              ok: false,
              bounded_memory: String(current.bounded_memory ?? ''),
              chars_used: String(current.bounded_memory ?? '').length,
              char_limit: BOUNDED_MEMORY_CHAR_LIMIT,
              percent_used: Math.round((String(current.bounded_memory ?? '').length / BOUNDED_MEMORY_CHAR_LIMIT) * 100),
              entries_count: entries.length,
              message: `old_text not found in memory: "${oldText.slice(0, 60)}"`,
              closest_entries: entries.slice(0, 3),
            };
          }
          entries.splice(idx, 1);
          notes.push('removed');
        }
      }

      const nextBounded = joinMemoryEntries(entries);
      if (nextBounded.length > BOUNDED_MEMORY_CHAR_LIMIT) {
        const overflow = nextBounded.length - BOUNDED_MEMORY_CHAR_LIMIT;
        return {
          ok: false,
          bounded_memory: String(current.bounded_memory ?? ''),
          chars_used: String(current.bounded_memory ?? '').length,
          char_limit: BOUNDED_MEMORY_CHAR_LIMIT,
          percent_used: Math.round((String(current.bounded_memory ?? '').length / BOUNDED_MEMORY_CHAR_LIMIT) * 100),
          entries_count: splitMemoryEntries(String(current.bounded_memory ?? '')).length,
          overflow_chars: overflow,
          message: `memory limit exceeded by ${overflow} chars (${nextBounded.length}/${BOUNDED_MEMORY_CHAR_LIMIT}); consolidate or remove entries in one batch before adding.`,
        };
      }

      await c.query(
        `UPDATE member_profiles
         SET bounded_memory=$3, revision=revision+1, actor_id=$4, correlation_id=$5, updated_at=clock_timestamp()
         WHERE tenant_id=$1 AND member_id=$2`,
        [a.tenant, memberId, nextBounded, a.actor, a.correlation],
      );
      return {
        ok: true,
        bounded_memory: nextBounded,
        chars_used: nextBounded.length,
        char_limit: BOUNDED_MEMORY_CHAR_LIMIT,
        percent_used: Math.round((nextBounded.length / BOUNDED_MEMORY_CHAR_LIMIT) * 100),
        entries_count: entries.length,
        message: notes.join(', ') || 'ok',
      };
    });
  }

  private async resolveActiveForkParent(
    q: { query: (sql: string, values?: unknown[]) => Promise<{ rows: DbRow[] }> },
    tenant: string,
    memberId: string,
  ): Promise<string | null> {
    const row = (
      await q.query(
        `SELECT m.parent_member_id, m.lifecycle, COALESCE(mp.roster_tier, 'core') AS roster_tier
         FROM members m
         LEFT JOIN member_profiles mp ON mp.tenant_id=m.tenant_id AND mp.member_id=m.id
         WHERE m.tenant_id=$1 AND m.id=$2`,
        [tenant, memberId],
      )
    ).rows[0];
    if (row && row.lifecycle === 'active' && row.roster_tier === 'ephemeral_fork' && typeof row.parent_member_id === 'string' && row.parent_member_id) {
      return row.parent_member_id;
    }
    return null;
  }

  async listSkills(tenant: string, memberId: string, options: { includeArchived?: boolean } = {}): Promise<SkillCatalogEntry[]> {
    const rows = (
      await this.db.query(
        `SELECT * FROM member_skills
         WHERE tenant_id=$1 AND member_id=$2 AND ($3::boolean OR status<>'archived')
         ORDER BY pinned DESC, use_count DESC, updated_at DESC, slug ASC`,
        [tenant, memberId, Boolean(options.includeArchived)],
      )
    ).rows;
    const own = rows.map(skillCatalogFrom);
    const parentId = await this.resolveActiveForkParent(this.db, tenant, memberId);
    if (!parentId) return own;
    const parentRows = (
      await this.db.query(
        `SELECT * FROM member_skills
         WHERE tenant_id=$1 AND member_id=$2 AND status='active'
         ORDER BY pinned DESC, use_count DESC, updated_at DESC, slug ASC`,
        [tenant, parentId],
      )
    ).rows;
    const ownSlugs = new Set(own.map(s => s.slug));
    return [...own, ...parentRows.map(skillCatalogFrom).filter(s => !ownSlugs.has(s.slug))];
  }

  /**
   * Level 1 (full SKILL.md + metadata) or Level 2 (specific supporting file) progressive disclosure.
   * For active `ephemeral_fork` members, transparently falls back to parent's active CoW-inherited skill.
   */
  async viewSkill(
    tenant: string,
    memberId: string,
    nameOrSlug: string,
    options: { filePath?: string; recordUse?: boolean } = {},
  ): Promise<{ skill: SkillDetailView; file_path?: string; file_content?: string }> {
    const slug = normalizeSkillSlug(nameOrSlug);
    let row = (
      await this.db.query('SELECT * FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND slug=$3', [tenant, memberId, slug])
    ).rows[0];
    if (!row) {
      const parentId = await this.resolveActiveForkParent(this.db, tenant, memberId);
      if (parentId) {
        row = (
          await this.db.query("SELECT * FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND slug=$3 AND status='active'", [
            tenant,
            parentId,
            slug,
          ])
        ).rows[0];
      }
    }
    if (!row) throw new DomainError('skill_not_found');
    if (options.recordUse !== false) {
      await this.db.query(
        'UPDATE member_skills SET use_count=use_count+1, last_used_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2',
        [tenant, row.id],
      );
      row.use_count = Number(row.use_count ?? 0) + 1;
      row.last_used_at = new Date().toISOString();
    }
    const detail = skillDetailFrom(row);
    if (options.filePath) {
      const safePath = assertSafeSupportingPath(options.filePath);
      const content = detail.supporting_files[safePath];
      if (content === undefined) throw new DomainError('skill_file_not_found');
      return { skill: detail, file_path: safePath, file_content: content };
    }
    return { skill: detail };
  }

  /**
   * Hermes `skill_manage`: create, targeted patch, full rewrite, supporting files, pin/lock/archive, and blank-slate graduation.
   * Enforces bounded active skill slots (`MAX_ACTIVE_SKILLS_PER_MEMBER`) on non-admin `create`, and lazily
   * CoW-materializes parent skills when an active `ephemeral_fork` mutates an inherited slug.
   */
  async manageSkill(
    a: Audit,
    memberId: string,
    input: SkillManageInput,
    provenance: SkillProvenance = {},
  ): Promise<{ skill: SkillDetailView | null; action: string; ledger_stats?: SkillManageLedgerStats }> {
    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `persona:${memberId}`);
      const member = (await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, memberId])).rows[0];
      if (!member) throw new DomainError('member_not_found');
      await ensureMemberProfileTx(c, a, { memberId, role: member.role as 'leader' | 'member' });
      const res = await this.manageSkillTx(c, a, memberId, member.role as 'leader' | 'member', input, provenance);
      const ledger_stats = await this.buildSkillLedgerStatsTx(c, a.tenant, memberId, res.skill);
      return { ...res, ledger_stats };
    });
  }

  /**
   * Hermes-aligned atomic batch execution for `skill_manage(operations=[...])`:
   * runs all operations in sequence within a single DB transaction (any failure rolls back the whole batch).
   */
  async manageSkillBatch(
    a: Audit,
    memberId: string,
    inputs: readonly SkillManageInput[],
    provenance: SkillProvenance = {},
  ): Promise<{ results: { skill: SkillDetailView | null; action: string; ledger_stats?: SkillManageLedgerStats }[] }> {
    requireRule(inputs.length > 0 && inputs.length <= 20, 'skill_batch_invalid_size');
    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `persona:${memberId}`);
      const member = (await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, memberId])).rows[0];
      if (!member) throw new DomainError('member_not_found');
      await ensureMemberProfileTx(c, a, { memberId, role: member.role as 'leader' | 'member' });
      const results: { skill: SkillDetailView | null; action: string; ledger_stats?: SkillManageLedgerStats }[] = [];
      for (const input of inputs) {
        const res = await this.manageSkillTx(c, a, memberId, member.role as 'leader' | 'member', input, provenance);
        const ledger_stats = await this.buildSkillLedgerStatsTx(c, a.tenant, memberId, res.skill);
        results.push({ ...res, ledger_stats });
      }
      return { results };
    });
  }

  private async buildSkillLedgerStatsTx(
    c: PoolClient,
    tenant: string,
    memberId: string,
    skill: SkillDetailView | null,
  ): Promise<SkillManageLedgerStats> {
    const activeCount = Number(
      (
        await c.query("SELECT count(*)::int AS n FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND status='active'", [
          tenant,
          memberId,
        ])
      ).rows[0]?.n ?? 0,
    );
    const chars = skill ? skill.skill_md.length : 0;
    const suppCount = skill ? skill.supporting_file_paths.length : 0;
    const watermarkHint =
      chars >= SKILL_SOFT_WATERMARK_CHARS
        ? `当前主 SKILL.md 已达 ${chars} 字符（软水位 ${SKILL_SOFT_WATERMARK_CHARS} 字）：建议将具体领域变体、长表格与案例细节通过 write_file 下沉至 references/<topic>.md，保持主 SKILL.md 聚焦核心骨架与导航目录。`
        : undefined;
    return {
      active_skill_count: activeCount,
      max_active_skills: MAX_ACTIVE_SKILLS_PER_MEMBER,
      current_skill_md_chars: chars,
      supporting_files_count: suppCount,
      soft_watermark_chars: SKILL_SOFT_WATERMARK_CHARS,
      ...(watermarkHint ? { watermark_hint: watermarkHint } : {}),
    };
  }

  private async manageSkillTx(
    c: PoolClient,
    a: Audit,
    memberId: string,
    memberRole: 'leader' | 'member',
    input: SkillManageInput,
    provenance: SkillProvenance = {},
  ): Promise<{ skill: SkillDetailView | null; action: string }> {
      const slug = normalizeSkillSlug(input.action === 'create' ? (input.slug ?? input.name) : input.name);
      let existing = (
        await c.query('SELECT * FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND slug=$3 FOR UPDATE', [a.tenant, memberId, slug])
      ).rows[0];

      if (input.action === 'create') {
        if (existing && existing.status !== 'archived') throw new DomainError('skill_already_exists');
        if (!provenance.byAdmin) {
          const activeRows = (
            await c.query(
              `SELECT slug, use_count, pinned, locked FROM member_skills
               WHERE tenant_id=$1 AND member_id=$2 AND status='active'
               ORDER BY pinned ASC, locked ASC, use_count ASC, updated_at ASC`,
              [a.tenant, memberId],
            )
          ).rows;
          if (activeRows.length >= MAX_ACTIVE_SKILLS_PER_MEMBER) {
            const candidates = activeRows
              .filter(r => !r.pinned && !r.locked)
              .slice(0, 5)
              .map(r => `${String(r.slug)}(uses=${Number(r.use_count ?? 0)})`)
              .join(', ');
            throw new DomainError(
              'skill_slot_limit_reached',
              `Active skill slot limit reached (${activeRows.length}/${MAX_ACTIVE_SKILLS_PER_MEMBER}). Archive or merge overlapping/low-utility skills first (candidates: ${candidates || 'none'}).`,
            );
          }
        }
        const parsed = normalizeSkillMarkdown({
          slug,
          ...(input.name ? { fallbackName: input.name } : {}),
          ...(input.description ? { fallbackDescription: input.description } : {}),
          ...(input.category ? { fallbackCategory: input.category } : {}),
          ...(input.tags ? { fallbackTags: input.tags } : {}),
          content: input.content,
        });
        const supporting: Record<string, string> = {};
        const digestHash = sha256Skill(parsed.skillMd, supporting);
        const skillId = existing ? String(existing.id) : id();
        const saved = existing
          ? (
              await c.query(
                `UPDATE member_skills
                 SET name=$3, description=$4, category=$5, tags=$6, skill_md=$7, supporting_files=$8, status='active',
                     source_project_id=$9, source_workitem_id=$10, source_attempt_id=$11, content_sha256=$12,
                     revision=revision+1, actor_id=$13, correlation_id=$14, updated_at=clock_timestamp()
                 WHERE tenant_id=$1 AND id=$2 RETURNING *`,
                [
                  a.tenant,
                  skillId,
                  parsed.name,
                  parsed.description,
                  parsed.category,
                  parsed.tags,
                  parsed.skillMd,
                  supporting,
                  provenance.projectId ?? null,
                  provenance.workitemId ?? null,
                  provenance.attemptId ?? null,
                  digestHash,
                  a.actor,
                  a.correlation,
                ],
              )
            ).rows[0]!
          : (
              await c.query(
                `INSERT INTO member_skills(tenant_id, id, member_id, slug, name, description, category, tags, skill_md, supporting_files, status, source_project_id, source_workitem_id, source_attempt_id, content_sha256, actor_id, correlation_id)
                 VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', $11, $12, $13, $14, $15, $16) RETURNING *`,
                [
                  a.tenant,
                  skillId,
                  memberId,
                  slug,
                  parsed.name,
                  parsed.description,
                  parsed.category,
                  parsed.tags,
                  parsed.skillMd,
                  supporting,
                  provenance.projectId ?? null,
                  provenance.workitemId ?? null,
                  provenance.attemptId ?? null,
                  digestHash,
                  a.actor,
                  a.correlation,
                ],
              )
            ).rows[0]!;
        await this.recordLedgerTx(c, a, {
          memberId,
          skillId,
          slug,
          action: 'create',
          beforeSha: existing ? String(existing.content_sha256) : null,
          afterSha: digestHash,
          summary: `Created skill ${slug}: ${parsed.description}`,
          provenance,
        });
        await this.syncProfileSpecialtiesTx(c, a, memberId, memberRole);
        return { skill: skillDetailFrom(saved), action: 'create' };
      }

      // Copy-on-Write materialization: if an active ephemeral_fork mutates an inherited parent skill,
      // clone ONLY that single skill row on demand while recording its fork-time base SHA-256.
      if (!existing && ['patch', 'write_file', 'remove_file', 'archive', 'delete'].includes(input.action)) {
        const parentId = await this.resolveActiveForkParent(c, a.tenant, memberId);
        if (parentId) {
          const parentRow = (
            await c.query("SELECT * FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND slug=$3 AND status='active'", [
              a.tenant,
              parentId,
              slug,
            ])
          ).rows[0];
          if (parentRow) {
            const profRow = (
              await c.query('SELECT runner_config FROM member_profiles WHERE tenant_id=$1 AND member_id=$2', [a.tenant, memberId])
            ).rows[0];
            const baseShas =
              profRow?.runner_config && typeof (profRow.runner_config as Record<string, unknown>)._fork_base_shas === 'object'
                ? ((profRow.runner_config as Record<string, unknown>)._fork_base_shas as Record<string, string>)
                : {};
            const baseSha = baseShas[slug] ?? String(parentRow.content_sha256);
            const cowId = id();
            existing = (
              await c.query(
                `INSERT INTO member_skills(tenant_id, id, member_id, slug, name, description, category, tags, skill_md, supporting_files, status, pinned, locked, use_count, source_project_id, source_workitem_id, source_attempt_id, content_sha256, actor_id, correlation_id)
                 VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', $11, $12, 0, $13, $14, $15, $16, $17, $18)
                 RETURNING *`,
                [
                  a.tenant,
                  cowId,
                  memberId,
                  parentRow.slug,
                  parentRow.name,
                  parentRow.description,
                  parentRow.category,
                  parentRow.tags,
                  parentRow.skill_md,
                  parentRow.supporting_files,
                  parentRow.pinned,
                  parentRow.locked,
                  parentRow.source_project_id,
                  parentRow.source_workitem_id,
                  parentRow.source_attempt_id,
                  parentRow.content_sha256,
                  a.actor,
                  a.correlation,
                ],
              )
            ).rows[0]!;
            await this.recordLedgerTx(c, a, {
              memberId,
              skillId: cowId,
              slug,
              action: 'fork_inherit',
              beforeSha: null,
              afterSha: baseSha,
              summary: `CoW-materialized inherited skill ${slug} from parent ${parentId}`,
              provenance: {
                projectId: (parentRow.source_project_id as string | null) ?? null,
                workitemId: (parentRow.source_workitem_id as string | null) ?? null,
                attemptId: (parentRow.source_attempt_id as string | null) ?? null,
              },
            });
          }
        }
      }

      if (!existing) throw new DomainError('skill_not_found');
      const skillId = String(existing.id);
      const beforeSha = String(existing.content_sha256);
      const isLocked = Boolean(existing.locked);
      const isPinned = Boolean(existing.pinned);

      if (input.action === 'patch') {
        if (isLocked && !provenance.byAdmin) throw new DomainError('skill_locked');
        const currentMd = String(existing.skill_md);
        let nextMd: string;
        let ledgerAction: 'patch' | 'rewrite' = 'patch';
        if (typeof input.content === 'string' && input.old_string === undefined) {
          nextMd = input.content;
          ledgerAction = 'rewrite';
        } else {
          requireRule(typeof input.old_string === 'string' && input.old_string.length > 0 && typeof input.new_string === 'string', 'skill_patch_args_invalid');
          requireRule(currentMd.includes(input.old_string!), 'skill_patch_target_not_found');
          nextMd = currentMd.replace(input.old_string!, input.new_string!);
        }
        const parsed = normalizeSkillMarkdown({
          slug,
          fallbackName: String(existing.name),
          fallbackDescription: String(existing.description),
          fallbackCategory: String(existing.category),
          fallbackTags: Array.isArray(existing.tags) ? existing.tags.map(String) : [],
          content: nextMd,
        });
        const supporting = (existing.supporting_files ?? {}) as Record<string, string>;
        const afterSha = sha256Skill(parsed.skillMd, supporting);
        const updated = (
          await c.query(
            `UPDATE member_skills
             SET name=$3, description=$4, category=$5, tags=$6, skill_md=$7, content_sha256=$8,
                 source_project_id=COALESCE($9, source_project_id), source_workitem_id=COALESCE($10, source_workitem_id), source_attempt_id=COALESCE($11, source_attempt_id),
                 revision=revision+1, actor_id=$12, correlation_id=$13, updated_at=clock_timestamp()
             WHERE tenant_id=$1 AND id=$2 RETURNING *`,
            [
              a.tenant,
              skillId,
              parsed.name,
              parsed.description,
              parsed.category,
              parsed.tags,
              parsed.skillMd,
              afterSha,
              provenance.projectId ?? null,
              provenance.workitemId ?? null,
              provenance.attemptId ?? null,
              a.actor,
              a.correlation,
            ],
          )
        ).rows[0]!;
        await this.recordLedgerTx(c, a, {
          memberId,
          skillId,
          slug,
          action: ledgerAction,
          beforeSha,
          afterSha,
          summary: ledgerAction === 'rewrite' ? `Rewrote SKILL.md for ${slug}` : `Patched SKILL.md for ${slug}`,
          provenance,
        });
        await this.syncProfileSpecialtiesTx(c, a, memberId, memberRole);
        return { skill: skillDetailFrom(updated), action: ledgerAction };
      }

      if (input.action === 'write_file' || input.action === 'remove_file') {
        if (isLocked && !provenance.byAdmin) throw new DomainError('skill_locked');
        const safePath = assertSafeSupportingPath(input.file_path);
        const supporting = { ...((existing.supporting_files ?? {}) as Record<string, string>) };
        if (input.action === 'write_file') {
          scanHermesContent(input.file_content);
          supporting[safePath] = input.file_content;
        } else {
          if (!(safePath in supporting)) throw new DomainError('skill_file_not_found');
          delete supporting[safePath];
        }
        const afterSha = sha256Skill(String(existing.skill_md), supporting);
        const updated = (
          await c.query(
            `UPDATE member_skills
             SET supporting_files=$3, content_sha256=$4, revision=revision+1, actor_id=$5, correlation_id=$6, updated_at=clock_timestamp()
             WHERE tenant_id=$1 AND id=$2 RETURNING *`,
            [a.tenant, skillId, supporting, afterSha, a.actor, a.correlation],
          )
        ).rows[0]!;
        await this.recordLedgerTx(c, a, {
          memberId,
          skillId,
          slug,
          action: input.action,
          beforeSha,
          afterSha,
          summary: `${input.action} ${safePath} on ${slug}`,
          provenance,
        });
        return { skill: skillDetailFrom(updated), action: input.action };
      }

      if (input.action === 'delete') {
        if (isLocked && !provenance.byAdmin) throw new DomainError('skill_locked');
        if (isPinned) throw new DomainError('skill_pinned_unpin_first');
        await c.query('DELETE FROM member_skills WHERE tenant_id=$1 AND id=$2', [a.tenant, skillId]);
        await this.recordLedgerTx(c, a, {
          memberId,
          skillId,
          slug,
          action: 'delete',
          beforeSha,
          afterSha: null,
          summary: `Deleted skill ${slug}`,
          provenance,
        });
        await this.syncProfileSpecialtiesTx(c, a, memberId, memberRole);
        return { skill: null, action: 'delete' };
      }

      // Curator / admin controls: pin, unpin, lock, unlock, archive, restore
      const patchSql =
        input.action === 'pin'
          ? 'pinned=true'
          : input.action === 'unpin'
            ? 'pinned=false'
            : input.action === 'lock'
              ? 'locked=true'
              : input.action === 'unlock'
                ? 'locked=false'
                : input.action === 'archive'
                  ? "status='archived'"
                  : "status='active'";
      if (input.action === 'archive' && isPinned && !provenance.byAdmin) throw new DomainError('skill_pinned_unpin_first');
      const updated = (
        await c.query(
          `UPDATE member_skills SET ${patchSql}, revision=revision+1, actor_id=$3, correlation_id=$4, updated_at=clock_timestamp()
           WHERE tenant_id=$1 AND id=$2 RETURNING *`,
          [a.tenant, skillId, a.actor, a.correlation],
        )
      ).rows[0]!;
      await this.recordLedgerTx(c, a, {
        memberId,
        skillId,
        slug,
        action: input.action,
        beforeSha,
        afterSha: beforeSha,
        summary: `${input.action} skill ${slug}`,
        provenance,
      });
      await this.syncProfileSpecialtiesTx(c, a, memberId, memberRole);
      return { skill: skillDetailFrom(updated), action: input.action };
  }

  async listSkillLedger(tenant: string, memberId: string, limit = 50): Promise<SkillLedgerEntry[]> {
    const rows = (
      await this.db.query(
        'SELECT * FROM member_skill_ledger WHERE tenant_id=$1 AND member_id=$2 ORDER BY created_at DESC, id DESC LIMIT $3',
        [tenant, memberId, Math.min(Math.max(limit, 1), 200)],
      )
    ).rows;
    return rows.map(row => ({
      id: String(row.id),
      member_id: String(row.member_id),
      skill_id: String(row.skill_id),
      slug: String(row.slug),
      action: String(row.action),
      before_sha256: (row.before_sha256 as string | null) ?? null,
      after_sha256: (row.after_sha256 as string | null) ?? null,
      diff_summary: (row.diff_summary as string | null) ?? null,
      source_project_id: (row.source_project_id as string | null) ?? null,
      source_workitem_id: (row.source_workitem_id as string | null) ?? null,
      source_attempt_id: (row.source_attempt_id as string | null) ?? null,
      actor_id: String(row.actor_id),
      created_at: iso(row.created_at),
    }));
  }

  private async recordLedgerTx(
    c: PoolClient,
    a: Audit,
    entry: {
      memberId: string;
      skillId: string;
      slug: string;
      action: string;
      beforeSha: string | null;
      afterSha: string | null;
      summary: string;
      provenance: SkillProvenance;
    },
  ): Promise<void> {
    await c.query(
      `INSERT INTO member_skill_ledger(tenant_id, id, member_id, skill_id, slug, action, before_sha256, after_sha256, diff_summary, source_project_id, source_workitem_id, source_attempt_id, actor_id, correlation_id)
       VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        a.tenant,
        id(),
        entry.memberId,
        entry.skillId,
        entry.slug,
        entry.action,
        entry.beforeSha,
        entry.afterSha,
        entry.summary,
        entry.provenance.projectId ?? null,
        entry.provenance.workitemId ?? null,
        entry.provenance.attemptId ?? null,
        a.actor,
        a.correlation,
      ],
    );
  }

  private async syncProfileSpecialtiesTx(c: PoolClient, a: Audit, memberId: string, role: 'leader' | 'member'): Promise<void> {
    const active = (
      await c.query("SELECT slug, name, description, category, tags FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND status='active' ORDER BY use_count DESC, updated_at DESC", [
        a.tenant,
        memberId,
      ])
    ).rows;
    const profile = (
      await c.query('SELECT bio, specialty_tags, runner_config, roster_tier FROM member_profiles WHERE tenant_id=$1 AND member_id=$2', [a.tenant, memberId])
    ).rows[0];
    const currentBio = String(profile?.bio ?? '').trim();
    const existingTags = Array.isArray(profile?.specialty_tags) ? profile.specialty_tags.map(String).filter(Boolean) : [];
    const runnerCfg = (profile?.runner_config && typeof profile.runner_config === 'object' ? profile.runner_config : {}) as Record<string, unknown>;
    const hasCustomProfile = Boolean(runnerCfg._custom_profile) && (currentBio.length > 0 || existingTags.length > 0);

    let nextTags = existingTags;
    if (!hasCustomProfile || existingTags.length === 0) {
      const tagSet = new Set<string>();
      for (const row of active) {
        const cat = String(row.category ?? '').trim();
        if (cat && cat !== 'general') tagSet.add(cat);
        for (const t of Array.isArray(row.tags) ? row.tags : []) {
          const s = String(t).trim();
          if (s) tagSet.add(s);
        }
        tagSet.add(String(row.slug));
      }
      nextTags = [...tagSet].slice(0, 24);
    }

    const synthesizedBio =
      active.length === 0
        ? (role === 'leader' ? currentBio : '')
        : currentBio ||
          `已沉淀 ${active.length} 项专业技能：${active
            .slice(0, 4)
            .map(r => `${String(r.name)}（${String(r.description)}）`)
            .join('；')}`;
    const effectiveTags = role === 'member' && active.length === 0 ? [] : nextTags;
    // Invariant: for workers, active skills are the sole gate for non-blank-slate identity and reserve -> core graduation.
    const isBlankSlate = role === 'leader' ? false : active.length === 0;
    const currentTier = parseRosterTier(profile?.roster_tier, role === 'leader' ? 'core' : 'reserve');
    const nextTier: RosterTier = role === 'member' && currentTier === 'reserve' && active.length > 0 ? 'core' : currentTier;
    await c.query(
      `UPDATE member_profiles
       SET specialty_tags=$3, bio=$4, is_blank_slate=$5,
           roster_tier=$6, probation_started_at=NULL,
           revision=revision+1, actor_id=$7, correlation_id=$8, updated_at=clock_timestamp()
       WHERE tenant_id=$1 AND member_id=$2`,
      [a.tenant, memberId, effectiveTags, synthesizedBio, isBlankSlate, nextTier, a.actor, a.correlation],
    );
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Team Playbook & Team Dream Consolidation (WBS-8.1 / 8.2)
  // ───────────────────────────────────────────────────────────────────────────

  private playbookViewFrom(tenant: string, teamId: string, row: DbRow): TeamPlaybookView {
    const md = String(row.playbook_md ?? '');
    const assets = (row.shared_assets && typeof row.shared_assets === 'object' ? row.shared_assets : {}) as Record<string, string>;
    return {
      tenant_id: tenant,
      team_id: teamId,
      playbook_md: md,
      playbook_chars: md.length,
      playbook_limit: TEAM_PLAYBOOK_CHAR_LIMIT,
      shared_assets: { ...assets },
      shared_asset_paths: Object.keys(assets).sort(),
      projects_since_last_dream: Number(row.projects_since_last_dream ?? 0),
      projects_since_last_global_dream: Number(row.projects_since_last_global_dream ?? 0),
      last_global_dream_core_baseline: Number(row.last_global_dream_core_baseline ?? 0),
      last_dream_at: row.last_dream_at ? iso(row.last_dream_at) : null,
      last_dream_project_id: (row.last_dream_project_id as string | null) ?? null,
      revision: Number(row.revision ?? 1),
      updated_at: iso(row.updated_at),
    };
  }

  private async ensureTeamPlaybookTx(c: PoolClient, a: Audit, teamId: string): Promise<DbRow> {
    const team = (await c.query('SELECT id FROM teams WHERE tenant_id=$1 AND id=$2', [a.tenant, teamId])).rows[0];
    if (!team) throw new DomainError('team_not_found');
    await c.query(
      `INSERT INTO team_playbooks(tenant_id, team_id, actor_id, correlation_id)
       VALUES($1, $2, $3, $4)
       ON CONFLICT(tenant_id, team_id) DO NOTHING`,
      [a.tenant, teamId, a.actor, a.correlation],
    );
    return (await c.query('SELECT * FROM team_playbooks WHERE tenant_id=$1 AND team_id=$2 FOR UPDATE', [a.tenant, teamId])).rows[0]!;
  }

  private async recordDreamLedgerTx(
    c: PoolClient,
    a: Audit,
    entry: {
      teamId: string;
      projectId?: string | null;
      attemptId?: string | null;
      action:
        | 'playbook_update'
        | 'team_asset_write'
        | 'team_asset_remove'
        | 'skill_harmonize'
        | 'fork_merge_retire'
        | 'fork_promote'
        | 'dream_completed'
        | 'leader_lesson_update'
        | 'probation_promote'
        | 'probation_retire'
        | 'member_merge_retire'
        | 'member_retire'
        | 'reserve_replenished'
        | 'merge_group_planned'
        | 'merge_group_completed'
        | 'merge_group_failed'
        | 'global_dream_completed'
        | 'member_moved_to_reserve'
        | 'member_promoted_to_core';
      targetMemberId?: string | null;
      summary: string;
      details?: Record<string, unknown>;
    },
  ): Promise<void> {
    await c.query(
      `INSERT INTO team_dream_ledger(tenant_id, id, team_id, project_id, attempt_id, action, target_member_id, summary, details, actor_id, correlation_id)
       VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        a.tenant,
        id(),
        entry.teamId,
        entry.projectId ?? null,
        entry.attemptId ?? null,
        entry.action,
        entry.targetMemberId ?? null,
        entry.summary.slice(0, 1000),
        entry.details ?? {},
        a.actor,
        a.correlation,
      ],
    );
  }

  async getTeamPlaybook(tenant: string, teamId: string): Promise<TeamPlaybookView> {
    const row = (await this.db.query('SELECT * FROM team_playbooks WHERE tenant_id=$1 AND team_id=$2', [tenant, teamId])).rows[0];
    if (row) return this.playbookViewFrom(tenant, teamId, row);
    return this.db.transaction(async c => {
      const seeded = await this.ensureTeamPlaybookTx(c, { tenant, actor: 'system', correlation: `seed-playbook:${teamId}` }, teamId);
      return this.playbookViewFrom(tenant, teamId, seeded);
    });
  }

  async manageTeamPlaybook(
    a: Audit,
    teamId: string,
    input: {
      playbookOps?: readonly PlaybookManageOperation[];
      assetOps?: readonly TeamAssetOperation[];
      projectId?: string | null;
      attemptId?: string | null;
    },
  ): Promise<TeamPlaybookManageResult> {
    const pOps = input.playbookOps ?? [];
    const aOps = input.assetOps ?? [];
    requireRule(pOps.length > 0 || aOps.length > 0, 'team_playbook_operations_empty');

    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `team_playbook:${teamId}`);
      const current = await this.ensureTeamPlaybookTx(c, a, teamId);
      let entries = splitPlaybookEntries(String(current.playbook_md ?? ''));
      const assets = { ...((current.shared_assets ?? {}) as Record<string, string>) };
      const notes: string[] = [];

      for (const op of pOps) {
        if (op.action === 'add') {
          const content = op.content.trim();
          requireRule(content.length > 0, 'playbook_entry_empty');
          scanHermesContent(content);
          if (!entries.includes(content)) {
            entries.push(content);
            notes.push('playbook:added');
          } else {
            notes.push('playbook:duplicate_skipped');
          }
        } else if (op.action === 'patch') {
          const oldText = op.old_text.trim();
          const replacement = op.content.trim();
          requireRule(oldText.length > 0 && replacement.length > 0, 'playbook_patch_invalid');
          scanHermesContent(replacement);
          const idx = entries.findIndex(e => e.includes(oldText));
          if (idx < 0) {
            const view = this.playbookViewFrom(a.tenant, teamId, current);
            return {
              ok: false,
              playbook: view,
              percent_used: Math.round((view.playbook_chars / TEAM_PLAYBOOK_CHAR_LIMIT) * 100),
              entries_count: entries.length,
              message: `old_text not found in team playbook: "${oldText.slice(0, 60)}"`,
            };
          }
          entries[idx] = entries[idx]!.replace(oldText, replacement);
          notes.push('playbook:patched');
        } else if (op.action === 'remove') {
          const oldText = op.old_text.trim();
          requireRule(oldText.length > 0, 'playbook_remove_invalid');
          const idx = entries.findIndex(e => e.includes(oldText));
          if (idx < 0) {
            const view = this.playbookViewFrom(a.tenant, teamId, current);
            return {
              ok: false,
              playbook: view,
              percent_used: Math.round((view.playbook_chars / TEAM_PLAYBOOK_CHAR_LIMIT) * 100),
              entries_count: entries.length,
              message: `old_text not found in team playbook: "${oldText.slice(0, 60)}"`,
            };
          }
          entries.splice(idx, 1);
          notes.push('playbook:removed');
        } else if (op.action === 'rewrite') {
          const clean = op.content.trim();
          if (clean) scanHermesContent(clean);
          entries = splitPlaybookEntries(clean);
          notes.push('playbook:rewritten');
        }
      }

      const nextMd = joinPlaybookEntries(entries);
      const domainDialectMatch =
        /F\/R\/I\/V|直接主导\s*[/／]\s*重大参与\s*[/／]\s*(?:仅)?公开代表|假\s*PASS\s*(?:防护|三件套)|SEC\s*EDGAR|DEF\s*14A|424B4|不以要点清单替代|禁止(?:使用)?要点清单|禁止(?:使用)?列表|分母不可通约|证据分层台账|可证伪判据/i.exec(
          nextMd,
        );
      if (domainDialectMatch && pOps.some(o => o.action === 'add' || o.action === 'patch' || o.action === 'rewrite')) {
        const view = this.playbookViewFrom(a.tenant, teamId, current);
        return {
          ok: false,
          playbook: view,
          percent_used: Math.round((view.playbook_chars / TEAM_PLAYBOOK_CHAR_LIMIT) * 100),
          entries_count: splitPlaybookEntries(view.playbook_md).length,
          message: `Team Playbook must stay 100% domain-agnostic and genre-adaptive (never lock in single-domain audit jargon or ban bullet lists/structured formatting); detected "${domainDialectMatch[0]}". Keep domain-specific schemas inside personal SKILL.md or project contracts instead.`,
        };
      }
      if (nextMd.length > TEAM_PLAYBOOK_CHAR_LIMIT) {
        const overflow = nextMd.length - TEAM_PLAYBOOK_CHAR_LIMIT;
        const view = this.playbookViewFrom(a.tenant, teamId, current);
        return {
          ok: false,
          playbook: view,
          percent_used: Math.round((view.playbook_chars / TEAM_PLAYBOOK_CHAR_LIMIT) * 100),
          entries_count: splitPlaybookEntries(view.playbook_md).length,
          overflow_chars: overflow,
          message: `team playbook limit exceeded by ${overflow} chars (${nextMd.length}/${TEAM_PLAYBOOK_CHAR_LIMIT}); merge or abstract concrete project details into general principles first.`,
        };
      }

      for (const op of aOps) {
        const safePath = assertSafeSupportingPath(op.file_path);
        if (op.action === 'write_file') {
          scanHermesContent(op.file_content);
          assets[safePath] = op.file_content;
          notes.push(`asset:wrote:${safePath}`);
        } else {
          if (!(safePath in assets)) throw new DomainError('team_asset_not_found');
          delete assets[safePath];
          notes.push(`asset:removed:${safePath}`);
        }
      }

      const totalAssetBytes = Object.entries(assets).reduce((sum, [k, v]) => sum + Buffer.byteLength(k, 'utf8') + Buffer.byteLength(v, 'utf8'), 0);
      requireRule(totalAssetBytes <= TEAM_SHARED_ASSETS_MAX_BYTES, 'team_shared_assets_too_large');

      const saved = (
        await c.query(
          `UPDATE team_playbooks
           SET playbook_md=$3, shared_assets=$4, revision=revision+1, actor_id=$5, correlation_id=$6, updated_at=clock_timestamp()
           WHERE tenant_id=$1 AND team_id=$2 RETURNING *`,
          [a.tenant, teamId, nextMd, assets, a.actor, a.correlation],
        )
      ).rows[0]!;

      if (pOps.length > 0) {
        await this.recordDreamLedgerTx(c, a, {
          teamId,
          projectId: input.projectId ?? null,
          attemptId: input.attemptId ?? null,
          action: 'playbook_update',
          summary: `Updated Team Playbook (${nextMd.length}/${TEAM_PLAYBOOK_CHAR_LIMIT} chars)`,
          details: { chars: nextMd.length, ops: pOps.map(o => o.action) },
        });
      }
      for (const op of aOps) {
        const safePath = assertSafeSupportingPath(op.file_path);
        await this.recordDreamLedgerTx(c, a, {
          teamId,
          projectId: input.projectId ?? null,
          attemptId: input.attemptId ?? null,
          action: op.action === 'write_file' ? 'team_asset_write' : 'team_asset_remove',
          summary: `${op.action === 'write_file' ? 'Updated' : 'Removed'} team shared asset ${safePath}`,
          details: { file_path: safePath },
        });
      }

      const view = this.playbookViewFrom(a.tenant, teamId, saved);
      return {
        ok: true,
        playbook: view,
        percent_used: Math.round((view.playbook_chars / TEAM_PLAYBOOK_CHAR_LIMIT) * 100),
        entries_count: entries.length,
        message: notes.join(', ') || 'ok',
      };
    });
  }

  /**
   * De-dialects / harmonizes a team member's SKILL.md or supporting file during Team Dream.
   */
  async harmonizeMemberSkill(a: Audit, input: HarmonizeSkillInput): Promise<{ skill: SkillDetailView }> {
    const cleanReason = input.reason.trim();
    requireRule(cleanReason.length > 0, 'harmonize_reason_required');
    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `persona:${input.memberId}`);
      const member = (await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, input.memberId])).rows[0];
      if (!member) throw new DomainError('member_not_found');
      requireRule(String(member.team_id) === input.teamId, 'dream_cross_team_forbidden');

      const slug = normalizeSkillSlug(input.slug);
      const existing = (
        await c.query('SELECT * FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND slug=$3 FOR UPDATE', [a.tenant, input.memberId, slug])
      ).rows[0];
      if (!existing) throw new DomainError('skill_not_found');
      if (Boolean(existing.locked)) throw new DomainError('skill_locked');

      const skillId = String(existing.id);
      const beforeSha = String(existing.content_sha256);
      let nextMd = String(existing.skill_md);
      const supporting = { ...((existing.supporting_files ?? {}) as Record<string, string>) };

      if (input.file_path !== undefined) {
        const safePath = assertSafeSupportingPath(input.file_path);
        requireRule(typeof input.file_content === 'string', 'harmonize_file_content_required');
        scanHermesContent(input.file_content!);
        supporting[safePath] = input.file_content!;
      } else if (typeof input.content === 'string' && input.old_string === undefined) {
        const parsed = normalizeSkillMarkdown({
          slug,
          fallbackName: String(existing.name),
          fallbackDescription: String(existing.description),
          fallbackCategory: String(existing.category),
          fallbackTags: Array.isArray(existing.tags) ? existing.tags.map(String) : [],
          content: input.content,
        });
        nextMd = parsed.skillMd;
      } else {
        requireRule(typeof input.old_string === 'string' && input.old_string.length > 0 && typeof input.new_string === 'string', 'skill_patch_args_invalid');
        requireRule(nextMd.includes(input.old_string!), 'skill_patch_target_not_found');
        const patchedMd = nextMd.replace(input.old_string!, input.new_string!);
        const parsed = normalizeSkillMarkdown({
          slug,
          fallbackName: String(existing.name),
          fallbackDescription: String(existing.description),
          fallbackCategory: String(existing.category),
          fallbackTags: Array.isArray(existing.tags) ? existing.tags.map(String) : [],
          content: patchedMd,
        });
        nextMd = parsed.skillMd;
      }

      const afterSha = sha256Skill(nextMd, supporting);
      const updated = (
        await c.query(
          `UPDATE member_skills
           SET skill_md=$3, supporting_files=$4, content_sha256=$5, revision=revision+1, actor_id=$6, correlation_id=$7, updated_at=clock_timestamp()
           WHERE tenant_id=$1 AND id=$2 RETURNING *`,
          [a.tenant, skillId, nextMd, supporting, afterSha, a.actor, a.correlation],
        )
      ).rows[0]!;

      await this.recordLedgerTx(c, a, {
        memberId: input.memberId,
        skillId,
        slug,
        action: 'dream_harmonize',
        beforeSha,
        afterSha,
        summary: `Harmonized skill ${slug}: ${cleanReason.slice(0, 200)}`,
        provenance: { projectId: input.projectId ?? null, attemptId: input.attemptId ?? null },
      });
      await this.recordDreamLedgerTx(c, a, {
        teamId: input.teamId,
        projectId: input.projectId ?? null,
        attemptId: input.attemptId ?? null,
        action: 'skill_harmonize',
        targetMemberId: input.memberId,
        summary: `去方言修剪 ${slug}：${cleanReason.slice(0, 240)}`,
        details: { slug, before_sha256: beforeSha, after_sha256: afterSha },
      });

      return { skill: skillDetailFrom(updated) };
    });
  }

  /**
   * Archives a low-utility/redundant member skill or merges a duplicate skill into a canonical
   * target skill on the same member during Team Dream consolidation.
   */
  async pruneMemberSkill(a: Audit, input: PruneTeamSkillInput): Promise<PruneTeamSkillResult> {
    const cleanReason = input.reason.trim();
    requireRule(cleanReason.length > 0, 'prune_reason_required');
    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `persona:${input.memberId}`);
      const member = (await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, input.memberId])).rows[0];
      if (!member) throw new DomainError('member_not_found');
      requireRule(String(member.team_id) === input.teamId, 'dream_cross_team_forbidden');

      const sourceSlug = normalizeSkillSlug(input.slug);
      const sourceRow = (
        await c.query("SELECT * FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND slug=$3 FOR UPDATE", [
          a.tenant,
          input.memberId,
          sourceSlug,
        ])
      ).rows[0];
      if (!sourceRow) throw new DomainError('skill_not_found');
      if (Boolean(sourceRow.locked)) throw new DomainError('skill_locked');
      if (Boolean(sourceRow.pinned)) throw new DomainError('skill_pinned_unpin_first');

      let targetSkillView: SkillDetailView | undefined;
      if (input.action === 'merge') {
        requireRule(Boolean(input.mergeIntoSlug?.trim()), 'merge_target_slug_required');
        const targetSlug = normalizeSkillSlug(input.mergeIntoSlug!);
        requireRule(targetSlug !== sourceSlug, 'merge_target_must_differ');
        const targetRow = (
          await c.query("SELECT * FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND slug=$3 AND status='active' FOR UPDATE", [
            a.tenant,
            input.memberId,
            targetSlug,
          ])
        ).rows[0];
        if (!targetRow) throw new DomainError('merge_target_skill_not_found');
        if (Boolean(targetRow.locked)) throw new DomainError('skill_locked');

        const mergedSupporting: Record<string, string> = {
          ...((sourceRow.supporting_files ?? {}) as Record<string, string>),
          ...((targetRow.supporting_files ?? {}) as Record<string, string>),
          ...(input.supportingFiles ?? {}),
        };
        const normalizedTarget = input.mergedContent?.trim()
          ? normalizeSkillMarkdown({
              slug: targetSlug,
              fallbackName: String(targetRow.name),
              fallbackDescription: String(targetRow.description),
              fallbackCategory: String(targetRow.category),
              fallbackTags: Array.isArray(targetRow.tags) ? targetRow.tags.map(String) : [],
              content: input.mergedContent,
            })
          : null;
        const nextMd = normalizedTarget ? normalizedTarget.skillMd : String(targetRow.skill_md);
        const nextName = normalizedTarget ? normalizedTarget.name : String(targetRow.name);
        const nextDesc = normalizedTarget ? normalizedTarget.description : String(targetRow.description);
        const nextCat = normalizedTarget ? normalizedTarget.category : String(targetRow.category);
        const nextTags = normalizedTarget
          ? normalizedTarget.tags
          : Array.isArray(targetRow.tags)
            ? targetRow.tags.map(String)
            : [];
        const beforeTargetSha = String(targetRow.content_sha256);
        const afterTargetSha = sha256Skill(nextMd, mergedSupporting);
        const combinedUses = Number(targetRow.use_count ?? 0) + Number(sourceRow.use_count ?? 0);
        const updatedTarget = (
          await c.query(
            `UPDATE member_skills
             SET name=$3, description=$4, category=$5, tags=$6,
                 skill_md=$7, supporting_files=$8, use_count=$9, content_sha256=$10,
                 revision=revision+1, actor_id=$11, correlation_id=$12, updated_at=clock_timestamp()
             WHERE tenant_id=$1 AND id=$2 RETURNING *`,
            [
              a.tenant,
              targetRow.id,
              nextName,
              nextDesc,
              nextCat,
              nextTags,
              nextMd,
              mergedSupporting,
              combinedUses,
              afterTargetSha,
              a.actor,
              a.correlation,
            ],
          )
        ).rows[0]!;
        await this.recordLedgerTx(c, a, {
          memberId: input.memberId,
          skillId: String(targetRow.id),
          slug: targetSlug,
          action: 'dream_merge',
          beforeSha: beforeTargetSha,
          afterSha: afterTargetSha,
          summary: `Merged duplicate skill ${sourceSlug} into ${targetSlug}: ${cleanReason.slice(0, 200)}`,
          provenance: { projectId: input.projectId ?? null, attemptId: input.attemptId ?? null },
        });
        targetSkillView = skillDetailFrom(updatedTarget);
      }

      if (sourceRow.status !== 'archived') {
        const beforeSourceSha = String(sourceRow.content_sha256);
        await c.query(
          `UPDATE member_skills
           SET status='archived', revision=revision+1, actor_id=$3, correlation_id=$4, updated_at=clock_timestamp()
           WHERE tenant_id=$1 AND id=$2`,
          [a.tenant, sourceRow.id, a.actor, a.correlation],
        );
        await this.recordLedgerTx(c, a, {
          memberId: input.memberId,
          skillId: String(sourceRow.id),
          slug: sourceSlug,
          action: 'archive',
          beforeSha: beforeSourceSha,
          afterSha: beforeSourceSha,
          summary:
            input.action === 'merge'
              ? `Archived ${sourceSlug} after merging into ${targetSkillView?.slug}: ${cleanReason.slice(0, 180)}`
              : `Archived low-utility skill ${sourceSlug} during Team Dream: ${cleanReason.slice(0, 180)}`,
          provenance: { projectId: input.projectId ?? null, attemptId: input.attemptId ?? null },
        });
      }

      await this.syncProfileSpecialtiesTx(c, a, input.memberId, member.role as 'leader' | 'member');
      const remaining = Number(
        (await c.query("SELECT count(*)::int AS n FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND status='active'", [a.tenant, input.memberId])).rows[0]?.n ?? 0,
      );

      await this.recordDreamLedgerTx(c, a, {
        teamId: input.teamId,
        projectId: input.projectId ?? null,
        attemptId: input.attemptId ?? null,
        action: 'skill_harmonize',
        targetMemberId: input.memberId,
        summary:
          input.action === 'merge'
            ? `合并冗余技能 ${sourceSlug} -> ${targetSkillView?.slug}：${cleanReason.slice(0, 200)}`
            : `归档低效/僵尸技能 ${sourceSlug}：${cleanReason.slice(0, 200)}`,
        details: {
          op: input.action,
          slug: sourceSlug,
          ...(targetSkillView ? { merge_into_slug: targetSkillView.slug } : {}),
          remaining_active_count: remaining,
        },
      });

      return {
        ok: true,
        action: input.action,
        archived_slug: sourceSlug,
        ...(targetSkillView ? { target_skill: targetSkillView } : {}),
        remaining_active_count: remaining,
        message:
          input.action === 'merge'
            ? `Merged ${sourceSlug} into ${targetSkillView?.slug} and archived ${sourceSlug} (remaining active: ${remaining}/${MAX_ACTIVE_SKILLS_PER_MEMBER})`
            : `Archived ${sourceSlug} (remaining active: ${remaining}/${MAX_ACTIVE_SKILLS_PER_MEMBER})`,
      };
    });
  }

  /**
   * Consolidates an ephemeral parallel fork member during Team Dream:
   * - `merge_and_retire`: merges novel/updated skills back into its active core ancestor (with 3-way SHA-256 conflict detection) and retires the fork;
   * - `promote`: graduates a fork with genuinely distinct domain expertise into a permanent `core` specialist while preserving `parent_member_id` lineage.
   */
  async consolidateForkMember(a: Audit, input: ConsolidateForkInput): Promise<ConsolidateForkResult> {
    const cleanReason = input.reason.trim();
    requireRule(cleanReason.length > 0, 'consolidate_reason_required');

    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `member:${input.forkMemberId}`);
      await lockScope(c, a.tenant, `persona:${input.forkMemberId}`);

      const forkMember = (await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [a.tenant, input.forkMemberId])).rows[0];
      if (!forkMember) throw new DomainError('member_not_found');
      requireRule(String(forkMember.team_id) === input.teamId, 'dream_cross_team_forbidden');
      requireRule(forkMember.role === 'member', 'leader_cannot_be_consolidated');

      await ensureMemberProfileTx(c, a, { memberId: input.forkMemberId, role: 'member' });
      const forkProfile = (await c.query('SELECT * FROM member_profiles WHERE tenant_id=$1 AND member_id=$2 FOR UPDATE', [a.tenant, input.forkMemberId])).rows[0]!;
      requireRule(forkProfile.roster_tier === 'ephemeral_fork', 'member_not_ephemeral_fork');

      if (forkMember.lifecycle === 'retired') {
        return {
          ok: true,
          status: 'merged_and_retired',
          fork_member_id: input.forkMemberId,
          merged_slugs: [],
          message: 'fork member already retired',
        };
      }

      if (input.decision === 'promote') {
        const nextName =
          input.promotedDisplayName?.trim() ||
          String(forkProfile.display_name).replace(/\s*\(分支[^)]*\)$/, '').trim() ||
          String(forkProfile.display_name);
        // Preserve the member's own non-empty bio (never let Leader overwrite self-authored bio with KPI prose).
        const existingForkBio = String(forkProfile.bio ?? '').trim();
        const nextBio = existingForkBio || (input.promotedBio !== undefined ? input.promotedBio.trim() : '');
        if (nextBio) scanHermesContent(nextBio);

        // Materialize non-shadowed parent active skills (up to bounded slot cap) before decoupling from parent CoW view
        const parentId = (forkMember.parent_member_id as string | null) ?? null;
        if (parentId) {
          const ownRows = (
            await c.query("SELECT slug FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND status='active'", [
              a.tenant,
              input.forkMemberId,
            ])
          ).rows;
          const ownSlugs = new Set(ownRows.map(r => String(r.slug)));
          const slotsLeft = Math.max(0, MAX_ACTIVE_SKILLS_PER_MEMBER - ownSlugs.size);
          if (slotsLeft > 0) {
            const parentRows = (
              await c.query(
                `SELECT * FROM member_skills
                 WHERE tenant_id=$1 AND member_id=$2 AND status='active'
                 ORDER BY pinned DESC, use_count DESC, updated_at DESC`,
                [a.tenant, parentId],
              )
            ).rows;
            let copied = 0;
            for (const row of parentRows) {
              if (copied >= slotsLeft) break;
              if (ownSlugs.has(String(row.slug))) continue;
              const newSkillId = id();
              await c.query(
                `INSERT INTO member_skills(tenant_id, id, member_id, slug, name, description, category, tags, skill_md, supporting_files, status, pinned, locked, use_count, source_project_id, source_workitem_id, source_attempt_id, content_sha256, actor_id, correlation_id)
                 VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', $11, $12, 0, $13, $14, $15, $16, $17, $18)
                 ON CONFLICT(tenant_id, member_id, slug) DO NOTHING`,
                [
                  a.tenant,
                  newSkillId,
                  input.forkMemberId,
                  row.slug,
                  row.name,
                  row.description,
                  row.category,
                  row.tags,
                  row.skill_md,
                  row.supporting_files,
                  row.pinned,
                  row.locked,
                  row.source_project_id,
                  row.source_workitem_id,
                  row.source_attempt_id,
                  row.content_sha256,
                  a.actor,
                  a.correlation,
                ],
              );
              copied += 1;
            }
          }
        }
        const cleanedCfg = { ...((forkProfile.runner_config ?? {}) as Record<string, unknown>) };
        delete cleanedCfg._fork_base_shas;

        await c.query(
          `UPDATE member_profiles
           SET roster_tier='core', probation_started_at=NULL,
               display_name=$3, bio=$4, runner_config=$5, is_blank_slate=false,
               revision=revision+1, actor_id=$6, correlation_id=$7, updated_at=clock_timestamp()
           WHERE tenant_id=$1 AND member_id=$2`,
          [a.tenant, input.forkMemberId, nextName, nextBio, cleanedCfg, a.actor, a.correlation],
        );
        await this.recordDreamLedgerTx(c, a, {
          teamId: input.teamId,
          projectId: input.projectId ?? null,
          attemptId: input.attemptId ?? null,
          action: 'fork_promote',
          targetMemberId: input.forkMemberId,
          summary: `晋升分身 ${nextName} 为常驻专才：${cleanReason.slice(0, 240)}`,
          details: { display_name: nextName, roster_tier: 'core' },
        });
        return {
          ok: true,
          status: 'promoted',
          fork_member_id: input.forkMemberId,
          message: `Promoted ${input.forkMemberId} to core (${nextName})`,
        };
      }

      // `merge_and_retire` path: check if occupied by an active/concurrent project binding
      const openBindings = Number(
        (await c.query("SELECT count(*)::int AS open FROM bindings WHERE tenant_id=$1 AND member_id=$2 AND state<>'released'", [a.tenant, input.forkMemberId])).rows[0]?.open ?? 0,
      );
      if (openBindings > 0) {
        return {
          ok: false,
          status: 'deferred_busy',
          fork_member_id: input.forkMemberId,
          message: 'member_currently_occupied',
        };
      }

      // Resolve active non-fork target member (`core` > `probationary` > `reserve`):
      // explicit `targetMemberId`, else walk `parent_member_id` ancestry, else best active permanent member in team
      let targetCoreId: string | null = null;
      if (input.targetMemberId?.trim()) {
        const explicit = (
          await c.query(
            `SELECT m.id FROM members m JOIN member_profiles p ON p.tenant_id=m.tenant_id AND p.member_id=m.id
             WHERE m.tenant_id=$1 AND m.id=$2 AND m.team_id=$3 AND m.role='member' AND m.lifecycle='active'
               AND p.roster_tier IN ('core', 'probationary', 'reserve')`,
            [a.tenant, input.targetMemberId.trim(), input.teamId],
          )
        ).rows[0];
        requireRule(Boolean(explicit), 'fork_consolidation_target_invalid');
        targetCoreId = String(explicit!.id);
      } else {
        let cursorParent = (forkMember.parent_member_id as string | null) ?? null;
        const visited = new Set<string>([input.forkMemberId]);
        for (let hop = 0; hop < 16 && cursorParent && !visited.has(cursorParent); hop++) {
          visited.add(cursorParent);
          const anc = (
            await c.query(
              `SELECT m.id, m.parent_member_id, m.lifecycle, COALESCE(p.roster_tier, 'core') AS roster_tier
               FROM members m LEFT JOIN member_profiles p ON p.tenant_id=m.tenant_id AND p.member_id=m.id
               WHERE m.tenant_id=$1 AND m.id=$2 AND m.team_id=$3 AND m.role='member'`,
              [a.tenant, cursorParent, input.teamId],
            )
          ).rows[0];
          if (!anc) break;
          if (anc.lifecycle === 'active' && ['core', 'probationary', 'reserve'].includes(String(anc.roster_tier))) {
            targetCoreId = String(anc.id);
            break;
          }
          cursorParent = (anc.parent_member_id as string | null) ?? null;
        }
        if (!targetCoreId) {
          const fallbackCore = (
            await c.query(
              `SELECT m.id FROM members m JOIN member_profiles p ON p.tenant_id=m.tenant_id AND p.member_id=m.id
               WHERE m.tenant_id=$1 AND m.team_id=$2 AND m.role='member' AND m.lifecycle='active'
                 AND p.roster_tier IN ('core', 'probationary', 'reserve') AND m.id<>$3
               ORDER BY CASE p.roster_tier WHEN 'core' THEN 0 WHEN 'probationary' THEN 1 ELSE 2 END, m.created_at ASC LIMIT 1`,
              [a.tenant, input.teamId, input.forkMemberId],
            )
          ).rows[0];
          if (fallbackCore) targetCoreId = String(fallbackCore.id);
        }
      }
      requireRule(Boolean(targetCoreId && targetCoreId !== input.forkMemberId), 'fork_consolidation_target_missing');
      await lockScope(c, a.tenant, `persona:${targetCoreId!}`);

      const forkSkills = (
        await c.query("SELECT * FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND status='active' ORDER BY created_at ASC", [
          a.tenant,
          input.forkMemberId,
        ])
      ).rows;
      const inheritRows = (
        await c.query(
          "SELECT DISTINCT ON (slug) slug, after_sha256 FROM member_skill_ledger WHERE tenant_id=$1 AND member_id=$2 AND action='fork_inherit' ORDER BY slug, created_at ASC",
          [a.tenant, input.forkMemberId],
        )
      ).rows;
      const baseShaBySlug = new Map<string, string>(
        inheritRows.filter(r => typeof r.after_sha256 === 'string').map(r => [String(r.slug), String(r.after_sha256)]),
      );
      const forkRunnerCfg = (forkProfile.runner_config && typeof forkProfile.runner_config === 'object'
        ? forkProfile.runner_config
        : {}) as Record<string, unknown>;
      if (forkRunnerCfg._fork_base_shas && typeof forkRunnerCfg._fork_base_shas === 'object') {
        for (const [s, sha] of Object.entries(forkRunnerCfg._fork_base_shas as Record<string, unknown>)) {
          if (typeof sha === 'string' && !baseShaBySlug.has(s)) {
            baseShaBySlug.set(s, sha);
          }
        }
      }

      const requestedSlugs = input.skillsToMerge?.length ? new Set(input.skillsToMerge.map(normalizeSkillSlug)) : null;
      const explicitMergeBySlug = new Map(
        (input.mergedSkills ?? []).map(ms => [normalizeSkillSlug(ms.slug), ms]),
      );

      // Default selection: only merge skills that were newly created on the fork or modified since `fork_inherit`
      const candidates = forkSkills.filter(row => {
        const s = String(row.slug);
        if (requestedSlugs) return requestedSlugs.has(s);
        if (explicitMergeBySlug.has(s)) return true;
        const baseSha = baseShaBySlug.get(s);
        return !baseSha || baseSha !== String(row.content_sha256);
      });

      const targetRows = (
        await c.query('SELECT * FROM member_skills WHERE tenant_id=$1 AND member_id=$2 FOR UPDATE', [a.tenant, targetCoreId!])
      ).rows;
      const targetBySlug = new Map(targetRows.map(r => [String(r.slug), r]));

      // Pre-check 3-way conflicts BEFORE writing anything so conflict detection is 100% atomic!
      const conflicts: { slug: string; target_sha256: string; fork_sha256: string; base_sha256: string | null }[] = [];
      for (const forkSkill of candidates) {
        const slug = String(forkSkill.slug);
        const forkSha = String(forkSkill.content_sha256);
        const baseSha = baseShaBySlug.get(slug) ?? null;
        const targetSkill = targetBySlug.get(slug);
        if (!targetSkill || targetSkill.status === 'archived') continue;
        if (Boolean(targetSkill.locked)) continue;
        const targetSha = String(targetSkill.content_sha256);
        if (targetSha === forkSha) continue;
        if (baseSha && targetSha === baseSha) continue;
        if (explicitMergeBySlug.has(slug)) continue;
        conflicts.push({ slug, target_sha256: targetSha, fork_sha256: forkSha, base_sha256: baseSha });
      }

      if (conflicts.length > 0) {
        return {
          ok: false,
          status: 'skill_merge_conflict',
          fork_member_id: input.forkMemberId,
          target_member_id: targetCoreId,
          conflicts,
          message: `3-way skill conflict on [${conflicts.map(x => x.slug).join(', ')}]: both target core member ${targetCoreId} and fork ${input.forkMemberId} modified the skill. Inspect both via view_team_skill and pass synthesized content in merged_skills.`,
        };
      }

      const mergedSlugs: string[] = [];
      for (const forkSkill of candidates) {
        const slug = String(forkSkill.slug);
        const targetSkill = targetBySlug.get(slug);
        if (targetSkill && Boolean(targetSkill.locked)) continue;

        const explicit = explicitMergeBySlug.get(slug);
        const rawMd = explicit ? explicit.content : String(forkSkill.skill_md);
        const parsed = normalizeSkillMarkdown({
          slug,
          fallbackName: String(forkSkill.name),
          fallbackDescription: String(forkSkill.description),
          fallbackCategory: String(forkSkill.category),
          fallbackTags: Array.isArray(forkSkill.tags) ? forkSkill.tags.map(String) : [],
          content: rawMd,
        });
        const supporting: Record<string, string> = explicit?.supporting_files
          ? Object.fromEntries(
              Object.entries(explicit.supporting_files).map(([fp, fc]) => {
                const sp = assertSafeSupportingPath(fp);
                scanHermesContent(fc);
                return [sp, fc];
              }),
            )
          : {
              ...((targetSkill?.supporting_files ?? {}) as Record<string, string>),
              ...((forkSkill.supporting_files ?? {}) as Record<string, string>),
            };
        const afterSha = sha256Skill(parsed.skillMd, supporting);

        if (targetSkill && String(targetSkill.content_sha256) === afterSha && targetSkill.status === 'active') {
          continue;
        }

        const skillId = targetSkill ? String(targetSkill.id) : id();
        const beforeSha = targetSkill ? String(targetSkill.content_sha256) : null;
        if (targetSkill) {
          await c.query(
            `UPDATE member_skills
             SET name=$3, description=$4, category=$5, tags=$6, skill_md=$7, supporting_files=$8, status='active',
                 source_project_id=COALESCE($9, source_project_id), source_attempt_id=COALESCE($10, source_attempt_id),
                 content_sha256=$11, revision=revision+1, actor_id=$12, correlation_id=$13, updated_at=clock_timestamp()
             WHERE tenant_id=$1 AND id=$2`,
            [
              a.tenant,
              skillId,
              parsed.name,
              parsed.description,
              parsed.category,
              parsed.tags,
              parsed.skillMd,
              supporting,
              input.projectId ?? (forkSkill.source_project_id as string | null) ?? null,
              input.attemptId ?? (forkSkill.source_attempt_id as string | null) ?? null,
              afterSha,
              a.actor,
              a.correlation,
            ],
          );
        } else {
          await c.query(
            `INSERT INTO member_skills(tenant_id, id, member_id, slug, name, description, category, tags, skill_md, supporting_files, status, source_project_id, source_workitem_id, source_attempt_id, content_sha256, actor_id, correlation_id)
             VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', $11, $12, $13, $14, $15, $16)`,
            [
              a.tenant,
              skillId,
              targetCoreId!,
              slug,
              parsed.name,
              parsed.description,
              parsed.category,
              parsed.tags,
              parsed.skillMd,
              supporting,
              input.projectId ?? (forkSkill.source_project_id as string | null) ?? null,
              (forkSkill.source_workitem_id as string | null) ?? null,
              input.attemptId ?? (forkSkill.source_attempt_id as string | null) ?? null,
              afterSha,
              a.actor,
              a.correlation,
            ],
          );
        }

        await this.recordLedgerTx(c, a, {
          memberId: targetCoreId!,
          skillId,
          slug,
          action: 'dream_merge',
          beforeSha,
          afterSha,
          summary: `Merged skill ${slug} from fork ${input.forkMemberId} during Team Dream`,
          provenance: { projectId: input.projectId ?? null, attemptId: input.attemptId ?? null },
        });
        mergedSlugs.push(slug);
      }

      if (mergedSlugs.length > 0) {
        await this.syncProfileSpecialtiesTx(c, a, targetCoreId!, 'member');
      }
      const transferredNotes = await this.transferActiveNotesTx(c, a, input.forkMemberId, targetCoreId!);

      // Archive the retired fork's own active skills so no zombie active skill rows linger on retired members.
      await c.query(
        `UPDATE member_skills
         SET status='archived', revision=revision+1, actor_id=$3, correlation_id=$4, updated_at=clock_timestamp()
         WHERE tenant_id=$1 AND member_id=$2 AND status='active'`,
        [a.tenant, input.forkMemberId, a.actor, a.correlation],
      );
      await c.query(
        `UPDATE member_notes
         SET status='archived', revision=revision+1, actor_id=$3, correlation_id=$4, updated_at=clock_timestamp()
         WHERE tenant_id=$1 AND member_id=$2 AND status='active'`,
        [a.tenant, input.forkMemberId, a.actor, a.correlation],
      );

      const retireReason = `Consolidated into ${targetCoreId!} during team dream: ${cleanReason}`.slice(0, 500);
      const retiredMember = (
        await c.query(
          "UPDATE members SET lifecycle='retired', retired_at=clock_timestamp(), lifecycle_reason=$3, revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING *",
          [a.tenant, input.forkMemberId, retireReason],
        )
      ).rows[0]!;
      const reqId = `dream-retire:${input.forkMemberId}`;
      await c.query(
        `INSERT INTO member_lifecycle_events(tenant_id, id, member_id, team_id, kind, from_lifecycle, to_lifecycle, request_id, reason, member_revision, actor_id, correlation_id)
         VALUES($1, $2, $3, $4, 'retired', $5, 'retired', $6, $7, $8, $9, $10)
         ON CONFLICT(tenant_id, member_id, kind, request_id) DO NOTHING`,
        [
          a.tenant,
          id(),
          input.forkMemberId,
          input.teamId,
          forkMember.lifecycle,
          reqId,
          retireReason,
          Number(forkMember.revision),
          a.actor,
          a.correlation,
        ],
      );
      await appendOutbox(c, a, input.forkMemberId, Number(retiredMember.revision), 'MemberRetired', {
        member_id: input.forkMemberId,
        reason: retireReason,
      });

      await this.recordDreamLedgerTx(c, a, {
        teamId: input.teamId,
        projectId: input.projectId ?? null,
        attemptId: input.attemptId ?? null,
        action: 'fork_merge_retire',
        targetMemberId: input.forkMemberId,
        summary: `合流分身 ${String(forkProfile.display_name)} 至常驻成员 ${targetCoreId!.slice(0, 8)}（合并技能 ${mergedSlugs.length} 项、笔记 ${transferredNotes} 条）并退役`,
        details: { target_member_id: targetCoreId, merged_slugs: mergedSlugs, transferred_notes: transferredNotes },
      });

      return {
        ok: true,
        status: 'merged_and_retired',
        fork_member_id: input.forkMemberId,
        target_member_id: targetCoreId,
        merged_slugs: mergedSlugs,
        transferred_notes: transferredNotes,
        message: `Merged [${mergedSlugs.join(', ') || 'none'}] (+${transferredNotes} notes) into ${targetCoreId} and retired fork ${input.forkMemberId}`,
      };
    });
  }

  async recordTeamDreamOutcome(
    a: Audit,
    teamId: string,
    outcome: {
      mode: 'skipped_clean' | 'completed';
      projectId: string;
      attemptId?: string | null;
      summary?: string;
      dreamMode?: 'project_dream' | 'global_org_dream';
      coreBaseline?: number;
    },
  ): Promise<TeamPlaybookView> {
    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `team_playbook:${teamId}`);
      await this.ensureTeamPlaybookTx(c, a, teamId);
      const isGlobal = outcome.mode === 'completed' && outcome.dreamMode === 'global_org_dream';
      let nextCoreBaseline: number | null = null;
      if (isGlobal) {
        if (typeof outcome.coreBaseline === 'number' && Number.isFinite(outcome.coreBaseline)) {
          nextCoreBaseline = Math.max(0, Math.floor(outcome.coreBaseline));
        } else {
          nextCoreBaseline = Number(
            (
              await c.query(
                `SELECT count(*)::int AS n
                 FROM members m
                 JOIN member_profiles mp ON mp.tenant_id=m.tenant_id AND mp.member_id=m.id
                 WHERE m.tenant_id=$1 AND m.team_id=$2 AND m.role='member' AND m.lifecycle='active'
                   AND COALESCE(mp.is_blank_slate, true) = false AND COALESCE(mp.roster_tier, 'core') = 'core'`,
                [a.tenant, teamId],
              )
            ).rows[0]?.n ?? 0,
          );
        }
      }
      const saved =
        outcome.mode === 'skipped_clean'
          ? (
              await c.query(
                `UPDATE team_playbooks
                 SET projects_since_last_dream = projects_since_last_dream + 1,
                     projects_since_last_global_dream = projects_since_last_global_dream + 1,
                     revision = revision + 1, actor_id = $3, correlation_id = $4, updated_at = clock_timestamp()
                 WHERE tenant_id = $1 AND team_id = $2 RETURNING *`,
                [a.tenant, teamId, a.actor, a.correlation],
              )
            ).rows[0]!
          : isGlobal
            ? (
                await c.query(
                  `UPDATE team_playbooks
                   SET projects_since_last_dream = 0,
                       projects_since_last_global_dream = 0,
                       last_global_dream_core_baseline = $6,
                       last_dream_at = clock_timestamp(),
                       last_dream_project_id = $3,
                       revision = revision + 1, actor_id = $4, correlation_id = $5, updated_at = clock_timestamp()
                   WHERE tenant_id = $1 AND team_id = $2 RETURNING *`,
                  [a.tenant, teamId, outcome.projectId, a.actor, a.correlation, nextCoreBaseline ?? 0],
                )
              ).rows[0]!
            : (
                await c.query(
                  `UPDATE team_playbooks
                   SET projects_since_last_dream = 0,
                       projects_since_last_global_dream = projects_since_last_global_dream + 1,
                       last_dream_at = clock_timestamp(),
                       last_dream_project_id = $3,
                       revision = revision + 1, actor_id = $4, correlation_id = $5, updated_at = clock_timestamp()
                   WHERE tenant_id = $1 AND team_id = $2 RETURNING *`,
                  [a.tenant, teamId, outcome.projectId, a.actor, a.correlation],
                )
              ).rows[0]!;
      if (outcome.mode === 'completed') {
        await this.recordDreamLedgerTx(c, a, {
          teamId,
          projectId: outcome.projectId,
          attemptId: outcome.attemptId ?? null,
          action: isGlobal ? 'global_dream_completed' : 'dream_completed',
          summary: (outcome.summary?.trim() || (isGlobal ? '完成全局组织整编' : '完成团队做梦整编')).slice(0, 500),
          details: isGlobal ? { dream_mode: 'global_org_dream', core_baseline: nextCoreBaseline ?? 0 } : { dream_mode: 'project_dream' },
        });
      }
      return this.playbookViewFrom(a.tenant, teamId, saved);
    });
  }

  async syncGlobalDreamCoreBaseline(a: Audit, teamId: string): Promise<number> {
    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `team_playbook:${teamId}`);
      await this.ensureTeamPlaybookTx(c, a, teamId);
      const count = Number(
        (
          await c.query(
            `SELECT count(*)::int AS n
             FROM members m
             JOIN member_profiles mp ON mp.tenant_id=m.tenant_id AND mp.member_id=m.id
             WHERE m.tenant_id=$1 AND m.team_id=$2 AND m.role='member' AND m.lifecycle='active'
               AND COALESCE(mp.is_blank_slate, true) = false AND COALESCE(mp.roster_tier, 'core') = 'core'`,
            [a.tenant, teamId],
          )
        ).rows[0]?.n ?? 0,
      );
      await c.query(
        `UPDATE team_playbooks
         SET last_global_dream_core_baseline = $3,
             revision = revision + 1, actor_id = $4, correlation_id = $5, updated_at = clock_timestamp()
         WHERE tenant_id = $1 AND team_id = $2`,
        [a.tenant, teamId, count, a.actor, a.correlation],
      );
      return count;
    });
  }

  async listTeamDreamLedger(tenant: string, teamId: string, limit = 20): Promise<TeamDreamLedgerEntry[]> {
    const rows = (
      await this.db.query(
        'SELECT * FROM team_dream_ledger WHERE tenant_id=$1 AND team_id=$2 ORDER BY created_at DESC, id DESC LIMIT $3',
        [tenant, teamId, Math.min(Math.max(limit, 1), 100)],
      )
    ).rows;
    return rows.map(row => ({
      id: String(row.id),
      team_id: String(row.team_id),
      project_id: (row.project_id as string | null) ?? null,
      attempt_id: (row.attempt_id as string | null) ?? null,
      action: String(row.action),
      target_member_id: (row.target_member_id as string | null) ?? null,
      summary: String(row.summary),
      details: ((row.details ?? {}) as Record<string, unknown>),
      actor_id: String(row.actor_id),
      created_at: iso(row.created_at),
    }));
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Worker Working Notes (`member_notes` — dual-track knowledge alongside SKILL.md)
  // ───────────────────────────────────────────────────────────────────────────

  private noteViewFrom(row: DbRow): MemberNoteView {
    return {
      id: String(row.id),
      member_id: String(row.member_id),
      topic: String(row.topic),
      content: String(row.content),
      tags: Array.isArray(row.tags) ? row.tags.map(String) : [],
      status: (row.status as MemberNoteView['status']) ?? 'active',
      promoted_skill_slug: (row.promoted_skill_slug as string | null) ?? null,
      hit_count: Number(row.hit_count ?? 0),
      verified_project_ids: Array.isArray(row.verified_project_ids) ? row.verified_project_ids.map(String) : [],
      source_project_id: (row.source_project_id as string | null) ?? null,
      source_workitem_id: (row.source_workitem_id as string | null) ?? null,
      source_attempt_id: (row.source_attempt_id as string | null) ?? null,
      last_hit_at: row.last_hit_at ? iso(row.last_hit_at) : null,
      revision: Number(row.revision ?? 1),
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
    };
  }

  private async transferActiveNotesTx(
    c: PoolClient,
    a: Audit,
    sourceMemberId: string,
    targetMemberId: string,
  ): Promise<number> {
    if (sourceMemberId === targetMemberId) return 0;
    const sourceNotes = (
      await c.query(
        "SELECT * FROM member_notes WHERE tenant_id=$1 AND member_id=$2 AND status='active' ORDER BY hit_count DESC, updated_at DESC",
        [a.tenant, sourceMemberId],
      )
    ).rows;
    if (sourceNotes.length === 0) return 0;

    const targetNotes = (
      await c.query("SELECT id, topic FROM member_notes WHERE tenant_id=$1 AND member_id=$2 AND status='active'", [
        a.tenant,
        targetMemberId,
      ])
    ).rows;
    const existingTopics = new Set(targetNotes.map(r => String(r.topic).trim().toLowerCase()));
    let remainingSlots = Math.max(0, MAX_ACTIVE_NOTES_PER_MEMBER - targetNotes.length);
    let transferred = 0;

    for (const row of sourceNotes) {
      if (remainingSlots <= 0) break;
      const normTopic = String(row.topic).trim().toLowerCase();
      if (existingTopics.has(normTopic)) continue;
      existingTopics.add(normTopic);
      await c.query(
        `INSERT INTO member_notes(tenant_id, id, member_id, topic, content, tags, status, hit_count, verified_project_ids, source_project_id, source_workitem_id, source_attempt_id, last_hit_at, actor_id, correlation_id)
         VALUES($1, $2, $3, $4, $5, $6, 'active', $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          a.tenant,
          id(),
          targetMemberId,
          row.topic,
          row.content,
          row.tags,
          Number(row.hit_count ?? 0),
          row.verified_project_ids ?? [],
          row.source_project_id ?? null,
          row.source_workitem_id ?? null,
          row.source_attempt_id ?? null,
          row.last_hit_at ?? null,
          a.actor,
          a.correlation,
        ],
      );
      transferred += 1;
      remainingSlots -= 1;
    }
    return transferred;
  }

  async listMemberNotes(
    tenant: string,
    memberId: string,
    opts?: { status?: 'active' | 'promoted' | 'archived' | 'all'; limit?: number },
  ): Promise<MemberNoteView[]> {
    const status = opts?.status ?? 'active';
    const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200);
    const ownRows = (
      status === 'all'
        ? await this.db.query(
            'SELECT * FROM member_notes WHERE tenant_id=$1 AND member_id=$2 ORDER BY updated_at DESC, id DESC LIMIT $3',
            [tenant, memberId, limit],
          )
        : await this.db.query(
            'SELECT * FROM member_notes WHERE tenant_id=$1 AND member_id=$2 AND status=$3 ORDER BY hit_count DESC, updated_at DESC, id DESC LIMIT $4',
            [tenant, memberId, status, limit],
          )
    ).rows;
    const ownNotes = ownRows.map(r => this.noteViewFrom(r));

    if (status === 'active' || status === 'all') {
      const parentRow = (
        await this.db.query(
          `SELECT m.parent_member_id FROM members m
           JOIN member_profiles mp ON mp.tenant_id=m.tenant_id AND mp.member_id=m.id
           WHERE m.tenant_id=$1 AND m.id=$2 AND m.lifecycle='active' AND mp.roster_tier='ephemeral_fork' AND m.parent_member_id IS NOT NULL`,
          [tenant, memberId],
        )
      ).rows[0];
      const parentId = typeof parentRow?.parent_member_id === 'string' ? parentRow.parent_member_id : null;
      if (parentId) {
        const parentRows = (
          await this.db.query(
            "SELECT * FROM member_notes WHERE tenant_id=$1 AND member_id=$2 AND status='active' ORDER BY hit_count DESC, updated_at DESC LIMIT $3",
            [tenant, parentId, limit],
          )
        ).rows;
        const ownTopics = new Set(ownNotes.map(n => n.topic.trim().toLowerCase()));
        for (const pr of parentRows) {
          const note = this.noteViewFrom(pr);
          if (!ownTopics.has(note.topic.trim().toLowerCase())) {
            ownNotes.push(note);
          }
        }
      }
    }
    return ownNotes.slice(0, limit);
  }

  async listMemberNotesByMemberIds(
    tenant: string,
    memberIds: readonly string[],
    opts?: { status?: 'active' | 'all' },
  ): Promise<Map<string, MemberNoteView[]>> {
    const uniqueIds = [...new Set(memberIds.filter(Boolean))];
    const out = new Map<string, MemberNoteView[]>();
    if (uniqueIds.length === 0) return out;
    const status = opts?.status ?? 'active';
    const rows = (
      status === 'all'
        ? await this.db.query(
            'SELECT * FROM member_notes WHERE tenant_id=$1 AND member_id=ANY($2::text[]) ORDER BY member_id ASC, hit_count DESC, updated_at DESC',
            [tenant, uniqueIds],
          )
        : await this.db.query(
            "SELECT * FROM member_notes WHERE tenant_id=$1 AND member_id=ANY($2::text[]) AND status='active' ORDER BY member_id ASC, hit_count DESC, updated_at DESC",
            [tenant, uniqueIds],
          )
    ).rows;
    for (const r of rows) {
      const mid = String(r.member_id);
      let list = out.get(mid);
      if (!list) {
        list = [];
        out.set(mid, list);
      }
      list.push(this.noteViewFrom(r));
    }
    return out;
  }

  async searchMemberNotes(
    a: Audit,
    memberId: string,
    input: { noteId?: string; query?: string; tags?: readonly string[]; limit?: number; recordHits?: boolean; projectId?: string | null },
  ): Promise<MemberNoteView[]> {
    const allActive = await this.listMemberNotes(a.tenant, memberId, { status: 'active', limit: 200 });
    const cleanNoteId = (input.noteId ?? '').trim().toLowerCase();
    const queryText = (input.query ?? '').trim().toLowerCase();
    const tokens = queryText ? queryText.split(/[\s,，;；/]+/).filter(Boolean) : [];
    const filterTags = new Set((input.tags ?? []).map(t => t.trim().toLowerCase()).filter(Boolean));
    const limit = Math.min(Math.max(input.limit ?? 8, 1), 20);

    let hits: MemberNoteView[];
    if (cleanNoteId) {
      const exact = allActive.filter(n => n.id.toLowerCase() === cleanNoteId);
      hits = (exact.length > 0 ? exact : allActive.filter(n => n.id.toLowerCase().startsWith(cleanNoteId))).slice(0, limit);
    } else {
      const scored = allActive
        .map(note => {
          const topicLower = note.topic.toLowerCase();
          const contentLower = note.content.toLowerCase();
          const noteTagsLower = note.tags.map(t => t.toLowerCase());
          if (filterTags.size > 0) {
            const matchesTag = noteTagsLower.some(t => filterTags.has(t));
            if (!matchesTag) return null;
          }
          let score = 0;
          if (tokens.length === 0) {
            score = 1 + note.hit_count * 0.1;
          } else {
            if (topicLower.includes(queryText)) score += 6;
            if (contentLower.includes(queryText)) score += 3;
            for (const tok of tokens) {
              if (topicLower.includes(tok)) score += 3;
              if (noteTagsLower.some(t => t.includes(tok))) score += 2.5;
              if (contentLower.includes(tok)) score += 1;
            }
            if (score === 0) return null;
          }
          return { note, score };
        })
        .filter((x): x is { note: MemberNoteView; score: number } => Boolean(x))
        .sort((x, y) => y.score - x.score || y.note.hit_count - x.note.hit_count || y.note.updated_at.localeCompare(x.note.updated_at))
        .slice(0, limit);
      hits = scored.map(s => s.note);
    }

    const shouldRecord = input.recordHits !== false && (Boolean(cleanNoteId) || tokens.length > 0 || filterTags.size > 0) && hits.length > 0;
    if (shouldRecord) {
      const ownHitIds = hits.filter(n => n.member_id === memberId).map(n => n.id);
      if (ownHitIds.length > 0) {
        const projectId = input.projectId?.trim() || null;
        await this.db.query(
          `UPDATE member_notes
           SET hit_count = hit_count + 1,
               last_hit_at = clock_timestamp(),
               verified_project_ids = CASE
                 WHEN $3::text IS NOT NULL AND NOT ($3::text = ANY(verified_project_ids))
                 THEN array_append(verified_project_ids, $3::text)
                 ELSE verified_project_ids
               END
           WHERE tenant_id=$1 AND member_id=$2 AND id=ANY($4::text[])`,
          [a.tenant, memberId, projectId, ownHitIds],
        );
        return hits.map(n =>
          n.member_id === memberId
            ? {
                ...n,
                hit_count: n.hit_count + 1,
                verified_project_ids:
                  projectId && !n.verified_project_ids.includes(projectId)
                    ? [...n.verified_project_ids, projectId]
                    : n.verified_project_ids,
              }
            : n,
        );
      }
    }
    return hits;
  }

  async manageNote(
    a: Audit,
    memberId: string,
    input: NoteManageInput,
    provenance: SkillProvenance = {},
  ): Promise<NoteManageResult> {
    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `persona:${memberId}`);
      const member = (await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, memberId])).rows[0];
      if (!member) throw new DomainError('member_not_found');
      await ensureMemberProfileTx(c, a, { memberId, role: member.role as 'leader' | 'member' });

      if (input.action === 'add') {
        const topic = input.topic.trim();
        const content = input.content.trim();
        requireRule(topic.length > 0 && topic.length <= NOTE_TOPIC_MAX_CHARS, 'note_topic_length_invalid');
        requireRule(content.length > 0 && content.length <= NOTE_CONTENT_MAX_CHARS, 'note_content_length_invalid');
        scanHermesContent(topic);
        scanHermesContent(content);
        const tags = [...new Set((input.tags ?? []).map(t => t.trim()).filter(Boolean))].slice(0, 12);

        const activeCount = Number(
          (await c.query("SELECT count(*)::int AS n FROM member_notes WHERE tenant_id=$1 AND member_id=$2 AND status='active'", [a.tenant, memberId])).rows[0]?.n ?? 0,
        );
        if (activeCount >= MAX_ACTIVE_NOTES_PER_MEMBER) {
          throw new DomainError(
            'note_slot_limit_reached',
            `Active working notes limit reached (${activeCount}/${MAX_ACTIVE_NOTES_PER_MEMBER}). Archive, delete, or promote mature notes into a SKILL.md first.`,
          );
        }

        const verifiedProjects = provenance.projectId ? [provenance.projectId] : [];
        const saved = (
          await c.query(
            `INSERT INTO member_notes(tenant_id, id, member_id, topic, content, tags, status, verified_project_ids, source_project_id, source_workitem_id, source_attempt_id, actor_id, correlation_id)
             VALUES($1, $2, $3, $4, $5, $6, 'active', $7, $8, $9, $10, $11, $12) RETURNING *`,
            [
              a.tenant,
              id(),
              memberId,
              topic,
              content,
              tags,
              verifiedProjects,
              provenance.projectId ?? null,
              provenance.workitemId ?? null,
              provenance.attemptId ?? null,
              a.actor,
              a.correlation,
            ],
          )
        ).rows[0]!;
        return {
          ok: true,
          action: 'add',
          note: this.noteViewFrom(saved),
          message: `Recorded working note "${topic}"`,
        };
      }

      const cleanNoteId = input.note_id.trim();
      requireRule(cleanNoteId.length > 0, 'note_not_found');
      let existing = (
        await c.query('SELECT * FROM member_notes WHERE tenant_id=$1 AND member_id=$2 AND id=$3 FOR UPDATE', [
          a.tenant,
          memberId,
          cleanNoteId,
        ])
      ).rows[0];
      if (!existing && cleanNoteId.length >= 4) {
        const prefixMatches = (
          await c.query(
            `SELECT * FROM member_notes
             WHERE tenant_id=$1 AND member_id=$2 AND left(lower(id), length($3)) = lower($3)
             ORDER BY CASE WHEN status='active' THEN 0 ELSE 1 END, updated_at DESC
             LIMIT 2
             FOR UPDATE`,
            [a.tenant, memberId, cleanNoteId],
          )
        ).rows;
        if (prefixMatches.length === 1) {
          existing = prefixMatches[0];
        } else if (prefixMatches.length > 1) {
          const activeMatches = prefixMatches.filter(r => String(r.status) === 'active');
          if (activeMatches.length === 1) {
            existing = activeMatches[0];
          } else {
            throw new DomainError(
              'note_id_ambiguous',
              `Short note_id prefix "${cleanNoteId}" matched multiple notes; please pass the full note UUID.`,
            );
          }
        }
      }
      if (!existing) throw new DomainError('note_not_found');
      const resolvedNoteId = String(existing.id);

      if (input.action === 'delete') {
        await c.query('DELETE FROM member_notes WHERE tenant_id=$1 AND id=$2', [a.tenant, resolvedNoteId]);
        return {
          ok: true,
          action: 'delete',
          message: `Deleted working note ${resolvedNoteId}`,
        };
      }

      if (input.action === 'archive') {
        const saved = (
          await c.query(
            `UPDATE member_notes
             SET status='archived', revision=revision+1, actor_id=$3, correlation_id=$4, updated_at=clock_timestamp()
             WHERE tenant_id=$1 AND id=$2 RETURNING *`,
            [a.tenant, resolvedNoteId, a.actor, a.correlation],
          )
        ).rows[0]!;
        return {
          ok: true,
          action: 'archive',
          note: this.noteViewFrom(saved),
          message: `Archived working note "${String(saved.topic)}"`,
        };
      }

      if (input.action === 'mark_verified') {
        const projectId = (input.project_id ?? provenance.projectId ?? '').trim();
        requireRule(projectId.length > 0, 'note_verify_project_required');
        const saved = (
          await c.query(
            `UPDATE member_notes
             SET hit_count = hit_count + 1,
                 last_hit_at = clock_timestamp(),
                 verified_project_ids = CASE
                   WHEN NOT ($3::text = ANY(verified_project_ids)) THEN array_append(verified_project_ids, $3::text)
                   ELSE verified_project_ids
                 END,
                 revision = revision + 1, actor_id = $4, correlation_id = $5, updated_at = clock_timestamp()
             WHERE tenant_id=$1 AND id=$2 RETURNING *`,
            [a.tenant, resolvedNoteId, projectId, a.actor, a.correlation],
          )
        ).rows[0]!;
        return {
          ok: true,
          action: 'mark_verified',
          note: this.noteViewFrom(saved),
          message: `Verified working note "${String(saved.topic)}" on project ${projectId}`,
        };
      }

      if (input.action === 'update') {
        const nextTopic = input.topic !== undefined ? input.topic.trim() : String(existing.topic);
        let nextContent = input.content !== undefined ? input.content.trim() : String(existing.content);
        if (input.append_content?.trim()) {
          nextContent = `${nextContent}\n\n${input.append_content.trim()}`;
        }
        requireRule(nextTopic.length > 0 && nextTopic.length <= NOTE_TOPIC_MAX_CHARS, 'note_topic_length_invalid');
        requireRule(nextContent.length > 0 && nextContent.length <= NOTE_CONTENT_MAX_CHARS, 'note_content_length_invalid');
        scanHermesContent(nextTopic);
        scanHermesContent(nextContent);
        const nextTags =
          input.tags !== undefined
            ? [...new Set(input.tags.map(t => t.trim()).filter(Boolean))].slice(0, 12)
            : Array.isArray(existing.tags)
              ? existing.tags.map(String)
              : [];
        const projectId = provenance.projectId ?? null;
        const saved = (
          await c.query(
            `UPDATE member_notes
             SET topic=$3, content=$4, tags=$5,
                 verified_project_ids = CASE
                   WHEN $6::text IS NOT NULL AND NOT ($6::text = ANY(verified_project_ids))
                   THEN array_append(verified_project_ids, $6::text)
                   ELSE verified_project_ids
                 END,
                 revision=revision+1, actor_id=$7, correlation_id=$8, updated_at=clock_timestamp()
             WHERE tenant_id=$1 AND id=$2 RETURNING *`,
            [a.tenant, resolvedNoteId, nextTopic, nextContent, nextTags, projectId, a.actor, a.correlation],
          )
        ).rows[0]!;
        return {
          ok: true,
          action: 'update',
          note: this.noteViewFrom(saved),
          message: `Updated working note "${nextTopic}"`,
        };
      }

      // `promote`: elevate working note into a structured SKILL.md atomically
      const slug = normalizeSkillSlug(input.slug ?? input.name);
      const existingSkill = (
        await c.query('SELECT * FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND slug=$3 FOR UPDATE', [
          a.tenant,
          memberId,
          slug,
        ])
      ).rows[0];
      if (existingSkill && existingSkill.status !== 'archived') {
        throw new DomainError('skill_already_exists');
      }
      if (!provenance.byAdmin) {
        const activeSkillCount = Number(
          (await c.query("SELECT count(*)::int AS n FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND status='active'", [a.tenant, memberId])).rows[0]?.n ?? 0,
        );
        if (activeSkillCount >= MAX_ACTIVE_SKILLS_PER_MEMBER) {
          throw new DomainError(
            'skill_slot_limit_reached',
            `Active skill slot limit reached (${activeSkillCount}/${MAX_ACTIVE_SKILLS_PER_MEMBER}). Archive or merge overlapping skills before promoting a note.`,
          );
        }
      }
      const parsed = normalizeSkillMarkdown({
        slug,
        fallbackName: input.name,
        ...(input.description ? { fallbackDescription: input.description } : {}),
        ...(input.category ? { fallbackCategory: input.category } : {}),
        fallbackTags: input.tags ?? (Array.isArray(existing.tags) ? existing.tags.map(String) : []),
        content: input.content,
      });
      const supporting: Record<string, string> = {};
      const digestHash = sha256Skill(parsed.skillMd, supporting);
      const skillId = existingSkill ? String(existingSkill.id) : id();
      const savedSkill = existingSkill
        ? (
            await c.query(
              `UPDATE member_skills
               SET name=$3, description=$4, category=$5, tags=$6, skill_md=$7, supporting_files=$8, status='active',
                   source_project_id=$9, source_workitem_id=$10, source_attempt_id=$11, content_sha256=$12,
                   revision=revision+1, actor_id=$13, correlation_id=$14, updated_at=clock_timestamp()
               WHERE tenant_id=$1 AND id=$2 RETURNING *`,
              [
                a.tenant,
                skillId,
                parsed.name,
                parsed.description,
                parsed.category,
                parsed.tags,
                parsed.skillMd,
                supporting,
                provenance.projectId ?? (existing.source_project_id as string | null) ?? null,
                provenance.workitemId ?? (existing.source_workitem_id as string | null) ?? null,
                provenance.attemptId ?? (existing.source_attempt_id as string | null) ?? null,
                digestHash,
                a.actor,
                a.correlation,
              ],
            )
          ).rows[0]!
        : (
            await c.query(
              `INSERT INTO member_skills(tenant_id, id, member_id, slug, name, description, category, tags, skill_md, supporting_files, status, source_project_id, source_workitem_id, source_attempt_id, content_sha256, actor_id, correlation_id)
               VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', $11, $12, $13, $14, $15, $16) RETURNING *`,
              [
                a.tenant,
                skillId,
                memberId,
                slug,
                parsed.name,
                parsed.description,
                parsed.category,
                parsed.tags,
                parsed.skillMd,
                supporting,
                provenance.projectId ?? (existing.source_project_id as string | null) ?? null,
                provenance.workitemId ?? (existing.source_workitem_id as string | null) ?? null,
                provenance.attemptId ?? (existing.source_attempt_id as string | null) ?? null,
                digestHash,
                a.actor,
                a.correlation,
              ],
            )
          ).rows[0]!;
      await this.recordLedgerTx(c, a, {
        memberId,
        skillId,
        slug,
        action: 'create',
        beforeSha: existingSkill ? String(existingSkill.content_sha256) : null,
        afterSha: digestHash,
        summary: `Promoted working note ${resolvedNoteId} into skill ${slug}: ${parsed.description}`,
        provenance,
      });
      const updatedNote = (
        await c.query(
          `UPDATE member_notes
           SET status='promoted', promoted_skill_slug=$3, revision=revision+1, actor_id=$4, correlation_id=$5, updated_at=clock_timestamp()
           WHERE tenant_id=$1 AND id=$2 RETURNING *`,
          [a.tenant, resolvedNoteId, slug, a.actor, a.correlation],
        )
      ).rows[0]!;
      await this.syncProfileSpecialtiesTx(c, a, memberId, member.role as 'leader' | 'member');
      return {
        ok: true,
        action: 'promote',
        note: this.noteViewFrom(updatedNote),
        promoted_skill: skillDetailFrom(savedSkill),
        message: `Promoted working note "${String(existing.topic)}" into skill ${slug}`,
      };
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Leader Independent Management Lessons (`leader_management_lessons`)
  // ───────────────────────────────────────────────────────────────────────────

  private leaderLessonViewFrom(row: DbRow): LeaderLessonView {
    return {
      id: String(row.id),
      team_id: String(row.team_id),
      category: (row.category as LeaderLessonCategory) ?? 'general',
      lesson: String(row.lesson),
      source_project_id: (row.source_project_id as string | null) ?? null,
      source_attempt_id: (row.source_attempt_id as string | null) ?? null,
      status: (row.status as 'active' | 'archived') ?? 'active',
      revision: Number(row.revision ?? 1),
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
    };
  }

  async listLeaderLessons(
    tenant: string,
    teamId: string,
    opts?: { includeArchived?: boolean; limit?: number },
  ): Promise<LeaderLessonView[]> {
    const limit = Math.min(Math.max(opts?.limit ?? MAX_ACTIVE_LEADER_LESSONS, 1), 100);
    const rows = (
      opts?.includeArchived
        ? await this.db.query(
            'SELECT * FROM leader_management_lessons WHERE tenant_id=$1 AND team_id=$2 ORDER BY updated_at DESC, id DESC LIMIT $3',
            [tenant, teamId, limit],
          )
        : await this.db.query(
            "SELECT * FROM leader_management_lessons WHERE tenant_id=$1 AND team_id=$2 AND status='active' ORDER BY updated_at DESC, id DESC LIMIT $3",
            [tenant, teamId, limit],
          )
    ).rows;
    return rows.map(r => this.leaderLessonViewFrom(r));
  }

  async manageLeaderLessons(
    a: Audit,
    input: {
      teamId: string;
      operations: readonly LeaderLessonManageOperation[];
      projectId?: string | null;
      attemptId?: string | null;
    },
  ): Promise<LeaderLessonManageResult> {
    requireRule(input.operations.length > 0, 'leader_lesson_operations_empty');
    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `leader_lessons:${input.teamId}`);
      const team = (await c.query('SELECT id FROM teams WHERE tenant_id=$1 AND id=$2', [a.tenant, input.teamId])).rows[0];
      if (!team) throw new DomainError('team_not_found');

      let changed = 0;
      const validCategories = new Set<LeaderLessonCategory>(['decomposition', 'staffing', 'expectation', 'review', 'efficiency', 'general']);
      const summaries: string[] = [];

      for (const op of input.operations) {
        if (op.action === 'add') {
          const text = op.lesson.trim();
          requireRule(text.length > 0 && text.length <= LEADER_LESSON_MAX_CHARS, 'leader_lesson_length_invalid');
          scanHermesContent(text);
          const category: LeaderLessonCategory = op.category && validCategories.has(op.category) ? op.category : 'general';
          const dup = (
            await c.query(
              "SELECT id FROM leader_management_lessons WHERE tenant_id=$1 AND team_id=$2 AND status='active' AND lesson=$3 LIMIT 1",
              [a.tenant, input.teamId, text],
            )
          ).rows[0];
          if (dup) continue;
          const activeCount = Number(
            (await c.query("SELECT count(*)::int AS n FROM leader_management_lessons WHERE tenant_id=$1 AND team_id=$2 AND status='active'", [a.tenant, input.teamId])).rows[0]?.n ?? 0,
          );
          if (activeCount >= MAX_ACTIVE_LEADER_LESSONS) {
            throw new DomainError(
              'leader_lessons_limit_reached',
              `Active leader management lessons reached (${activeCount}/${MAX_ACTIVE_LEADER_LESSONS}). Archive outdated lessons before adding new ones.`,
            );
          }
          await c.query(
            `INSERT INTO leader_management_lessons(tenant_id, id, team_id, category, lesson, source_project_id, source_attempt_id, status, actor_id, correlation_id)
             VALUES($1, $2, $3, $4, $5, $6, $7, 'active', $8, $9)`,
            [a.tenant, id(), input.teamId, category, text, input.projectId ?? null, input.attemptId ?? null, a.actor, a.correlation],
          );
          changed += 1;
          summaries.push(`+[${category}] ${text.slice(0, 60)}`);
        } else if (op.action === 'update') {
          const text = op.lesson.trim();
          requireRule(text.length > 0 && text.length <= LEADER_LESSON_MAX_CHARS, 'leader_lesson_length_invalid');
          scanHermesContent(text);
          const current = (
            await c.query('SELECT * FROM leader_management_lessons WHERE tenant_id=$1 AND team_id=$2 AND id=$3 FOR UPDATE', [
              a.tenant,
              input.teamId,
              op.lesson_id,
            ])
          ).rows[0];
          if (!current) throw new DomainError('leader_lesson_not_found');
          const category: LeaderLessonCategory =
            op.category && validCategories.has(op.category) ? op.category : (current.category as LeaderLessonCategory);
          await c.query(
            `UPDATE leader_management_lessons
             SET category=$3, lesson=$4, source_project_id=COALESCE($5, source_project_id), source_attempt_id=COALESCE($6, source_attempt_id),
                 revision=revision+1, actor_id=$7, correlation_id=$8, updated_at=clock_timestamp()
             WHERE tenant_id=$1 AND id=$2`,
            [a.tenant, op.lesson_id, category, text, input.projectId ?? null, input.attemptId ?? null, a.actor, a.correlation],
          );
          changed += 1;
          summaries.push(`~[${category}] ${text.slice(0, 60)}`);
        } else if (op.action === 'archive') {
          const res = await c.query(
            `UPDATE leader_management_lessons
             SET status='archived', revision=revision+1, actor_id=$4, correlation_id=$5, updated_at=clock_timestamp()
             WHERE tenant_id=$1 AND team_id=$2 AND id=$3 AND status='active' RETURNING id`,
            [a.tenant, input.teamId, op.lesson_id, a.actor, a.correlation],
          );
          if (res.rowCount && res.rowCount > 0) {
            changed += 1;
            summaries.push(`-archived ${op.lesson_id.slice(0, 8)}`);
          }
        }
      }

      if (changed > 0) {
        await this.recordDreamLedgerTx(c, a, {
          teamId: input.teamId,
          projectId: input.projectId ?? null,
          attemptId: input.attemptId ?? null,
          action: 'leader_lesson_update',
          summary: `更新 Leader 管理经验（${changed} 条）：${summaries.join('；').slice(0, 360)}`,
          details: { changed },
        });
      }

      const activeRows = (
        await c.query(
          "SELECT * FROM leader_management_lessons WHERE tenant_id=$1 AND team_id=$2 AND status='active' ORDER BY updated_at DESC, id DESC LIMIT $3",
          [a.tenant, input.teamId, MAX_ACTIVE_LEADER_LESSONS],
        )
      ).rows;
      return {
        ok: true,
        lessons: activeRows.map(r => this.leaderLessonViewFrom(r)),
        changed,
        message: changed > 0 ? `Updated ${changed} leader management lesson(s)` : 'No changes applied',
      };
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Pure Member Dossier (Planning-time staffing inspection — ZERO runtime metrics)
  // ───────────────────────────────────────────────────────────────────────────

  async getMemberDossier(tenant: string, teamId: string, memberId: string): Promise<MemberDossierView> {
    const persona = await this.getPersona(tenant, memberId);
    requireRule(persona.team_id === teamId, 'member_cross_team_forbidden');

    const activeNotes = await this.listMemberNotes(tenant, memberId, { status: 'active', limit: 20 });

    // Qualitative recent work directions ONLY (no counts, pass rates, latency, or rework metrics).
    const recentRows = (
      await this.db.query(
        `SELECT DISTINCT ON (b.project_id, b.workitem_id)
                b.project_id, b.workitem_id, b.created_at, p.data AS project_data
         FROM bindings b
         JOIN project_projections p ON p.tenant_id=b.tenant_id AND p.id=b.project_id
         WHERE b.tenant_id=$1 AND b.member_id=$2 AND p.team_id=$3
           AND b.role='member'
           AND b.workitem_id NOT LIKE '__reflect__:%'
           AND b.workitem_id NOT LIKE '__fail_reflect__:%'
           AND b.workitem_id NOT LIKE '__merge__:%'
           AND b.workitem_id NOT LIKE '__reflection__:%'
           AND b.workitem_id NOT LIKE '__team_dream__%'
           AND b.workitem_id NOT LIKE '__leader_%'
           AND b.workitem_id NOT LIKE '__review__%'
         ORDER BY b.project_id, b.workitem_id, b.created_at DESC
         LIMIT 12`,
        [tenant, memberId, teamId],
      )
    ).rows;

    const directions: { project_id: string; workitem_title: string; role_expectation: string | null; _ts: number }[] = [];
    for (const r of recentRows) {
      const workitemId = String(r.workitem_id ?? '');
      const projectData = (r.project_data && typeof r.project_data === 'object' ? r.project_data : {}) as {
        workitems?: { id?: string; title?: string; meta?: { role_expectation?: string } }[];
      };
      const wi = (projectData.workitems ?? []).find(w => w.id === workitemId);
      const title = wi?.title?.trim() || workitemId;
      const expectation = typeof wi?.meta?.role_expectation === 'string' && wi.meta.role_expectation.trim()
        ? wi.meta.role_expectation.trim()
        : null;
      directions.push({
        project_id: String(r.project_id),
        workitem_title: title,
        role_expectation: expectation,
        _ts: new Date(String(r.created_at)).getTime(),
      });
    }
    directions.sort((x, y) => y._ts - x._ts);

    const isCoreSpecialist = persona.role === 'member' && !persona.is_blank_slate && persona.roster_tier === 'core';
    return {
      member_id: persona.member_id,
      display_name: persona.display_name,
      roster_tier: persona.roster_tier,
      // Leader-visible tier ONLY — intentionally omits `rank_level` / `rank_sublevel`.
      rank_tier: isCoreSpecialist ? persona.rank_tier : null,
      rank_tier_label: isCoreSpecialist ? formatRankTierLabel(persona.rank_level) : null,
      is_blank_slate: persona.is_blank_slate,
      bio: persona.bio,
      specialty_tags: persona.specialty_tags,
      probation_started_at: persona.probation_started_at,
      skills: persona.skills
        .filter(s => s.status === 'active')
        .map(s => ({
          slug: s.slug,
          name: s.name,
          description: s.description,
          category: s.category,
          tags: s.tags,
          supporting_file_paths: s.supporting_file_paths,
        })),
      note_topics: activeNotes.slice(0, 12).map(n => ({
        topic: n.topic,
        tags: n.tags,
      })),
      recent_project_directions: directions.slice(0, 6).map(({ project_id, workitem_title, role_expectation }) => ({
        project_id,
        workitem_title,
        role_expectation,
      })),
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Natural 4-Tier Roster Governance & Reserve Pool Replenishment
  // ───────────────────────────────────────────────────────────────────────────

  async replenishReservePool(
    a: Audit,
    teamId: string,
    opts?: { minReserve?: number; maxCreate?: number; runnerConfig?: MemberRunnerConfig },
  ): Promise<{ created_member_ids: string[]; current_reserve_count: number }> {
    const minReserve = Math.min(Math.max(opts?.minReserve ?? 1, 0), 5);
    const maxCreate = Math.min(Math.max(opts?.maxCreate ?? 3, 1), 5);
    if (minReserve === 0) return { created_member_ids: [], current_reserve_count: 0 };

    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `team_roster:${teamId}`);
      const team = (await c.query('SELECT id FROM teams WHERE tenant_id=$1 AND id=$2', [a.tenant, teamId])).rows[0];
      if (!team) throw new DomainError('team_not_found');

      const reserveCount = Number(
        (
          await c.query(
            `SELECT count(*)::int AS n FROM members m
             JOIN member_profiles mp ON mp.tenant_id=m.tenant_id AND mp.member_id=m.id
             WHERE m.tenant_id=$1 AND m.team_id=$2 AND m.role='member' AND m.lifecycle='active'
               AND (mp.roster_tier='reserve' OR (mp.is_blank_slate=true AND mp.roster_tier<>'ephemeral_fork'))`,
            [a.tenant, teamId],
          )
        ).rows[0]?.n ?? 0,
      );
      if (reserveCount >= minReserve) {
        return { created_member_ids: [], current_reserve_count: reserveCount };
      }

      const toCreate = Math.min(minReserve - reserveCount, maxCreate);
      const createdIds: string[] = [];

      for (let i = 0; i < toCreate; i++) {
        const newMemberId = id();
        await c.query(
          "INSERT INTO members(tenant_id, id, team_id, role, actor_id, correlation_id) VALUES($1, $2, $3, 'member', $4, $5)",
          [a.tenant, newMemberId, teamId, a.actor, a.correlation],
        );
        await ensureMemberProfileTx(c, a, {
          memberId: newMemberId,
          role: 'member',
          teamId,
          bio: '',
          specialtyTags: [],
          isBlankSlate: true,
          rosterTier: 'reserve',
        });
        if (opts?.runnerConfig && Object.keys(opts.runnerConfig).length > 0) {
          await c.query(
            'UPDATE member_profiles SET runner_config=$3, updated_at=clock_timestamp() WHERE tenant_id=$1 AND member_id=$2',
            [a.tenant, newMemberId, opts.runnerConfig],
          );
        }
        createdIds.push(newMemberId);
      }
      return { created_member_ids: createdIds, current_reserve_count: reserveCount + createdIds.length };
    });
  }

  async manageTeamRoster(a: Audit, input: ManageTeamRosterInput): Promise<ManageTeamRosterResult> {
    const cleanReason = input.reason.trim();
    requireRule(cleanReason.length > 0, 'roster_action_reason_required');

    if (input.action === 'replenish_reserve') {
      const wantAdd = Math.min(Math.max(input.count ?? 1, 1), 3);
      return this.db.transaction(async c => {
        await lockScope(c, a.tenant, `team_roster:${input.teamId}`);
        const team = (await c.query('SELECT id FROM teams WHERE tenant_id=$1 AND id=$2', [a.tenant, input.teamId])).rows[0];
        if (!team) throw new DomainError('team_not_found');
        // Inherit runner_config (model/extensions) from an existing active team worker if available
        const templateCfg = (
          await c.query(
            `SELECT mp.runner_config FROM members m JOIN member_profiles mp ON mp.tenant_id=m.tenant_id AND mp.member_id=m.id
             WHERE m.tenant_id=$1 AND m.team_id=$2 AND m.role='member' AND m.lifecycle='active'
             ORDER BY m.created_at ASC LIMIT 1`,
            [a.tenant, input.teamId],
          )
        ).rows[0]?.runner_config as Record<string, unknown> | undefined;
        const cleanCfg: Record<string, unknown> = templateCfg && typeof templateCfg === 'object' ? { ...templateCfg } : {};
        delete cleanCfg._fork_base_shas;
        delete cleanCfg._custom_profile;

        const createdIds: string[] = [];
        for (let i = 0; i < wantAdd; i++) {
          const newId = id();
          await c.query(
            "INSERT INTO members(tenant_id, id, team_id, role, actor_id, correlation_id) VALUES($1, $2, $3, 'member', $4, $5)",
            [a.tenant, newId, input.teamId, a.actor, a.correlation],
          );
          await ensureMemberProfileTx(c, a, {
            memberId: newId,
            role: 'member',
            teamId: input.teamId,
            bio: '',
            specialtyTags: [],
            isBlankSlate: true,
            rosterTier: 'reserve',
          });
          if (Object.keys(cleanCfg).length > 0) {
            await c.query('UPDATE member_profiles SET runner_config=$3 WHERE tenant_id=$1 AND member_id=$2', [
              a.tenant,
              newId,
              cleanCfg,
            ]);
          }
          createdIds.push(newId);
        }
        await this.recordDreamLedgerTx(c, a, {
          teamId: input.teamId,
          projectId: input.projectId ?? null,
          attemptId: input.attemptId ?? null,
          action: 'reserve_replenished',
          summary: `补充 ${createdIds.length} 名储备白板成员：${cleanReason.slice(0, 240)}`,
          details: { created_member_ids: createdIds },
        });
        return {
          ok: true,
          action: 'replenish_reserve',
          status: 'replenished',
          created_member_ids: createdIds,
          message: `Replenished ${createdIds.length} reserve blank-slate member(s)`,
        };
      });
    }

    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `team_roster:${input.teamId}`);
      await lockScope(c, a.tenant, `member:${input.memberId}`);
      await lockScope(c, a.tenant, `persona:${input.memberId}`);

      const member = (await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [a.tenant, input.memberId])).rows[0];
      if (!member) throw new DomainError('member_not_found');
      requireRule(String(member.team_id) === input.teamId, 'dream_cross_team_forbidden');
      requireRule(member.role === 'member', 'leader_roster_immutable');
      await ensureMemberProfileTx(c, a, { memberId: input.memberId, role: 'member' });
      const profile = (
        await c.query('SELECT * FROM member_profiles WHERE tenant_id=$1 AND member_id=$2 FOR UPDATE', [a.tenant, input.memberId])
      ).rows[0]!;
      const currentTier = parseRosterTier(profile.roster_tier, 'core');

      // Gentle reserve-pool transitions: preserve all skills & notes without retiring or forcing an unnatural merge.
      if (input.action === 'move_to_reserve' || input.action === 'promote_to_core') {
        requireRule(member.lifecycle === 'active', 'member_already_retired');
        requireRule(!Boolean(profile.is_blank_slate), 'roster_action_requires_permanent_member');
        requireRule(currentTier !== 'ephemeral_fork', 'roster_action_requires_permanent_member');
        const desiredTier = input.action === 'move_to_reserve' ? 'reserve' : 'core';
        const status = input.action === 'move_to_reserve' ? 'moved_to_reserve' : 'promoted_to_core';
        if (currentTier === desiredTier) {
          return {
            ok: true,
            action: input.action,
            status,
            member_id: input.memberId,
            message: `member already in ${desiredTier}`,
          };
        }
        await c.query(
          `UPDATE member_profiles
           SET roster_tier=$3, revision=revision+1, actor_id=$4, correlation_id=$5, updated_at=clock_timestamp()
           WHERE tenant_id=$1 AND member_id=$2`,
          [a.tenant, input.memberId, desiredTier, a.actor, a.correlation],
        );
        const displayName = String(profile.display_name ?? input.memberId);
        await this.recordDreamLedgerTx(c, a, {
          teamId: input.teamId,
          projectId: input.projectId ?? null,
          attemptId: input.attemptId ?? null,
          action: input.action === 'move_to_reserve' ? 'member_moved_to_reserve' : 'member_promoted_to_core',
          targetMemberId: input.memberId,
          summary:
            input.action === 'move_to_reserve'
              ? `转入储备池（保留全部技能与笔记）：${displayName} — ${cleanReason.slice(0, 220)}`
              : `由储备池回流常驻：${displayName} — ${cleanReason.slice(0, 220)}`,
          details: { member_id: input.memberId, from_tier: currentTier, to_tier: desiredTier, reason: cleanReason.slice(0, 500) },
        });
        return {
          ok: true,
          action: input.action,
          status,
          member_id: input.memberId,
          message: `${displayName} transitioned ${currentTier} -> ${desiredTier} (skills & notes intact)`,
        };
      }

      // `merge_and_retire` path: consolidate overlapping core specialists, transfer skills + notes, archive source skills, retire source.
      if (member.lifecycle === 'retired') {
        return {
          ok: true,
          action: input.action,
          status: 'merged_and_retired',
          member_id: input.memberId,
          message: 'member already retired',
        };
      }
      requireRule(currentTier === 'core', 'roster_action_requires_permanent_member');

      const openBindings = Number(
        (await c.query("SELECT count(*)::int AS open FROM bindings WHERE tenant_id=$1 AND member_id=$2 AND state<>'released'", [a.tenant, input.memberId])).rows[0]?.open ?? 0,
      );
      if (openBindings > 0) {
        return {
          ok: false,
          action: input.action,
          status: 'deferred_busy',
          member_id: input.memberId,
          message: 'member_currently_occupied',
        };
      }

      const activeWorkerCount = Number(
        (await c.query("SELECT count(*)::int AS n FROM members WHERE tenant_id=$1 AND team_id=$2 AND role='member' AND lifecycle='active'", [a.tenant, input.teamId])).rows[0]?.n ?? 0,
      );
      requireRule(activeWorkerCount > 1, 'cannot_retire_last_active_worker');

      requireRule(input.action === 'merge_and_retire', 'roster_action_invalid');
      const targetMemberId = input.targetMemberId.trim();
      requireRule(Boolean(targetMemberId && targetMemberId !== input.memberId), 'roster_merge_target_required');

      const mergedSlugs: string[] = [];
      let transferredNotes = 0;

      await lockScope(c, a.tenant, `persona:${targetMemberId}`);
      const target = (
        await c.query(
          `SELECT m.id FROM members m JOIN member_profiles p ON p.tenant_id=m.tenant_id AND p.member_id=m.id
           WHERE m.tenant_id=$1 AND m.id=$2 AND m.team_id=$3 AND m.role='member' AND m.lifecycle='active'
             AND p.roster_tier IN ('core', 'probationary')`,
          [a.tenant, targetMemberId, input.teamId],
        )
      ).rows[0];
      requireRule(Boolean(target), 'roster_merge_target_invalid');

      const sourceSkills = (
        await c.query("SELECT * FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND status='active' ORDER BY use_count DESC, updated_at DESC", [
          a.tenant,
          input.memberId,
        ])
      ).rows;
      const targetSkills = (
        await c.query('SELECT slug, status FROM member_skills WHERE tenant_id=$1 AND member_id=$2 FOR UPDATE', [
          a.tenant,
          targetMemberId,
        ])
      ).rows;
      const targetActiveSlugs = new Set(targetSkills.filter(r => r.status === 'active').map(r => String(r.slug)));
      const targetAnySlugs = new Set(targetSkills.map(r => String(r.slug)));
      let slotsLeft = Math.max(0, MAX_ACTIVE_SKILLS_PER_MEMBER - targetActiveSlugs.size);

      for (const sk of sourceSkills) {
        const slug = String(sk.slug);
        if (slotsLeft <= 0 || targetActiveSlugs.has(slug)) continue;
        const skillId = id();
        if (targetAnySlugs.has(slug)) {
          await c.query(
            `UPDATE member_skills
             SET name=$4, description=$5, category=$6, tags=$7, skill_md=$8, supporting_files=$9, status='active',
                 content_sha256=$10, revision=revision+1, actor_id=$11, correlation_id=$12, updated_at=clock_timestamp()
             WHERE tenant_id=$1 AND member_id=$2 AND slug=$3`,
            [a.tenant, targetMemberId, slug, sk.name, sk.description, sk.category, sk.tags, sk.skill_md, sk.supporting_files, sk.content_sha256, a.actor, a.correlation],
          );
        } else {
          await c.query(
            `INSERT INTO member_skills(tenant_id, id, member_id, slug, name, description, category, tags, skill_md, supporting_files, status, pinned, locked, use_count, source_project_id, source_workitem_id, source_attempt_id, content_sha256, actor_id, correlation_id)
             VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', false, false, 0, $11, $12, $13, $14, $15, $16)`,
            [
              a.tenant,
              skillId,
              targetMemberId,
              slug,
              sk.name,
              sk.description,
              sk.category,
              sk.tags,
              sk.skill_md,
              sk.supporting_files,
              sk.source_project_id,
              sk.source_workitem_id,
              sk.source_attempt_id,
              sk.content_sha256,
              a.actor,
              a.correlation,
            ],
          );
          await this.recordLedgerTx(c, a, {
            memberId: targetMemberId,
            skillId,
            slug,
            action: 'dream_merge',
            beforeSha: null,
            afterSha: String(sk.content_sha256),
            summary: `Transferred skill ${slug} from merged member ${input.memberId}`,
            provenance: { projectId: input.projectId ?? null, attemptId: input.attemptId ?? null },
          });
        }
        targetActiveSlugs.add(slug);
        mergedSlugs.push(slug);
        slotsLeft -= 1;
      }
      if (mergedSlugs.length > 0) {
        await this.syncProfileSpecialtiesTx(c, a, targetMemberId, 'member');
      }
      transferredNotes = await this.transferActiveNotesTx(c, a, input.memberId, targetMemberId);

      // Archive the retired source member's active skills AND active working notes so zero orphan active rows remain.
      await c.query(
        `UPDATE member_skills
         SET status='archived', revision=revision+1, actor_id=$3, correlation_id=$4, updated_at=clock_timestamp()
         WHERE tenant_id=$1 AND member_id=$2 AND status='active'`,
        [a.tenant, input.memberId, a.actor, a.correlation],
      );
      await c.query(
        `UPDATE member_notes
         SET status='archived', revision=revision+1, actor_id=$3, correlation_id=$4, updated_at=clock_timestamp()
         WHERE tenant_id=$1 AND member_id=$2 AND status='active'`,
        [a.tenant, input.memberId, a.actor, a.correlation],
      );

      const retireReason = `${input.action}: ${cleanReason}`.slice(0, 500);
      const retiredMember = (
        await c.query(
          "UPDATE members SET lifecycle='retired', retired_at=clock_timestamp(), lifecycle_reason=$3, revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING *",
          [a.tenant, input.memberId, retireReason],
        )
      ).rows[0]!;
      await c.query(
        `INSERT INTO member_lifecycle_events(tenant_id, id, member_id, team_id, kind, from_lifecycle, to_lifecycle, request_id, reason, member_revision, actor_id, correlation_id)
         VALUES($1, $2, $3, $4, 'retired', $5, 'retired', $6, $7, $8, $9, $10)
         ON CONFLICT(tenant_id, member_id, kind, request_id) DO NOTHING`,
        [
          a.tenant,
          id(),
          input.memberId,
          input.teamId,
          member.lifecycle,
          `roster-retire:${input.memberId}`,
          retireReason,
          Number(member.revision),
          a.actor,
          a.correlation,
        ],
      );
      await appendOutbox(c, a, input.memberId, Number(retiredMember.revision), 'MemberRetired', {
        member_id: input.memberId,
        reason: retireReason,
      });

      await this.recordDreamLedgerTx(c, a, {
        teamId: input.teamId,
        projectId: input.projectId ?? null,
        attemptId: input.attemptId ?? null,
        action: 'member_merge_retire',
        targetMemberId: input.memberId,
        summary: `合岗退役 ${String(profile.display_name)}（经验移交至 ${targetMemberId.slice(0, 8)}：技能 ${mergedSlugs.length} 项、笔记 ${transferredNotes} 条）：${cleanReason.slice(0, 200)}`,
        details: { target_member_id: targetMemberId, merged_slugs: mergedSlugs, transferred_notes: transferredNotes },
      });

      return {
        ok: true,
        action: input.action,
        status: 'merged_and_retired',
        member_id: input.memberId,
        target_member_id: targetMemberId,
        merged_slugs: mergedSlugs,
        transferred_notes: transferredNotes,
        message: `Completed merge_and_retire for ${input.memberId} -> ${targetMemberId}`,
      };
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // v2.4 Worker Autonomous Merge Handover & Rank Promotion (`member_merge_groups`)
  // ───────────────────────────────────────────────────────────────────────────

  private mergeGroupFrom(row: DbRow): MergeHandoverGroupRecord {
    return {
      id: String(row.id),
      team_id: String(row.team_id),
      project_id: String(row.project_id),
      dream_attempt_id: String(row.dream_attempt_id),
      target_member_id: String(row.target_member_id),
      source_member_ids: Array.isArray(row.source_member_ids) ? row.source_member_ids.map(String) : [],
      role_expectation: String(row.role_expectation),
      reason: String(row.reason),
      status: String(row.status) as MergeHandoverGroupRecord['status'],
      merge_workitem_id: (row.merge_workitem_id as string | null) ?? null,
      merge_attempt_id: (row.merge_attempt_id as string | null) ?? null,
      target_rank_before: row.target_rank_before !== null && row.target_rank_before !== undefined ? Number(row.target_rank_before) : null,
      target_rank_after: row.target_rank_after !== null && row.target_rank_after !== undefined ? Number(row.target_rank_after) : null,
      error_message: (row.error_message as string | null) ?? null,
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
      completed_at: row.completed_at ? iso(row.completed_at) : null,
    };
  }

  /**
   * Leader initiates a 1..N -> 1 merge handover group during Team Dream.
   * Validates active core specialists, cross-tier merge direction (`rankTier(src) <= rankTier(target)`),
   * and disjointness across any pending/running merge groups on this team.
   * Does NOT retire sources or mutate skills — the retained Worker performs autonomous absorption in `__merge__:<group_id>`.
   */
  async planMergeHandoverGroup(a: Audit, input: PlanMergeHandoverInput): Promise<PlanMergeHandoverResult> {
    const targetMemberId = input.targetMemberId.trim();
    const roleExpectation = input.roleExpectation.trim();
    const cleanReason = input.reason.trim();
    const sourceMemberIds = [...new Set(input.sourceMemberIds.map(s => s.trim()).filter(Boolean))];
    requireRule(targetMemberId.length > 0, 'roster_merge_target_required');
    requireRule(sourceMemberIds.length > 0, 'roster_merge_sources_required');
    requireRule(!sourceMemberIds.includes(targetMemberId), 'roster_merge_self_forbidden');
    requireRule(roleExpectation.length > 0 && roleExpectation.length <= 2000, 'merge_role_expectation_required');
    requireRule(cleanReason.length > 0 && cleanReason.length <= 2000, 'roster_reason_required');

    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `team_roster:${input.teamId}`);
      const allIds = [targetMemberId, ...sourceMemberIds];

      // Disjointness check against any pending/running merge groups on this team
      const activeGroups = (
        await c.query(
          `SELECT id, target_member_id, source_member_ids
           FROM member_merge_groups
           WHERE tenant_id=$1 AND team_id=$2 AND status IN ('pending', 'running')`,
          [a.tenant, input.teamId],
        )
      ).rows;
      const busyInMerge = new Set<string>();
      for (const g of activeGroups) {
        busyInMerge.add(String(g.target_member_id));
        for (const sid of Array.isArray(g.source_member_ids) ? g.source_member_ids.map(String) : []) {
          busyInMerge.add(sid);
        }
      }
      for (const mid of allIds) {
        requireRule(!busyInMerge.has(mid), 'merge_group_member_conflict');
      }

      const memberRows = (
        await c.query(
          `SELECT m.id, m.team_id, m.role, m.lifecycle,
                  COALESCE(mp.display_name, m.id) AS display_name,
                  COALESCE(mp.roster_tier, 'core') AS roster_tier,
                  COALESCE(mp.is_blank_slate, true) AS is_blank_slate,
                  COALESCE(mp.rank_level, 1) AS rank_level
           FROM members m
           LEFT JOIN member_profiles mp ON mp.tenant_id=m.tenant_id AND mp.member_id=m.id
           WHERE m.tenant_id=$1 AND m.id=ANY($2::text[])
           FOR UPDATE OF m`,
          [a.tenant, allIds],
        )
      ).rows;
      const byId = new Map(memberRows.map(r => [String(r.id), r]));

      const targetRow = byId.get(targetMemberId);
      requireRule(Boolean(targetRow), 'roster_merge_target_invalid');
      requireRule(String(targetRow!.team_id) === input.teamId, 'dream_cross_team_forbidden');
      requireRule(targetRow!.role === 'member', 'leader_roster_immutable');
      requireRule(targetRow!.lifecycle === 'active', 'roster_merge_target_invalid');
      requireRule(parseRosterTier(targetRow!.roster_tier, 'core') === 'core' && !Boolean(targetRow!.is_blank_slate), 'roster_merge_target_invalid');

      const targetRankLevel = Math.max(1, Number(targetRow!.rank_level ?? 1) || 1);
      const targetTier = rankTier(targetRankLevel);
      const sourceMeta: { member_id: string; display_name: string; rank_tier_label: string }[] = [];

      for (const sid of sourceMemberIds) {
        const sRow = byId.get(sid);
        requireRule(Boolean(sRow), 'member_not_found');
        requireRule(String(sRow!.team_id) === input.teamId, 'dream_cross_team_forbidden');
        requireRule(sRow!.role === 'member', 'leader_roster_immutable');
        requireRule(sRow!.lifecycle === 'active', 'member_already_retired');
        requireRule(parseRosterTier(sRow!.roster_tier, 'core') === 'core' && !Boolean(sRow!.is_blank_slate), 'roster_action_requires_permanent_member');

        const srcLevel = Math.max(1, Number(sRow!.rank_level ?? 1) || 1);
        const srcTier = rankTier(srcLevel);
        // Hard rank direction rule: within same tier free choice; across tiers ONLY lower tier -> higher tier.
        requireRule(srcTier <= targetTier, 'cross_tier_merge_direction_forbidden');
        sourceMeta.push({
          member_id: sid,
          display_name: String(sRow!.display_name),
          rank_tier_label: formatRankTierLabel(srcLevel),
        });
      }

      const groupId = id();
      const inserted = (
        await c.query(
          `INSERT INTO member_merge_groups(
             tenant_id, id, team_id, project_id, dream_attempt_id,
             target_member_id, source_member_ids, role_expectation, reason,
             status, target_rank_before, actor_id, correlation_id
           )
           VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10, $11, $12)
           RETURNING *`,
          [
            a.tenant,
            groupId,
            input.teamId,
            input.projectId,
            input.dreamAttemptId,
            targetMemberId,
            sourceMemberIds,
            roleExpectation,
            cleanReason,
            targetRankLevel,
            a.actor,
            a.correlation,
          ],
        )
      ).rows[0]!;

      const targetDisplayName = String(targetRow!.display_name);
      const targetTierLabel = formatRankTierLabel(targetRankLevel);
      await this.recordDreamLedgerTx(c, a, {
        teamId: input.teamId,
        projectId: input.projectId,
        attemptId: input.dreamAttemptId,
        action: 'merge_group_planned',
        targetMemberId,
        summary: `规划合岗交接（${sourceMeta.map(s => `${s.display_name}[${s.rank_tier_label}]`).join(' + ')} → ${targetDisplayName}[${targetTierLabel}]）：${cleanReason.slice(0, 220)}`,
        details: {
          group_id: groupId,
          target_member_id: targetMemberId,
          source_member_ids: sourceMemberIds,
          role_expectation: roleExpectation,
        },
      });

      return {
        ok: true,
        group: this.mergeGroupFrom(inserted),
        target_member_id: targetMemberId,
        target_display_name: targetDisplayName,
        target_rank_tier_label: targetTierLabel,
        source_members: sourceMeta,
        message: `Planned merge handover group ${groupId}: [${sourceMeta.map(s => s.display_name).join(', ')}] -> ${targetDisplayName} (${targetTierLabel}). Retained Worker will autonomously absorb experiences after Team Dream completes.`,
      };
    });
  }

  async listMergeHandoverGroups(
    tenant: string,
    filter: { projectId?: string; teamId?: string; statuses?: readonly MergeHandoverGroupRecord['status'][] },
  ): Promise<MergeHandoverGroupRecord[]> {
    const clauses = ['tenant_id=$1'];
    const params: unknown[] = [tenant];
    if (filter.projectId) {
      params.push(filter.projectId);
      clauses.push(`project_id=$${params.length}`);
    }
    if (filter.teamId) {
      params.push(filter.teamId);
      clauses.push(`team_id=$${params.length}`);
    }
    if (filter.statuses && filter.statuses.length > 0) {
      params.push([...filter.statuses]);
      clauses.push(`status=ANY($${params.length}::text[])`);
    }
    const rows = (
      await this.db.query(
        `SELECT * FROM member_merge_groups WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, id ASC`,
        params,
      )
    ).rows;
    return rows.map(r => this.mergeGroupFrom(r));
  }

  /**
   * Builds the complete read-only handover bundle materialized into `handover/` for the retained Worker
   * running `__merge__:<group_id>`. Includes full SKILL.md, all supporting_files, and all active notes of sources.
   */
  async buildMergeHandoverBundle(tenant: string, groupId: string): Promise<MergeHandoverBundle> {
    const groupRow = (
      await this.db.query('SELECT * FROM member_merge_groups WHERE tenant_id=$1 AND id=$2', [tenant, groupId])
    ).rows[0];
    if (!groupRow) throw new DomainError('merge_group_not_found');
    const group = this.mergeGroupFrom(groupRow);
    const targetPersona = await this.getPersona(tenant, group.target_member_id);

    const sources: MergeHandoverSourceBundle[] = [];
    for (const sid of group.source_member_ids) {
      const sp = await this.getPersona(tenant, sid);
      const dossier = await this.getMemberDossier(tenant, group.team_id, sid);
      const skillRows = (
        await this.db.query(
          `SELECT slug, name, description, category, tags, skill_md, supporting_files
           FROM member_skills
           WHERE tenant_id=$1 AND member_id=$2 AND status='active'
           ORDER BY pinned DESC, created_at ASC, slug ASC`,
          [tenant, sid],
        )
      ).rows;
      const noteRows = (
        await this.db.query(
          `SELECT id, topic, content, tags, hit_count, verified_project_ids
           FROM member_notes
           WHERE tenant_id=$1 AND member_id=$2 AND status='active'
           ORDER BY created_at ASC, id ASC`,
          [tenant, sid],
        )
      ).rows;

      sources.push({
        member_id: sp.member_id,
        display_name: sp.display_name,
        rank_tier: sp.rank_tier,
        rank_tier_label: formatRankTierLabel(sp.rank_level),
        bio: sp.bio,
        specialty_tags: sp.specialty_tags,
        recent_projects: dossier.recent_project_directions,
        skills: skillRows.map(r => ({
          slug: String(r.slug),
          name: String(r.name),
          description: String(r.description),
          category: String(r.category ?? 'general'),
          tags: Array.isArray(r.tags) ? r.tags.map(String) : [],
          skill_md: String(r.skill_md ?? ''),
          supporting_files: ((r.supporting_files ?? {}) as Record<string, string>),
        })),
        notes: noteRows.map(r => ({
          id: String(r.id),
          topic: String(r.topic),
          content: String(r.content),
          tags: Array.isArray(r.tags) ? r.tags.map(String) : [],
          hit_count: Number(r.hit_count ?? 0),
          verified_project_ids: Array.isArray(r.verified_project_ids) ? r.verified_project_ids.map(String) : [],
        })),
      });
    }

    return {
      group_id: group.id,
      team_id: group.team_id,
      project_id: group.project_id,
      target_member_id: group.target_member_id,
      target_display_name: targetPersona.display_name,
      role_expectation: group.role_expectation,
      sources,
    };
  }

  /**
   * Atomically settles a successful `__merge__:<group_id>` attempt in one DB transaction:
   *   1. Promote retained target specialist `rank_level = rank_level + 1` (+1 sublevel per merge group).
   *   2. Retire every source specialist in `source_member_ids` (only when they have zero open bindings).
   *   3. Archive ALL active `member_skills` AND ALL active `member_notes` of retired sources (zero orphan active rows).
   */
  async completeMergeHandoverGroup(
    a: Audit,
    input: { groupId: string; mergeAttemptId: string },
  ): Promise<CompleteMergeHandoverResult> {
    return this.db.transaction(async c => {
      const groupRow = (
        await c.query('SELECT * FROM member_merge_groups WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [a.tenant, input.groupId])
      ).rows[0];
      if (!groupRow) throw new DomainError('merge_group_not_found');
      const group = this.mergeGroupFrom(groupRow);

      if (group.status === 'completed') {
        return {
          ok: true,
          status: 'already_completed',
          group_id: group.id,
          target_member_id: group.target_member_id,
          target_rank_before: group.target_rank_before ?? 1,
          target_rank_after: group.target_rank_after ?? (group.target_rank_before ?? 1) + 1,
          retired_source_ids: group.source_member_ids,
          archived_skills_count: 0,
          archived_notes_count: 0,
          message: `Merge handover group ${group.id} already completed`,
        };
      }

      await lockScope(c, a.tenant, `team_roster:${group.team_id}`);
      const lockIds = [...new Set([group.target_member_id, ...group.source_member_ids])].sort();
      for (const mid of lockIds) {
        await lockScope(c, a.tenant, `member:${mid}`);
        await lockScope(c, a.tenant, `persona:${mid}`);
      }

      // Ensure no source member still holds an open binding
      for (const sid of group.source_member_ids) {
        const openBindings = Number(
          (
            await c.query("SELECT count(*)::int AS open FROM bindings WHERE tenant_id=$1 AND member_id=$2 AND state<>'released'", [
              a.tenant,
              sid,
            ])
          ).rows[0]?.open ?? 0,
        );
        if (openBindings > 0) {
          return {
            ok: false,
            status: 'deferred_busy',
            group_id: group.id,
            target_member_id: group.target_member_id,
            target_rank_before: group.target_rank_before ?? 1,
            target_rank_after: group.target_rank_before ?? 1,
            retired_source_ids: [],
            archived_skills_count: 0,
            archived_notes_count: 0,
            message: `Source member ${sid} currently holds ${openBindings} open binding(s)`,
          };
        }
      }

      // 1. Promote target specialist by +1 sublevel (`rank_level + 1`)
      await ensureMemberProfileTx(c, a, { memberId: group.target_member_id, role: 'member' });
      const targetProfile = (
        await c.query('SELECT * FROM member_profiles WHERE tenant_id=$1 AND member_id=$2 FOR UPDATE', [
          a.tenant,
          group.target_member_id,
        ])
      ).rows[0]!;
      const rankBefore = Math.max(1, Number(targetProfile.rank_level ?? 1) || 1);
      const rankAfter = rankBefore + 1;
      await c.query(
        `UPDATE member_profiles
         SET rank_level=$3, revision=revision+1, actor_id=$4, correlation_id=$5, updated_at=clock_timestamp()
         WHERE tenant_id=$1 AND member_id=$2`,
        [a.tenant, group.target_member_id, rankAfter, a.actor, a.correlation],
      );

      // 2. Retire all sources & 3. Archive ALL active source skills AND source notes
      const retiredIds: string[] = [];
      let archivedSkillsTotal = 0;
      let archivedNotesTotal = 0;
      const retireReason = `merge_handover(${group.id}) -> ${group.target_member_id}: ${group.reason}`.slice(0, 500);

      for (const sid of group.source_member_ids) {
        const srcMember = (
          await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [a.tenant, sid])
        ).rows[0];
        if (!srcMember) continue;

        const archSkills = await c.query(
          `UPDATE member_skills
           SET status='archived', revision=revision+1, actor_id=$3, correlation_id=$4, updated_at=clock_timestamp()
           WHERE tenant_id=$1 AND member_id=$2 AND status='active'`,
          [a.tenant, sid, a.actor, a.correlation],
        );
        archivedSkillsTotal += archSkills.rowCount ?? 0;

        const archNotes = await c.query(
          `UPDATE member_notes
           SET status='archived', revision=revision+1, actor_id=$3, correlation_id=$4, updated_at=clock_timestamp()
           WHERE tenant_id=$1 AND member_id=$2 AND status='active'`,
          [a.tenant, sid, a.actor, a.correlation],
        );
        archivedNotesTotal += archNotes.rowCount ?? 0;

        if (srcMember.lifecycle !== 'retired') {
          const retired = (
            await c.query(
              "UPDATE members SET lifecycle='retired', retired_at=clock_timestamp(), lifecycle_reason=$3, revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING *",
              [a.tenant, sid, retireReason],
            )
          ).rows[0]!;
          await c.query(
            `INSERT INTO member_lifecycle_events(tenant_id, id, member_id, team_id, kind, from_lifecycle, to_lifecycle, request_id, reason, member_revision, actor_id, correlation_id)
             VALUES($1, $2, $3, $4, 'retired', $5, 'retired', $6, $7, $8, $9, $10)
             ON CONFLICT(tenant_id, member_id, kind, request_id) DO NOTHING`,
            [
              a.tenant,
              id(),
              sid,
              group.team_id,
              srcMember.lifecycle,
              `merge-handover-retire:${group.id}:${sid}`,
              retireReason,
              Number(srcMember.revision),
              a.actor,
              a.correlation,
            ],
          );
          await appendOutbox(c, a, sid, Number(retired.revision), 'MemberRetired', {
            member_id: sid,
            reason: retireReason,
          });
          retiredIds.push(sid);
        }
      }

      await c.query(
        `UPDATE member_merge_groups
         SET status='completed', merge_attempt_id=$3, target_rank_before=$4, target_rank_after=$5,
             completed_at=clock_timestamp(), updated_at=clock_timestamp()
         WHERE tenant_id=$1 AND id=$2`,
        [a.tenant, group.id, input.mergeAttemptId, rankBefore, rankAfter],
      );

      await this.recordDreamLedgerTx(c, a, {
        teamId: group.team_id,
        projectId: group.project_id,
        attemptId: input.mergeAttemptId,
        action: 'merge_group_completed',
        targetMemberId: group.target_member_id,
        summary: `合岗交接晋升完成：${String(targetProfile.display_name)} 晋升至 ${formatRankCode(rankAfter)}（原 ${formatRankCode(rankBefore)}），退役 ${retiredIds.length} 人（归档技能 ${archivedSkillsTotal} 项、笔记 ${archivedNotesTotal} 条）`,
        details: {
          group_id: group.id,
          target_member_id: group.target_member_id,
          target_rank_before: rankBefore,
          target_rank_after: rankAfter,
          retired_source_ids: retiredIds,
          archived_skills_count: archivedSkillsTotal,
          archived_notes_count: archivedNotesTotal,
        },
      });

      return {
        ok: true,
        status: 'completed',
        group_id: group.id,
        target_member_id: group.target_member_id,
        target_rank_before: rankBefore,
        target_rank_after: rankAfter,
        retired_source_ids: retiredIds,
        archived_skills_count: archivedSkillsTotal,
        archived_notes_count: archivedNotesTotal,
        message: `Completed merge handover group ${group.id}: target promoted ${formatRankCode(rankBefore)} -> ${formatRankCode(rankAfter)}, retired ${retiredIds.length} source(s)`,
      };
    });
  }

  /**
   * Marks a merge handover group failed without retiring any source members or losing any skills/notes.
   */
  async failMergeHandoverGroup(
    a: Audit,
    input: { groupId: string; mergeAttemptId?: string | null; errorMessage: string },
  ): Promise<void> {
    await this.db.transaction(async c => {
      const groupRow = (
        await c.query('SELECT * FROM member_merge_groups WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [a.tenant, input.groupId])
      ).rows[0];
      if (!groupRow) return;
      const group = this.mergeGroupFrom(groupRow);
      if (group.status === 'completed' || group.status === 'failed') return;

      await c.query(
        `UPDATE member_merge_groups
         SET status='failed', merge_attempt_id=COALESCE($3, merge_attempt_id),
             error_message=$4, completed_at=clock_timestamp(), updated_at=clock_timestamp()
         WHERE tenant_id=$1 AND id=$2`,
        [a.tenant, group.id, input.mergeAttemptId ?? null, input.errorMessage.slice(0, 1000)],
      );

      await this.recordDreamLedgerTx(c, a, {
        teamId: group.team_id,
        projectId: group.project_id,
        attemptId: input.mergeAttemptId ?? null,
        action: 'merge_group_failed',
        targetMemberId: group.target_member_id,
        summary: `合岗交接失败（已保留全部源成员未退役）：${input.errorMessage.slice(0, 260)}`,
        details: {
          group_id: group.id,
          target_member_id: group.target_member_id,
          source_member_ids: group.source_member_ids,
          error_message: input.errorMessage.slice(0, 500),
        },
      });
    });
  }

  /**
   * Automatically returns a `reserve` specialist to `core` when they are picked up and complete
   * accepted work on a project, keeping the reserve pool self-balancing with zero manual overhead.
   */
  async promoteReserveSpecialistOnWorkAccepted(
    a: Audit,
    input: { teamId: string; memberId: string; projectId: string; attemptId?: string | null },
  ): Promise<boolean> {
    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `persona:${input.memberId}`);
      const row = (
        await c.query(
          `SELECT m.lifecycle, m.team_id, m.role, mp.display_name, mp.is_blank_slate, mp.roster_tier
           FROM members m
           JOIN member_profiles mp ON mp.tenant_id=m.tenant_id AND mp.member_id=m.id
           WHERE m.tenant_id=$1 AND m.id=$2
           FOR UPDATE OF mp`,
          [a.tenant, input.memberId],
        )
      ).rows[0];
      if (!row || row.lifecycle !== 'active' || row.role !== 'member' || String(row.team_id) !== input.teamId) return false;
      if (Boolean(row.is_blank_slate) || parseRosterTier(row.roster_tier, 'core') !== 'reserve') return false;
      await c.query(
        `UPDATE member_profiles
         SET roster_tier='core', revision=revision+1, actor_id=$3, correlation_id=$4, updated_at=clock_timestamp()
         WHERE tenant_id=$1 AND member_id=$2`,
        [a.tenant, input.memberId, a.actor, a.correlation],
      );
      await this.recordDreamLedgerTx(c, a, {
        teamId: input.teamId,
        projectId: input.projectId,
        attemptId: input.attemptId ?? null,
        action: 'member_promoted_to_core',
        targetMemberId: input.memberId,
        summary: `储备池专才「${String(row.display_name ?? input.memberId)}」在新项目验收复用后自动回流常驻（core）`,
        details: { member_id: input.memberId, trigger: 'accepted_workitem_reuse' },
      });
      return true;
    });
  }

  /**
   * Channel A deterministic rank progression (v2.5):
   * Every `CLEAN_PROJECT_TIER_MILESTONE_K` (default 3) distinct projects in which a specialist
   * achieves clean first-pass acceptance (no rework, no failed/cancelled attempt on that workitem)
   * awards +1 full tier (`rank_level += 3`, e.g. `1-1 -> 2-1`, `1-2 -> 2-2`).
   * Idempotent via `member_profiles.clean_project_tiers_awarded`.
   */
  async maybeAwardCleanProjectTierPromotion(
    a: Audit,
    input: { teamId: string; memberId: string; projectId: string },
  ): Promise<{
    promoted: boolean;
    clean_projects: number;
    rank_before: number;
    rank_after: number;
    tiers_delta: number;
  }> {
    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `persona:${input.memberId}`);
      const row = (
        await c.query(
          `SELECT m.lifecycle, m.team_id, m.role,
                  COALESCE(mp.is_blank_slate, true) AS is_blank_slate,
                  COALESCE(mp.rank_level, 1) AS rank_level,
                  COALESCE(mp.clean_project_tiers_awarded, 0) AS clean_project_tiers_awarded
           FROM members m
           JOIN member_profiles mp ON mp.tenant_id=m.tenant_id AND mp.member_id=m.id
           WHERE m.tenant_id=$1 AND m.id=$2
           FOR UPDATE OF mp`,
          [a.tenant, input.memberId],
        )
      ).rows[0];
      if (!row || row.lifecycle !== 'active' || row.role !== 'member' || String(row.team_id) !== input.teamId) {
        return { promoted: false, clean_projects: 0, rank_before: 1, rank_after: 1, tiers_delta: 0 };
      }
      const rankBefore = Math.max(1, Number(row.rank_level ?? 1) || 1);
      const currentAwarded = Math.max(0, Number(row.clean_project_tiers_awarded ?? 0) || 0);
      if (Boolean(row.is_blank_slate)) {
        return { promoted: false, clean_projects: 0, rank_before: rankBefore, rank_after: rankBefore, tiers_delta: 0 };
      }

      // Count distinct projects where this member had >=1 business workitem cleanly accepted on first pass
      // (zero rework reviews and zero failed/cancelled attempts by this member on that workitem).
      const cleanCount = Number(
        (
          await c.query(
            `SELECT count(DISTINCT b.project_id)::int AS n
             FROM bindings b
             JOIN attempts att
               ON att.tenant_id = b.tenant_id
              AND att.binding_id = b.id
              AND att.binding_generation = b.generation
             JOIN project_events acc
               ON acc.tenant_id = b.tenant_id
              AND acc.project_id = b.project_id
              AND acc.kind = 'leader_review'
              AND acc.data->>'decision' = 'accept'
              AND acc.data->>'attempt_id' = att.id
             WHERE b.tenant_id = $1
               AND b.member_id = $2
               AND b.role = 'member'
               AND LEFT(b.workitem_id, 2) <> '__'
               AND NOT EXISTS (
                 SELECT 1
                 FROM bindings b2
                 JOIN attempts att2
                   ON att2.tenant_id = b2.tenant_id
                  AND att2.binding_id = b2.id
                  AND att2.binding_generation = b2.generation
                 WHERE b2.tenant_id = b.tenant_id
                   AND b2.project_id = b.project_id
                   AND b2.workitem_id = b.workitem_id
                   AND b2.member_id = b.member_id
                   AND att2.phase IN ('failed', 'cancelled')
               )
               AND NOT EXISTS (
                 SELECT 1
                 FROM project_events rw
                 JOIN bindings b3
                   ON b3.tenant_id = rw.tenant_id
                  AND b3.project_id = rw.project_id
                  AND b3.workitem_id = rw.data->>'work_item_id'
                  AND b3.member_id = b.member_id
                 JOIN attempts att3
                   ON att3.tenant_id = b3.tenant_id
                  AND att3.binding_id = b3.id
                  AND att3.binding_generation = b3.generation
                  AND att3.id = rw.data->>'attempt_id'
                 WHERE rw.tenant_id = b.tenant_id
                   AND rw.project_id = b.project_id
                   AND rw.kind = 'leader_review'
                   AND rw.data->>'decision' = 'rework'
                   AND rw.data->>'work_item_id' = b.workitem_id
               )`,
            [a.tenant, input.memberId],
          )
        ).rows[0]?.n ?? 0,
      );

      const targetAwarded = Math.floor(cleanCount / CLEAN_PROJECT_TIER_MILESTONE_K);
      if (targetAwarded <= currentAwarded) {
        return { promoted: false, clean_projects: cleanCount, rank_before: rankBefore, rank_after: rankBefore, tiers_delta: 0 };
      }

      const tiersDelta = targetAwarded - currentAwarded;
      const rankAfter = rankBefore + tiersDelta * 3;
      await c.query(
        `UPDATE member_profiles
         SET rank_level = $3,
             clean_project_tiers_awarded = $4,
             revision = revision + 1,
             actor_id = $5,
             correlation_id = $6,
             updated_at = clock_timestamp()
         WHERE tenant_id = $1 AND member_id = $2`,
        [a.tenant, input.memberId, rankAfter, targetAwarded, a.actor, a.correlation],
      );
      return {
        promoted: true,
        clean_projects: cleanCount,
        rank_before: rankBefore,
        rank_after: rankAfter,
        tiers_delta: tiersDelta,
      };
    });
  }
}
