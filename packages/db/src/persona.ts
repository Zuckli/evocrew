import { createHash } from 'node:crypto';
import { DomainError, canonical, requireRule } from '@harness/domain';
import { appendOutbox, id, lockScope, type Audit, type Database, type DbRow, type PoolClient } from './index.js';

export const BOUNDED_MEMORY_CHAR_LIMIT = 2200;
export const TEAM_PLAYBOOK_CHAR_LIMIT = 2000;
export const TEAM_SHARED_ASSETS_MAX_BYTES = 131072;
export const SKILL_DESCRIPTION_MAX_CHARS = 80;
export const SKILL_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MEMORY_DELIMITER = '\n§\n';

export type RosterTier = 'core' | 'ephemeral_fork';

export interface MemberRunnerConfig {
  readonly model_provider?: string | undefined;
  readonly model_id?: string | undefined;
  readonly thinking_level?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | undefined;
  readonly extensions?: readonly string[] | undefined;
  readonly enable_self_evolution?: boolean | undefined;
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
  readonly revision: number;
  readonly skills: readonly SkillCatalogEntry[];
  readonly created_at: string;
  readonly updated_at: string;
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
  readonly last_dream_at: string | null;
  readonly last_dream_project_id: string | null;
  readonly revision: number;
  readonly updated_at: string;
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

