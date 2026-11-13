import { type Static, Type } from 'typebox';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { AgentIdentity } from './identity.js';
import type { ExtensionPorts, RoleExtensionSpec } from './registry.js';

export interface HermesSkillSummary {
  slug: string;
  name: string;
  description: string;
  category: string;
  tags: readonly string[];
  status: string;
  pinned: boolean;
  locked: boolean;
  use_count: number;
  supporting_file_paths: readonly string[];
}

export interface HermesSkillViewResult {
  skill: HermesSkillSummary & {
    skill_md: string;
    supporting_files: Record<string, string>;
  };
  file_path?: string;
  file_content?: string;
}

export type HermesSkillManageAction =
  | { action: 'create'; slug?: string; name: string; description?: string; category?: string; tags?: string[]; content: string }
  | { action: 'patch'; name: string; old_string?: string; new_string?: string; content?: string }
  | { action: 'write_file'; name: string; file_path: string; file_content: string }
  | { action: 'remove_file'; name: string; file_path: string }
  | { action: 'archive'; name: string }
  | { action: 'delete'; name: string };

export type HermesMemoryOperation =
  | { action: 'add'; content: string }
  | { action: 'patch'; old_text: string; content: string }
  | { action: 'remove'; old_text: string };

export interface HermesNoteView {
  id: string;
  member_id: string;
  topic: string;
  content: string;
  tags: readonly string[];
  status: string;
  promoted_skill_slug: string | null;
  hit_count: number;
  verified_project_ids: readonly string[];
  updated_at: string;
}

export type HermesNoteManageAction =
  | { action: 'add'; topic: string; content: string; tags?: string[] }
  | { action: 'update'; note_id: string; topic?: string; content?: string; append_content?: string; tags?: string[] }
  | { action: 'archive'; note_id: string }
  | { action: 'delete'; note_id: string }
  | { action: 'mark_verified'; note_id: string; project_id?: string }
  | {
      action: 'promote';
      note_id: string;
      slug?: string;
      name: string;
      description?: string;
      category?: string;
      tags?: string[];
      content: string;
    };

export interface HermesSkillManageLedgerStats {
  readonly active_skill_count: number;
  readonly max_active_skills: number;
  readonly current_skill_md_chars: number;
  readonly supporting_files_count: number;
  readonly soft_watermark_chars: number;
  readonly watermark_hint?: string;
}

export interface HermesPersonaSessionBridge {
  listSkills(identity: AgentIdentity): Promise<HermesSkillSummary[]>;
  viewSkill(identity: AgentIdentity, name: string, filePath?: string): Promise<HermesSkillViewResult>;
  manageSkill(
    identity: AgentIdentity,
    op: HermesSkillManageAction,
  ): Promise<{ skill: (HermesSkillSummary & { content_sha256?: string }) | null; action: string; ledger_stats?: HermesSkillManageLedgerStats }>;
  manageSkillBatch?(
    identity: AgentIdentity,
    ops: readonly HermesSkillManageAction[],
  ): Promise<{ results: { skill: (HermesSkillSummary & { content_sha256?: string }) | null; action: string; ledger_stats?: HermesSkillManageLedgerStats }[] }>;
  manageMemory(identity: AgentIdentity, operations: HermesMemoryOperation[]): Promise<{ ok: boolean; chars_used: number; char_limit: number; percent_used: number; entries_count: number; message: string; closest_entries?: readonly string[]; overflow_chars?: number }>;
  updatePersonaSummary(identity: AgentIdentity, patch: { bio?: string; specialty_tags?: string[] }): Promise<{ display_name: string; bio: string; specialty_tags: readonly string[]; is_blank_slate: boolean }>;
  searchNotes?(identity: AgentIdentity, query: { note_id?: string; query?: string; tags?: string[]; limit?: number }): Promise<HermesNoteView[]>;
  manageNote?(identity: AgentIdentity, op: HermesNoteManageAction): Promise<{ ok: boolean; action: string; note?: HermesNoteView; promoted_skill?: HermesSkillSummary & { content_sha256?: string }; message: string }>;
  onPersonaEvent?(identity: AgentIdentity, event: { kind: string; payload: Record<string, unknown> }): void;
}

