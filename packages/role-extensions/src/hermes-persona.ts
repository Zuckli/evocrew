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
  | { action: 'delete'; name: string };

export type HermesMemoryOperation =
  | { action: 'add'; content: string }
  | { action: 'patch'; old_text: string; content: string }
  | { action: 'remove'; old_text: string };

export interface HermesPersonaSessionBridge {
  listSkills(identity: AgentIdentity): Promise<HermesSkillSummary[]>;
  viewSkill(identity: AgentIdentity, name: string, filePath?: string): Promise<HermesSkillViewResult>;
  manageSkill(identity: AgentIdentity, op: HermesSkillManageAction): Promise<{ skill: (HermesSkillSummary & { content_sha256?: string }) | null; action: string }>;
  manageMemory(identity: AgentIdentity, operations: HermesMemoryOperation[]): Promise<{ ok: boolean; chars_used: number; char_limit: number; percent_used: number; entries_count: number; message: string; closest_entries?: readonly string[]; overflow_chars?: number }>;
  updatePersonaSummary(identity: AgentIdentity, patch: { bio?: string; specialty_tags?: string[] }): Promise<{ display_name: string; bio: string; specialty_tags: readonly string[]; is_blank_slate: boolean }>;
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
const skillManageParams = Type.Object(
  {
    action: Type.Union([
      Type.Literal('create'),
      Type.Literal('patch'),
      Type.Literal('write_file'),
      Type.Literal('remove_file'),
      Type.Literal('delete'),
    ]),
    name: Type.String({ description: 'Skill slug or display name' }),
    slug: Type.Optional(Type.String({ description: 'Optional explicit slug (kebab-case) for create' })),
    description: Type.Optional(Type.String({ description: 'Concise <=80 char summary for Level 0 catalog (create)' })),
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

/**
 * Hermes-compatible progressive disclosure skills & bounded memory role extension for Worker Pi sessions.
 *
 * Notice: registering tools in the extension alone never grants access; the host's `tools` allowlist
 * in `buildRoleHost` remains the sole authority over which role receives which subset of tools.
 */
export const HERMES_PERSONA_EXTENSION_SPEC: RoleExtensionSpec = {
  name: 'hermes_persona',
  version: '1',
  roles: ['workitem_execution', 'worker_reflection', 'worker_failure_reflection'],
  build: (identity: AgentIdentity, ports: ExtensionPorts) => (pi: ExtensionAPI) => {
    const bridge = ports.hermesPersona as HermesPersonaSessionBridge | undefined;
    if (!bridge) return;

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
      label: '沉淀或更新个人技能 (Hermes Self-Evolution)',
      description: 'Create, targeted-patch, or attach supporting scripts/templates to your personal SKILL.md library.',
      parameters: skillManageParams,
      execute: async (_callId: string, args: Static<typeof skillManageParams>) => {
        let op: HermesSkillManageAction;
        if (args.action === 'create') {
          op = {
            action: 'create',
            name: args.name,
            ...(args.slug ? { slug: args.slug } : {}),
            ...(args.description ? { description: args.description } : {}),
            ...(args.category ? { category: args.category } : {}),
            ...(args.tags ? { tags: args.tags } : {}),
            content: args.content ?? '',
          };
        } else if (args.action === 'patch') {
          op = {
            action: 'patch',
            name: args.name,
            ...(args.old_string !== undefined ? { old_string: args.old_string } : {}),
            ...(args.new_string !== undefined ? { new_string: args.new_string } : {}),
            ...(args.content !== undefined ? { content: args.content } : {}),
          };
        } else if (args.action === 'write_file') {
          op = {
            action: 'write_file',
            name: args.name,
            file_path: args.file_path ?? '',
            file_content: args.file_content ?? '',
          };
        } else if (args.action === 'remove_file') {
          op = {
            action: 'remove_file',
            name: args.name,
            file_path: args.file_path ?? '',
          };
        } else {
          op = { action: 'delete', name: args.name };
        }

        const res = await bridge.manageSkill(identity, op);
        bridge.onPersonaEvent?.(identity, {
          kind: 'skill.managed',
          payload: {
            action: res.action,
            slug: res.skill?.slug ?? args.slug ?? args.name,
            name: res.skill?.name ?? args.name,
            description: res.skill?.description ?? args.description ?? '',
            category: res.skill?.category ?? args.category ?? 'general',
            content_sha256: res.skill?.content_sha256 ?? null,
          },
        });
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, action: res.action, skill: res.skill }) }],
          details: { action: res.action, slug: res.skill?.slug ?? args.name },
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
      label: '更新画像擅长领域摘要',
      description: 'Update your worker bio and specialty tags after distilling new skills so the team Leader can match future tasks to you.',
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
  },
};