  let fmName = input.fallbackName?.trim() ?? '';
  let fmDesc = input.fallbackDescription?.trim() ?? '';
  let fmCategory = input.fallbackCategory?.trim() ?? '';
  const fmTags = new Set<string>((input.fallbackTags ?? []).map(t => t.trim()).filter(Boolean));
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
      if (key === 'name' && !fmName) fmName = val;
      if (key === 'description' && !fmDesc) fmDesc = val;
      if (key === 'category' && !fmCategory) fmCategory = val;
      if (key === 'tags') {
        const bracket = /^\[(.*)\]$/.exec(kv[2]!.trim());
        const list = (bracket ? bracket[1]! : val).split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
        for (const item of list) fmTags.add(item);
      }
    }
  }

  const name = fmName || input.slug;
  let description = fmDesc;
  if (!description) {
    const firstParagraph = body.split(/\r?\n/).map(l => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? name;
    description = firstParagraph.slice(0, SKILL_DESCRIPTION_MAX_CHARS);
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
    return '# 你的技能目录（Level 0 · 当前为白板状态）\n- 当前尚无沉淀技能；完成工作项时可通过 `skill_manage` 提炼可复用方法论与模板。';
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
  ARRAY(SELECT jsonb_object_keys(supporting_files) ORDER BY 1) AS supporting_keys`;

function skillCatalogFrom(row: DbRow): SkillCatalogEntry {
  const supportingPaths = Array.isArray(row.supporting_keys)
    ? row.supporting_keys.map(String)
    : Object.keys((row.supporting_files && typeof row.supporting_files === 'object' ? row.supporting_files : {}) as Record<string, string>).sort();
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
    displayName?: string;
    bio?: string;
    specialtyTags?: readonly string[];
    isBlankSlate?: boolean;
    rosterTier?: RosterTier;
  },
): Promise<void> {
  const defaultName =
    input.displayName?.trim() ||
    (input.role === 'leader' ? `Leader · ${input.memberId.slice(0, 8)}` : `Worker · ${input.memberId.slice(0, 8)}`);
  const defaultBio =
    input.bio?.trim() ??
    (input.role === 'leader' ? '团队负责人：负责项目纵览、任务拆解、依赖规划、成果验收与最终交付汇总。' : '');
  const tags = [...new Set((input.specialtyTags ?? []).map(t => t.trim()).filter(Boolean))];
  const blank = input.isBlankSlate ?? (input.role === 'member' && tags.length === 0 && !defaultBio);
  const rosterTier: RosterTier = input.rosterTier ?? 'core';
  await c.query(
    `INSERT INTO member_profiles(tenant_id, member_id, display_name, bio, specialty_tags, is_blank_slate, roster_tier, actor_id, correlation_id)
     VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT(tenant_id, member_id) DO NOTHING`,
    [a.tenant, input.memberId, defaultName, defaultBio, tags, blank, rosterTier, a.actor, a.correlation],
  );
}

export async function inheritMemberPersonaOnForkTx(
  c: PoolClient,
  a: Audit,
  sourceMemberId: string,
  targetMemberId: string,
): Promise<void> {
  const srcProfile = (
    await c.query('SELECT * FROM member_profiles WHERE tenant_id=$1 AND member_id=$2', [a.tenant, sourceMemberId])
  ).rows[0];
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
        srcProfile.runner_config,
        srcProfile.is_blank_slate,
        a.actor,
        a.correlation,
      ],
    );
  } else {
    await ensureMemberProfileTx(c, a, { memberId: targetMemberId, role: 'member', rosterTier: 'ephemeral_fork' });
  }

  const activeSkills = (
    await c.query("SELECT * FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND status='active' ORDER BY created_at, id", [
      a.tenant,
      sourceMemberId,
    ])
  ).rows;
  for (const row of activeSkills) {
    const newSkillId = id();
    const inserted = await c.query(
      `INSERT INTO member_skills(tenant_id, id, member_id, slug, name, description, category, tags, skill_md, supporting_files, status, pinned, locked, use_count, source_project_id, source_workitem_id, source_attempt_id, content_sha256, actor_id, correlation_id)
       VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', $11, $12, 0, $13, $14, $15, $16, $17, $18)
       ON CONFLICT(tenant_id, member_id, slug) DO NOTHING RETURNING id`,
      [
        a.tenant,
        newSkillId,
        targetMemberId,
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
    if (inserted.rows[0]) {
      await c.query(
        `INSERT INTO member_skill_ledger(tenant_id, id, member_id, skill_id, slug, action, before_sha256, after_sha256, diff_summary, source_project_id, source_workitem_id, source_attempt_id, actor_id, correlation_id)
         VALUES($1, $2, $3, $4, $5, 'fork_inherit', NULL, $6, $7, $8, $9, $10, $11, $12)`,
        [
          a.tenant,
          id(),
          targetMemberId,
          newSkillId,
          row.slug,
          row.content_sha256,
          `Inherited from parent member ${sourceMemberId}`,
          row.source_project_id,
          row.source_workitem_id,
          row.source_attempt_id,
          a.actor,
          a.correlation,
        ],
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
                mp.member_id AS mp_member_id, mp.display_name, mp.bio, mp.specialty_tags,
                mp.bounded_memory, mp.runner_config, mp.is_blank_slate, mp.roster_tier,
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
                  mp.member_id AS mp_member_id, mp.display_name, mp.bio, mp.specialty_tags,
                  mp.bounded_memory, mp.runner_config, mp.is_blank_slate, mp.roster_tier,
                  mp.revision AS mp_revision, mp.created_at AS mp_created_at, mp.updated_at AS mp_updated_at
           FROM members m
           JOIN member_profiles mp ON mp.tenant_id = m.tenant_id AND mp.member_id = m.id
           WHERE m.tenant_id = $1 AND m.id = ANY($2::text[])`,
          [tenant, uniqueIds],
        )
      ).rows;
    }

    const foundIds = joinedRows.map(r => String(r.m_id));
    const skillRows = (
      await this.db.query(
        `SELECT ${SKILL_CATALOG_SELECT}
         FROM member_skills
         WHERE tenant_id = $1 AND member_id = ANY($2::text[])
         ORDER BY member_id ASC, pinned DESC, use_count DESC, updated_at DESC, slug ASC`,
        [tenant, foundIds],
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
        roster_tier: (r.roster_tier === 'ephemeral_fork' ? 'ephemeral_fork' : 'core') as RosterTier,
        revision: Number(r.mp_revision ?? 1),
        skills: skillsByMember.get(mid) ?? [],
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
      const runnerConfig = patch.runner_config !== undefined ? { ...(current.runner_config as object), ...patch.runner_config } : current.runner_config;
      const activeSkillCount = Number(
        (await c.query("SELECT count(*)::int AS n FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND status='active'", [a.tenant, memberId])).rows[0]?.n ?? 0,
      );
      const isBlankSlate = member.role === 'leader' ? false : activeSkillCount === 0 && tags.length === 0 && bio.length === 0;
      await c.query(
        `UPDATE member_profiles
         SET display_name=$3, bio=$4, specialty_tags=$5, runner_config=$6, is_blank_slate=$7,
             revision=revision+1, actor_id=$8, correlation_id=$9, updated_at=clock_timestamp()
         WHERE tenant_id=$1 AND member_id=$2`,
        [a.tenant, memberId, displayName, bio, tags, runnerConfig, isBlankSlate, a.actor, a.correlation],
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

  async listSkills(tenant: string, memberId: string, options: { includeArchived?: boolean } = {}): Promise<SkillCatalogEntry[]> {
    const rows = (
      await this.db.query(
        `SELECT * FROM member_skills
         WHERE tenant_id=$1 AND member_id=$2 AND ($3::boolean OR status<>'archived')
         ORDER BY pinned DESC, use_count DESC, updated_at DESC, slug ASC`,
        [tenant, memberId, Boolean(options.includeArchived)],
      )
    ).rows;
    return rows.map(skillCatalogFrom);
  }

  /**
   * Level 1 (full SKILL.md + metadata) or Level 2 (specific supporting file) progressive disclosure.
   */
  async viewSkill(
    tenant: string,
    memberId: string,
    nameOrSlug: string,
    options: { filePath?: string; recordUse?: boolean } = {},
  ): Promise<{ skill: SkillDetailView; file_path?: string; file_content?: string }> {
    const slug = normalizeSkillSlug(nameOrSlug);
    const row = (
      await this.db.query('SELECT * FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND slug=$3', [tenant, memberId, slug])
    ).rows[0];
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
   */
  async manageSkill(
    a: Audit,
    memberId: string,
    input: SkillManageInput,
    provenance: SkillProvenance = {},
  ): Promise<{ skill: SkillDetailView | null; action: string }> {
    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `persona:${memberId}`);
      const member = (await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, memberId])).rows[0];
      if (!member) throw new DomainError('member_not_found');
      await ensureMemberProfileTx(c, a, { memberId, role: member.role as 'leader' | 'member' });

      const slug = normalizeSkillSlug(input.action === 'create' ? (input.slug ?? input.name) : input.name);
      const existing = (
        await c.query('SELECT * FROM member_skills WHERE tenant_id=$1 AND member_id=$2 AND slug=$3 FOR UPDATE', [a.tenant, memberId, slug])
      ).rows[0];

      if (input.action === 'create') {
        if (existing && existing.status !== 'archived') throw new DomainError('skill_already_exists');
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
        await this.syncProfileSpecialtiesTx(c, a, memberId, member.role as 'leader' | 'member');
        return { skill: skillDetailFrom(saved), action: 'create' };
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
        await this.syncProfileSpecialtiesTx(c, a, memberId, member.role as 'leader' | 'member');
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
        await this.syncProfileSpecialtiesTx(c, a, memberId, member.role as 'leader' | 'member');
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
      await this.syncProfileSpecialtiesTx(c, a, memberId, member.role as 'leader' | 'member');
      return { skill: skillDetailFrom(updated), action: input.action };
    });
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
    const profile = (await c.query('SELECT bio, specialty_tags FROM member_profiles WHERE tenant_id=$1 AND member_id=$2', [a.tenant, memberId])).rows[0];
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
    const mergedTags = [...tagSet].slice(0, 24);
    const currentBio = String(profile?.bio ?? '').trim();
    const synthesizedBio =
      currentBio ||
      (active.length > 0
        ? `已沉淀 ${active.length} 项专业技能：${active
            .slice(0, 4)
            .map(r => `${String(r.name)}（${String(r.description)}）`)
            .join('；')}`
        : '');
    const isBlankSlate = role === 'leader' ? false : active.length === 0 && mergedTags.length === 0 && synthesizedBio.length === 0;
    await c.query(
      `UPDATE member_profiles
       SET specialty_tags=$3, bio=$4, is_blank_slate=$5, revision=revision+1, actor_id=$6, correlation_id=$7, updated_at=clock_timestamp()
       WHERE tenant_id=$1 AND member_id=$2`,
      [a.tenant, memberId, mergedTags, synthesizedBio, isBlankSlate, a.actor, a.correlation],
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
      action: 'playbook_update' | 'team_asset_write' | 'team_asset_remove' | 'skill_harmonize' | 'fork_merge_retire' | 'fork_promote' | 'dream_completed';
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
      let entries = splitMemoryEntries(String(current.playbook_md ?? ''));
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
          entries = splitMemoryEntries(clean);
          notes.push('playbook:rewritten');
        }
      }

      const nextMd = joinMemoryEntries(entries);
      const domainDialectMatch =
        /F\/R\/I\/V|直接主导\s*[/／]\s*重大参与\s*[/／]\s*(?:仅)?公开代表|假\s*PASS\s*(?:防护|三件套)|SEC\s*EDGAR|DEF\s*14A|424B4/i.exec(
          nextMd,
        );
      if (domainDialectMatch && pOps.some(o => o.action === 'add' || o.action === 'patch' || o.action === 'rewrite')) {
        const view = this.playbookViewFrom(a.tenant, teamId, current);
        return {
          ok: false,
          playbook: view,
          percent_used: Math.round((view.playbook_chars / TEAM_PLAYBOOK_CHAR_LIMIT) * 100),
          entries_count: splitMemoryEntries(view.playbook_md).length,
          message: `Team Playbook must stay 100% domain-agnostic (equally valid for coding, data engineering, and research); detected single-domain taxonomy/jargon ("${domainDialectMatch[0]}"). Keep domain-specific schemas inside personal SKILL.md or project contracts instead.`,
        };
      }
      if (nextMd.length > TEAM_PLAYBOOK_CHAR_LIMIT) {
        const overflow = nextMd.length - TEAM_PLAYBOOK_CHAR_LIMIT;
        const view = this.playbookViewFrom(a.tenant, teamId, current);
        return {
          ok: false,
          playbook: view,
          percent_used: Math.round((view.playbook_chars / TEAM_PLAYBOOK_CHAR_LIMIT) * 100),
          entries_count: splitMemoryEntries(view.playbook_md).length,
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
        const nextBio = input.promotedBio !== undefined ? input.promotedBio.trim() : String(forkProfile.bio ?? '');
        if (nextBio) scanHermesContent(nextBio);

        await c.query(
          `UPDATE member_profiles
           SET roster_tier='core', display_name=$3, bio=$4, revision=revision+1, actor_id=$5, correlation_id=$6, updated_at=clock_timestamp()
           WHERE tenant_id=$1 AND member_id=$2`,
          [a.tenant, input.forkMemberId, nextName, nextBio, a.actor, a.correlation],
        );
        await this.recordDreamLedgerTx(c, a, {
          teamId: input.teamId,
          projectId: input.projectId ?? null,
          attemptId: input.attemptId ?? null,
          action: 'fork_promote',
          targetMemberId: input.forkMemberId,
          summary: `晋升分身 ${nextName} 为常驻核心专长成员：${cleanReason.slice(0, 240)}`,
          details: { display_name: nextName },
        });
        return {
          ok: true,
          status: 'promoted',
          fork_member_id: input.forkMemberId,
          message: `Promoted ${input.forkMemberId} to permanent core specialist (${nextName})`,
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

      // Resolve active `core` target member: explicit `targetMemberId`, else walk `parent_member_id` ancestry, else first active `core` member in team
      let targetCoreId: string | null = null;
      if (input.targetMemberId?.trim()) {
        const explicit = (
          await c.query(
            `SELECT m.id FROM members m JOIN member_profiles p ON p.tenant_id=m.tenant_id AND p.member_id=m.id
             WHERE m.tenant_id=$1 AND m.id=$2 AND m.team_id=$3 AND m.role='member' AND m.lifecycle='active' AND p.roster_tier='core'`,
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
          if (anc.lifecycle === 'active' && anc.roster_tier === 'core') {
            targetCoreId = String(anc.id);
            break;
          }
          cursorParent = (anc.parent_member_id as string | null) ?? null;
        }
        if (!targetCoreId) {
          const fallbackCore = (
            await c.query(
              `SELECT m.id FROM members m JOIN member_profiles p ON p.tenant_id=m.tenant_id AND p.member_id=m.id
               WHERE m.tenant_id=$1 AND m.team_id=$2 AND m.role='member' AND m.lifecycle='active' AND p.roster_tier='core' AND m.id<>$3
               ORDER BY m.created_at ASC LIMIT 1`,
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
        summary: `合流分身 ${String(forkProfile.display_name)} 至常驻成员 ${targetCoreId!.slice(0, 8)}（合并技能 ${mergedSlugs.length} 项）并退役`,
        details: { target_member_id: targetCoreId, merged_slugs: mergedSlugs },
      });

      return {
        ok: true,
        status: 'merged_and_retired',
        fork_member_id: input.forkMemberId,
        target_member_id: targetCoreId,
        merged_slugs: mergedSlugs,
        message: `Merged [${mergedSlugs.join(', ') || 'none'}] into ${targetCoreId} and retired fork ${input.forkMemberId}`,
      };
    });
  }

  async recordTeamDreamOutcome(
    a: Audit,
    teamId: string,
    outcome: { mode: 'skipped_clean' | 'completed'; projectId: string; attemptId?: string | null; summary?: string },
  ): Promise<TeamPlaybookView> {
    return this.db.transaction(async c => {
      await lockScope(c, a.tenant, `team_playbook:${teamId}`);
      await this.ensureTeamPlaybookTx(c, a, teamId);
      const saved =
        outcome.mode === 'skipped_clean'
          ? (
              await c.query(
                `UPDATE team_playbooks
                 SET projects_since_last_dream = projects_since_last_dream + 1,
                     revision = revision + 1, actor_id = $3, correlation_id = $4, updated_at = clock_timestamp()
                 WHERE tenant_id = $1 AND team_id = $2 RETURNING *`,
                [a.tenant, teamId, a.actor, a.correlation],
              )
            ).rows[0]!
          : (
              await c.query(
                `UPDATE team_playbooks
                 SET projects_since_last_dream = 0,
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
          action: 'dream_completed',
          summary: (outcome.summary?.trim() || '完成团队做梦整编').slice(0, 500),
          details: {},
        });
      }
      return this.playbookViewFrom(a.tenant, teamId, saved);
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
}