export interface HermesPersonaPorts {
  hermesPersona?: HermesPersonaSessionBridge;
}

const skillsListParams = Type.Object({}, { additionalProperties: false });
const skillViewParams = Type.Object(
  {
    name: Type.String({ description: 'Skill slug or name from Level 0 catalog' }),
    file_path: Type.Optional(Type.String({ description: 'Optional supporting file path (e.g. scripts/run.py, templates/report.md)' })),
  },
  { additionalProperties: false },
);
const singleSkillManageOp = Type.Object(
  {
    action: Type.Union([
      Type.Literal('create'),
      Type.Literal('patch'),
      Type.Literal('write_file'),
      Type.Literal('remove_file'),
      Type.Literal('archive'),
      Type.Literal('delete'),
    ]),
    name: Type.String({ description: 'Skill slug or display name' }),
    slug: Type.Optional(Type.String({ description: 'Optional explicit slug (kebab-case) for create' })),
    description: Type.Optional(Type.String({ description: 'Concise <=180 char summary for Level 0 catalog (create)' })),
    category: Type.Optional(Type.String({ description: 'Skill domain category (e.g. data-analysis, frontend, devops)' })),
    tags: Type.Optional(Type.Array(Type.String())),
    content: Type.Optional(Type.String({ description: 'Full SKILL.md markdown content (for create or full rewrite)' })),
    old_string: Type.Optional(Type.String({ description: 'Target substring in SKILL.md to replace (for targeted patch)' })),
    new_string: Type.Optional(Type.String({ description: 'Replacement text in SKILL.md (for targeted patch)' })),
    file_path: Type.Optional(Type.String({ description: 'Supporting file path under scripts/, templates/, references/, or assets/' })),
    file_content: Type.Optional(Type.String({ description: 'Supporting file content for write_file' })),
  },
  { additionalProperties: false },
);
const skillManageParams = Type.Object(
  {
    operations: Type.Optional(
      Type.Array(singleSkillManageOp, {
        minItems: 1,
        maxItems: 20,
        description: 'Optional atomic batch of skill operations (Hermes batch mode; preferred when performing multiple related edits in one call)',
      }),
    ),
    action: Type.Optional(
      Type.Union([
        Type.Literal('create'),
        Type.Literal('patch'),
        Type.Literal('write_file'),
        Type.Literal('remove_file'),
        Type.Literal('archive'),
        Type.Literal('delete'),
      ]),
    ),
    name: Type.Optional(Type.String({ description: 'Skill slug or display name (single-operation mode)' })),
    slug: Type.Optional(Type.String({ description: 'Optional explicit slug (kebab-case) for create' })),
    description: Type.Optional(Type.String({ description: 'Concise <=180 char summary for Level 0 catalog (create)' })),
    category: Type.Optional(Type.String({ description: 'Skill domain category (e.g. data-analysis, frontend, devops)' })),
    tags: Type.Optional(Type.Array(Type.String())),
    content: Type.Optional(Type.String({ description: 'Full SKILL.md markdown content (for create or full rewrite)' })),
    old_string: Type.Optional(Type.String({ description: 'Target substring in SKILL.md to replace (for targeted patch)' })),
    new_string: Type.Optional(Type.String({ description: 'Replacement text in SKILL.md (for targeted patch)' })),
    file_path: Type.Optional(Type.String({ description: 'Supporting file path under scripts/, templates/, references/, or assets/' })),
    file_content: Type.Optional(Type.String({ description: 'Supporting file content for write_file' })),
  },
  { additionalProperties: false },
);
const memoryManageParams = Type.Object(
  {
    operations: Type.Array(
      Type.Object(
        {
          action: Type.Union([Type.Literal('add'), Type.Literal('patch'), Type.Literal('remove')]),
          old_text: Type.Optional(Type.String()),
          content: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 10 },
    ),
  },
  { additionalProperties: false },
);
const personaSummaryParams = Type.Object(
  {
    bio: Type.Optional(Type.String({ description: 'Updated concise specialty summary of this worker agent' })),
    specialty_tags: Type.Optional(Type.Array(Type.String({ description: 'Domain tags summarizing strengths' }))),
  },
  { additionalProperties: false },
);
const notesSearchParams = Type.Object(
  {
    note_id: Type.Optional(Type.String({ description: 'Exact note ID or >=4-char prefix (e.g. 8-char short ID from your working notes index) to fetch a specific note directly' })),
    query: Type.Optional(Type.String({ description: 'Keywords to search across your working notes (leave empty to list recent notes)' })),
    tags: Type.Optional(Type.Array(Type.String({ description: 'Optional tag filters' }))),
    limit: Type.Optional(Type.Number({ minimum: 1, maximum: 20, description: 'Max notes to return (default 8)' })),
  },
  { additionalProperties: false },
);
const noteManageParams = Type.Object(
  {
    action: Type.Union([
      Type.Literal('add'),
      Type.Literal('update'),
      Type.Literal('archive'),
      Type.Literal('delete'),
      Type.Literal('mark_verified'),
      Type.Literal('promote'),
    ]),
    note_id: Type.Optional(Type.String({ description: 'Target working note ID (full UUID or unique 8-char prefix from your working notes catalog; required for update/archive/delete/mark_verified/promote)' })),
    topic: Type.Optional(Type.String({ description: 'Concise <=160 char self-explanatory one-line title shown in your persistent working notes catalog (required for add)' })),
    content: Type.Optional(Type.String({ description: 'Note body (for add/update) or full SKILL.md content (for promote)' })),
    append_content: Type.Optional(Type.String({ description: 'Optional paragraph to append to existing note body (for update)' })),
    tags: Type.Optional(Type.Array(Type.String({ description: 'Topic/domain tags' }))),
    project_id: Type.Optional(Type.String({ description: 'Project ID for mark_verified (optional; defaults to current project)' })),
    slug: Type.Optional(Type.String({ description: 'Optional kebab-case skill slug when action="promote"' })),
    name: Type.Optional(Type.String({ description: 'Skill display name when action="promote"' })),
    description: Type.Optional(Type.String({ description: 'Concise <=180 char skill summary when action="promote"' })),
    category: Type.Optional(Type.String({ description: 'Skill category when action="promote"' })),
  },
  { additionalProperties: false },
);

/**
 * Hermes-compatible progressive disclosure skills, working notes & bounded memory role extension for Worker Pi sessions.
 *
 * Notice: registering tools in the extension alone never grants access; the host's `tools` allowlist
 * in `buildRoleHost` remains the sole authority over which role receives which subset of tools.
 */
export const HERMES_PERSONA_EXTENSION_SPEC: RoleExtensionSpec = {
  name: 'hermes_persona',
  version: '1',
  roles: ['workitem_execution', 'worker_reflection', 'worker_failure_reflection', 'worker_merge_absorption', 'leader_delivery'],
  build: (identity: AgentIdentity, ports: ExtensionPorts) => (pi: ExtensionAPI) => {
    const bridge = ports.hermesPersona as HermesPersonaSessionBridge | undefined;
    if (!bridge) return;

    const normalizeSlugKey = (raw: string): string =>
      raw
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64);
    // Hermes Read-Before-Write guard: track skills viewed or created within this session.
    const viewedOrCreatedSkills = new Set<string>();

    const toSkillManageAction = (raw: Static<typeof singleSkillManageOp>): HermesSkillManageAction => {
      if (raw.action === 'create') {
        return {
          action: 'create',
          name: raw.name,
          ...(raw.slug ? { slug: raw.slug } : {}),
          ...(raw.description ? { description: raw.description } : {}),
          ...(raw.category ? { category: raw.category } : {}),
          ...(raw.tags ? { tags: raw.tags } : {}),
          content: raw.content ?? '',
        };
      }
      if (raw.action === 'patch') {
        return {
          action: 'patch',
          name: raw.name,
          ...(raw.old_string !== undefined ? { old_string: raw.old_string } : {}),
          ...(raw.new_string !== undefined ? { new_string: raw.new_string } : {}),
          ...(raw.content !== undefined ? { content: raw.content } : {}),
        };
      }
      if (raw.action === 'write_file') {
        return {
          action: 'write_file',
          name: raw.name,
          file_path: raw.file_path ?? '',
          file_content: raw.file_content ?? '',
        };
      }
      if (raw.action === 'remove_file') {
        return { action: 'remove_file', name: raw.name, file_path: raw.file_path ?? '' };
      }
      if (raw.action === 'archive') {
        return { action: 'archive', name: raw.name };
      }
      return { action: 'delete', name: raw.name };
    };

    pi.registerTool({
      name: 'skills_list',
      label: '列出个人技能目录 (Level 0)',
      description: 'List your Level-0 skill catalog (slug, description, category, supporting file count).',
      parameters: skillsListParams,
      execute: async () => {
        const list = await bridge.listSkills(identity);
        return {
          content: [{ type: 'text', text: JSON.stringify({ skills: list }) }],
          details: { count: list.length },
        };
      },
    });

    pi.registerTool({
      name: 'skill_view',
      label: '展开技能内容 (Level 1/2)',
      description: 'Progressive disclosure: load full SKILL.md (Level 1) or a specific supporting file under scripts/templates/references (Level 2).',
      parameters: skillViewParams,
      execute: async (_callId: string, args: Static<typeof skillViewParams>) => {
        const res = await bridge.viewSkill(identity, args.name, args.file_path);
        viewedOrCreatedSkills.add(normalizeSlugKey(res.skill.slug));
        viewedOrCreatedSkills.add(normalizeSlugKey(args.name));
        bridge.onPersonaEvent?.(identity, {
          kind: 'skill.viewed',
          payload: {
            slug: res.skill.slug,
            name: res.skill.name,
            level: res.file_path ? 2 : 1,
            file_path: res.file_path ?? null,
          },
        });
        const text = res.file_path
          ? `# File: ${res.file_path} (Skill: ${res.skill.slug})\n\n${res.file_content ?? ''}`
          : res.skill.skill_md;
        return {
          content: [{ type: 'text', text }],
          details: { slug: res.skill.slug, file_path: res.file_path ?? null, supporting_files: res.skill.supporting_file_paths },
        };
      },
    });

    pi.registerTool({
      name: 'skill_manage',
      label: '管理个人技能库',
      description: 'Create, patch, or attach supporting files (references/, templates/, scripts/) in your personal SKILL.md library. Supports single action or atomic batch via `operations`. Call `skill_view` before patching an existing skill.',
      parameters: skillManageParams,
      execute: async (_callId: string, args: Static<typeof skillManageParams>): Promise<{ content: { type: 'text'; text: string }[]; details: Record<string, unknown> }> => {
        let ops: HermesSkillManageAction[];
        if (args.operations && args.operations.length > 0) {
          ops = args.operations.map(toSkillManageAction);
        } else if (args.action && args.name) {
          ops = [
            toSkillManageAction({
              action: args.action,
              name: args.name,
              ...(args.slug !== undefined ? { slug: args.slug } : {}),
              ...(args.description !== undefined ? { description: args.description } : {}),
              ...(args.category !== undefined ? { category: args.category } : {}),
              ...(args.tags !== undefined ? { tags: args.tags } : {}),
              ...(args.content !== undefined ? { content: args.content } : {}),
              ...(args.old_string !== undefined ? { old_string: args.old_string } : {}),
              ...(args.new_string !== undefined ? { new_string: args.new_string } : {}),
              ...(args.file_path !== undefined ? { file_path: args.file_path } : {}),
              ...(args.file_content !== undefined ? { file_content: args.file_content } : {}),
            }),
          ];
        } else {
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'skill_manage_args_invalid', message: 'Provide either `operations` array or `action` + `name`.' }) }],
            details: { ok: false },
          };
        }

        // Read-Before-Write enforcement for patching existing skills (creating in the same batch satisfies it).
        const knownInBatch = new Set<string>(viewedOrCreatedSkills);
        for (const op of ops) {
          const key = normalizeSlugKey(op.action === 'create' ? (op.slug ?? op.name) : op.name);
          if (op.action === 'create') {
            knownInBatch.add(key);
            continue;
          }
          if (op.action === 'patch' && !knownInBatch.has(key)) {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: 'read_before_write_required',
                    slug: op.name,
                    message: `Read before write: call skill_view(name="${op.name}") first in this session to inspect the current SKILL.md before patching it.`,
                  }),
                },
              ],
              details: { ok: false, error: 'read_before_write_required' },
            };
          }
        }

        if (ops.length === 1) {
          const singleOp = ops[0]!;
          const res = await bridge.manageSkill(identity, singleOp);
          if (res.skill?.slug) viewedOrCreatedSkills.add(normalizeSlugKey(res.skill.slug));
          viewedOrCreatedSkills.add(normalizeSlugKey(singleOp.action === 'create' ? (singleOp.slug ?? singleOp.name) : singleOp.name));
          bridge.onPersonaEvent?.(identity, {
            kind: 'skill.managed',
            payload: {
              action: res.action,
              slug: res.skill?.slug ?? (singleOp.action === 'create' ? singleOp.slug ?? singleOp.name : singleOp.name),
              name: res.skill?.name ?? singleOp.name,
              description: res.skill?.description ?? (singleOp.action === 'create' ? singleOp.description ?? '' : ''),
              category: res.skill?.category ?? (singleOp.action === 'create' ? singleOp.category ?? 'general' : 'general'),
              content_sha256: res.skill?.content_sha256 ?? null,
            },
          });
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  action: res.action,
                  skill: res.skill,
                  ...(res.ledger_stats ? { ledger_stats: res.ledger_stats } : {}),
                }),
              },
            ],
            details: { action: res.action, slug: res.skill?.slug ?? singleOp.name },
          };
        }

        const results = bridge.manageSkillBatch
          ? (await bridge.manageSkillBatch(identity, ops)).results
          : await (async () => {
              const out: { skill: (HermesSkillSummary & { content_sha256?: string }) | null; action: string; ledger_stats?: HermesSkillManageLedgerStats }[] = [];
              for (const op of ops) out.push(await bridge.manageSkill(identity, op));
              return out;
            })();

        for (let i = 0; i < results.length; i += 1) {
          const res = results[i]!;
          const op = ops[i]!;
          if (res.skill?.slug) viewedOrCreatedSkills.add(normalizeSlugKey(res.skill.slug));
          viewedOrCreatedSkills.add(normalizeSlugKey(op.action === 'create' ? (op.slug ?? op.name) : op.name));
          bridge.onPersonaEvent?.(identity, {
            kind: 'skill.managed',
            payload: {
              action: res.action,
              slug: res.skill?.slug ?? (op.action === 'create' ? op.slug ?? op.name : op.name),
              name: res.skill?.name ?? op.name,
              description: res.skill?.description ?? (op.action === 'create' ? op.description ?? '' : ''),
              category: res.skill?.category ?? (op.action === 'create' ? op.category ?? 'general' : 'general'),
              content_sha256: res.skill?.content_sha256 ?? null,
            },
          });
        }
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, batch: true, count: results.length, results }) }],
          details: { batch: true, count: results.length },
        };
      },
    });

    pi.registerTool({
      name: 'memory_manage',
      label: '维护个人有界记忆 (Bounded MEMORY)',
      description: 'Add, patch, or remove concise cross-project notes in your 2,200-char bounded MEMORY.',
      parameters: memoryManageParams,
      execute: async (_callId: string, args: Static<typeof memoryManageParams>) => {
        const ops: HermesMemoryOperation[] = args.operations.map((item: Static<typeof memoryManageParams>['operations'][number]) => {
          if (item.action === 'add') return { action: 'add', content: item.content ?? '' };
          if (item.action === 'patch') return { action: 'patch', old_text: item.old_text ?? '', content: item.content ?? '' };
          return { action: 'remove', old_text: item.old_text ?? '' };
        });
        const res = await bridge.manageMemory(identity, ops);
        bridge.onPersonaEvent?.(identity, {
          kind: 'memory.managed',
          payload: { ok: res.ok, chars_used: res.chars_used, char_limit: res.char_limit, percent_used: res.percent_used, message: res.message },
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(res) }],
          details: { ok: res.ok, chars_used: res.chars_used },
        };
      },
    });

    pi.registerTool({
      name: 'update_persona_summary',
      label: '更新对外专业画像',
      description: 'Optionally update your concise bio and specialty_tags once you have at least one active SKILL.md.',
      parameters: personaSummaryParams,
      execute: async (_callId: string, args: Static<typeof personaSummaryParams>) => {
        const res = await bridge.updatePersonaSummary(identity, {
          ...(args.bio !== undefined ? { bio: args.bio } : {}),
          ...(args.specialty_tags !== undefined ? { specialty_tags: args.specialty_tags } : {}),
        });
        bridge.onPersonaEvent?.(identity, {
          kind: 'persona.updated',
          payload: { display_name: res.display_name, bio: res.bio, specialty_tags: res.specialty_tags, is_blank_slate: res.is_blank_slate },
        });
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, ...res }) }],
          details: { ok: true },
        };
      },
    });

    if (bridge.searchNotes) {
      pi.registerTool({
        name: 'notes_search',
        label: '检索或按 ID 读取个人工作笔记 (Working Notes)',
        description: 'Fetch a specific working note by note_id (full ID or 8-char prefix from your catalog) or search across your working notes by query/tags for domain pitfalls, case memos, and data-source quirks.',
        parameters: notesSearchParams,
        execute: async (_callId: string, args: Static<typeof notesSearchParams>) => {
          const notes = await bridge.searchNotes!(identity, {
            ...(args.note_id !== undefined ? { note_id: args.note_id } : {}),
            ...(args.query !== undefined ? { query: args.query } : {}),
            ...(args.tags !== undefined ? { tags: args.tags } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          });
          return {
            content: [{ type: 'text', text: JSON.stringify({ notes }) }],
            details: { count: notes.length },
          };
        },
      });
    }

    if (bridge.manageNote) {
      pi.registerTool({
        name: 'note_manage',
        label: '记录/更新/升华个人工作笔记',
        description: 'Record concrete tactical know-how, data-source pitfalls, or reusable snippets into working notes (without polluting external tags), update/archive notes, or promote a mature note into a structured SKILL.md.',
        parameters: noteManageParams,
        execute: async (_callId: string, args: Static<typeof noteManageParams>) => {
          let op: HermesNoteManageAction;
          if (args.action === 'add') {
            op = {
              action: 'add',
              topic: args.topic ?? '',
              content: args.content ?? '',
              ...(args.tags ? { tags: args.tags } : {}),
            };
          } else if (args.action === 'update') {
            op = {
              action: 'update',
              note_id: args.note_id ?? '',
              ...(args.topic !== undefined ? { topic: args.topic } : {}),
              ...(args.content !== undefined ? { content: args.content } : {}),
              ...(args.append_content !== undefined ? { append_content: args.append_content } : {}),
              ...(args.tags !== undefined ? { tags: args.tags } : {}),
            };
          } else if (args.action === 'archive') {
            op = { action: 'archive', note_id: args.note_id ?? '' };
          } else if (args.action === 'delete') {
            op = { action: 'delete', note_id: args.note_id ?? '' };
          } else if (args.action === 'mark_verified') {
            op = {
              action: 'mark_verified',
              note_id: args.note_id ?? '',
              ...(args.project_id ? { project_id: args.project_id } : {}),
            };
          } else {
            op = {
              action: 'promote',
              note_id: args.note_id ?? '',
              ...(args.slug ? { slug: args.slug } : {}),
              name: args.name ?? args.topic ?? '',
              ...(args.description ? { description: args.description } : {}),
              ...(args.category ? { category: args.category } : {}),
              ...(args.tags ? { tags: args.tags } : {}),
              content: args.content ?? '',
            };
          }
          const res = await bridge.manageNote!(identity, op);
          bridge.onPersonaEvent?.(identity, {
            kind: 'note.managed',
            payload: {
              action: res.action,
              note_id: res.note?.id ?? args.note_id ?? null,
              topic: res.note?.topic ?? args.topic ?? '',
              promoted_skill_slug: res.promoted_skill?.slug ?? null,
            },
          });
          if (res.promoted_skill) {
            bridge.onPersonaEvent?.(identity, {
              kind: 'skill.managed',
              payload: {
                action: 'create',
                slug: res.promoted_skill.slug,
                name: res.promoted_skill.name,
                description: res.promoted_skill.description,
                category: res.promoted_skill.category,
                content_sha256: res.promoted_skill.content_sha256 ?? null,
              },
            });
          }
          return {
            content: [{ type: 'text', text: JSON.stringify(res) }],
            details: { ok: res.ok, action: res.action },
          };
        },
      });
    }
  },
};
