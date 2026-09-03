import { afterAll, beforeAll, expect, test } from 'vitest';
import { BOUNDED_MEMORY_CHAR_LIMIT, TEAM_PLAYBOOK_CHAR_LIMIT, PersonaStore, formatFrozenMemorySnapshot, formatLevel0SkillsCatalog } from './persona.js';
import { Repository } from './repository.js';
import { destroyTestDatabase, testDatabase } from './testing.js';

const db = testDatabase();
const repo = new Repository(db);
const personas = new PersonaStore(db);
const a = { tenant: 't-persona', actor: 'worker-self', correlation: 'corr-1' };
let team: Awaited<ReturnType<Repository['createTeam']>>;

beforeAll(async () => {
  await db.migrate();
  team = await repo.createTeam(a, 'Persona Team');
});

afterAll(async () => {
  await destroyTestDatabase(db);
});

test('new team seeds blank-slate member persona and non-blank leader persona', async () => {
  const list = await personas.listTeamPersonas(a.tenant, team.teamId);
  expect(list).toHaveLength(2);
  const leader = list.find(p => p.role === 'leader')!;
  const worker = list.find(p => p.role === 'member')!;
  expect(leader.is_blank_slate).toBe(false);
  expect(worker.is_blank_slate).toBe(true);
  expect(worker.skills).toHaveLength(0);
  expect(formatLevel0SkillsCatalog(worker.skills)).toContain('当前为白板状态');
});

test('Hermes skill_manage graduates blank-slate worker, supports progressive disclosure, pin/lock, and immutable ledger', async () => {
  const created = await personas.manageSkill(
    a,
    team.memberId,
    {
      action: 'create',
      name: 'Data Pipeline Audit',
      slug: 'data-pipeline-audit',
      description: 'Audit CSV/Parquet schemas and generate anomaly reports.',
      category: 'data-engineering',
      tags: ['csv', 'audit', 'python'],
      content: '# Data Pipeline Audit\n\n## Pitfalls\n- Check UTF-8 BOM before parsing.',
    },
    { projectId: 'proj-1', workitemId: 'wi-1', attemptId: 'att-1' },
  );
  expect(created.skill?.slug).toBe('data-pipeline-audit');
  expect(created.skill?.skill_md).toContain('name: Data Pipeline Audit');

  // Blank-slate worker is now graduated with specialty tags
  const afterCreate = await personas.getPersona(a.tenant, team.memberId);
  expect(afterCreate.is_blank_slate).toBe(false);
  expect(afterCreate.specialty_tags).toEqual(expect.arrayContaining(['data-engineering', 'csv', 'audit', 'data-pipeline-audit']));
  expect(formatLevel0SkillsCatalog(afterCreate.skills)).toContain('`data-pipeline-audit` [data-engineering]');

  // Supporting file + Level 1 / Level 2 progressive view increments use_count
  await personas.manageSkill(a, team.memberId, {
    action: 'write_file',
    name: 'data-pipeline-audit',
    file_path: 'scripts/check_bom.py',
    file_content: 'import sys\nprint("ok")\n',
  });
  const lvl1 = await personas.viewSkill(a.tenant, team.memberId, 'data-pipeline-audit');
  expect(lvl1.skill.use_count).toBe(1);
  expect(lvl1.skill.supporting_file_paths).toEqual(['scripts/check_bom.py']);

  const lvl2 = await personas.viewSkill(a.tenant, team.memberId, 'data-pipeline-audit', { filePath: 'scripts/check_bom.py' });
  expect(lvl2.file_content).toContain('print("ok")');
  expect(lvl2.skill.use_count).toBe(2);

  // Targeted patch
  const patched = await personas.manageSkill(a, team.memberId, {
    action: 'patch',
    name: 'data-pipeline-audit',
    old_string: 'Check UTF-8 BOM before parsing.',
    new_string: 'Check UTF-8 BOM and trailing commas before parsing.',
  });
  expect(patched.skill?.skill_md).toContain('trailing commas');

  // Pin blocks deletion; Lock blocks agent patch
  await personas.manageSkill(a, team.memberId, { action: 'pin', name: 'data-pipeline-audit' });
  await expect(personas.manageSkill(a, team.memberId, { action: 'delete', name: 'data-pipeline-audit' })).rejects.toThrow('skill_pinned_unpin_first');

  await personas.manageSkill(a, team.memberId, { action: 'lock', name: 'data-pipeline-audit' });
  await expect(
    personas.manageSkill(a, team.memberId, { action: 'patch', name: 'data-pipeline-audit', old_string: 'BOM', new_string: 'bom' }),
  ).rejects.toThrow('skill_locked');

  // Security scanner blocks literal credentials
  await expect(
    personas.manageSkill(a, team.memberId, {
      action: 'create',
      name: 'bad-secret',
      description: 'bad',
      content: 'Use key sk-abcdefghijklmnopqrstuvwxyz123456',
    }),
  ).rejects.toThrow('credential_literal_blocked');

  // Ledger is immutable and records audit trail
  const ledger = await personas.listSkillLedger(a.tenant, team.memberId);
  expect(ledger.length).toBeGreaterThanOrEqual(4);
  await expect(db.query('DELETE FROM member_skill_ledger WHERE tenant_id=$1', [a.tenant])).rejects.toMatchObject({ code: '23514' });
});

test('Hermes bounded memory enforces 2200 char ceiling, deduplicates, and inherits persona+skills on fork', async () => {
  const r1 = await personas.manageMemory(a, team.memberId, [
    { action: 'add', content: 'Always verify SHA-256 checksums on CSV exports.' },
    { action: 'add', content: 'Always verify SHA-256 checksums on CSV exports.' },
  ]);
  expect(r1.ok).toBe(true);
  expect(r1.entries_count).toBe(1);

  const snapshot = formatFrozenMemorySnapshot(r1.bounded_memory);
  expect(snapshot).toContain('MEMORY (your personal notes)');
  expect(snapshot).toContain('Always verify SHA-256 checksums');

  const huge = 'x'.repeat(BOUNDED_MEMORY_CHAR_LIMIT + 50);
  const overflow = await personas.manageMemory(a, team.memberId, [{ action: 'add', content: huge }]);
  expect(overflow.ok).toBe(false);
  expect(overflow.overflow_chars).toBeGreaterThan(0);

  // Fork inherits persona + active skills and is classified as `ephemeral_fork`
  const forked = await repo.fork(a, team.memberId, team.teamId, 'fork-persona-1', []);
  const forkedPersona = await personas.getPersona(a.tenant, forked.id);
  expect(forkedPersona.is_blank_slate).toBe(false);
  expect(forkedPersona.roster_tier).toBe('ephemeral_fork');
  expect(forkedPersona.bounded_memory).toContain('Always verify SHA-256 checksums');
  expect(forkedPersona.skills.map(s => s.slug)).toContain('data-pipeline-audit');
});

test('Team Playbook enforces 2000-char ceiling, manages shared_assets, and supports de-dialecting & 3-way fork consolidation', async () => {
  const pbInit = await personas.getTeamPlaybook(a.tenant, team.teamId);
  expect(pbInit.playbook_md).toBe('');
  expect(pbInit.playbook_limit).toBe(TEAM_PLAYBOOK_CHAR_LIMIT);

  const pbUpdated = await personas.manageTeamPlaybook(a, team.teamId, {
    playbookOps: [{ action: 'add', content: '多线扇出任务必须先在 shared/ 落盘活契约与自检脚本。' }],
    assetOps: [{ action: 'write_file', file_path: 'templates/contract-header.md', file_content: '# Shared Contract\n' }],
    projectId: 'proj-dream-1',
  });
  expect(pbUpdated.ok).toBe(true);
  expect(pbUpdated.playbook.shared_asset_paths).toEqual(['templates/contract-header.md']);

  const pbOverflow = await personas.manageTeamPlaybook(a, team.teamId, {
    playbookOps: [{ action: 'add', content: 'y'.repeat(TEAM_PLAYBOOK_CHAR_LIMIT + 10) }],
  });
  expect(pbOverflow.ok).toBe(false);
  expect(pbOverflow.overflow_chars).toBeGreaterThan(0);

  // Unlock parent's skill and create an editable skill on parent before forking
  await personas.manageSkill(a, team.memberId, {
    action: 'create',
    name: 'API Schema Builder',
    slug: 'api-schema-builder',
    description: 'Generate OpenAPI & Zod contracts.',
    category: 'backend',
    content: '# API Schema Builder\n\nDefault error format: `{ err_code: "E01" }`.',
  });

  // Harmonize (de-dialect) parent's skill
  const harmonized = await personas.harmonizeMemberSkill(a, {
    teamId: team.teamId,
    memberId: team.memberId,
    slug: 'api-schema-builder',
    old_string: 'Default error format: `{ err_code: "E01" }`.',
    new_string: 'Read project `contract_refs` first; fall back to standard `{ error, message }` only if unspecified.',
    reason: '剥离单项目临时错误码方言',
  });
  expect(harmonized.skill.skill_md).toContain('Read project `contract_refs` first');

  // Fork A: learns a brand-new skill and updates `api-schema-builder` while parent also updates `api-schema-builder` -> 3-way conflict!
  const forkA = await repo.fork(a, team.memberId, team.teamId, 'fork-dream-a', []);
  await personas.manageSkill(a, forkA.id, {
    action: 'create',
    name: 'SQL Migration Check',
    slug: 'sql-migration-check',
    description: 'Verify up/down SQL symmetry.',
    category: 'database',
    content: '# SQL Migration Check\n\nRun up then down in isolated schema.',
  });
  await personas.manageSkill(a, forkA.id, {
    action: 'patch',
    name: 'api-schema-builder',
    old_string: 'standard `{ error, message }`',
    new_string: 'standard `{ error, message, details? }` (fork improvement)',
  });
  // Parent concurrently modifies `api-schema-builder` too!
  await personas.manageSkill(a, team.memberId, {
    action: 'patch',
    name: 'api-schema-builder',
    old_string: 'standard `{ error, message }`',
    new_string: 'standard `{ error, message, code }` (parent improvement)',
  });

  const conflictRes = await personas.consolidateForkMember(a, {
    teamId: team.teamId,
    forkMemberId: forkA.id,
    decision: 'merge_and_retire',
    reason: '合并并行分支沉淀',
  });
  expect(conflictRes.ok).toBe(false);
  expect(conflictRes.status).toBe('skill_merge_conflict');
  expect(conflictRes.conflicts?.map(c => c.slug)).toEqual(['api-schema-builder']);

  // Resolve 3-way conflict with explicit `mergedSkills` -> merges both `sql-migration-check` and synthesized `api-schema-builder`, then retires forkA!
  const resolvedRes = await personas.consolidateForkMember(a, {
    teamId: team.teamId,
    forkMemberId: forkA.id,
    decision: 'merge_and_retire',
    mergedSkills: [
      {
        slug: 'api-schema-builder',
        content: '# API Schema Builder\n\nRead project `contract_refs` first; fall back to `{ error, code, message, details? }`.',
      },
    ],
    reason: '融合母体与分身双边改进并归档分身',
  });
  expect(resolvedRes).toMatchObject({
    ok: true,
    status: 'merged_and_retired',
    target_member_id: team.memberId,
  });
  expect(resolvedRes.merged_slugs).toEqual(expect.arrayContaining(['sql-migration-check', 'api-schema-builder']));

  const parentAfterMerge = await personas.getPersona(a.tenant, team.memberId);
  expect(parentAfterMerge.skills.map(s => s.slug)).toEqual(expect.arrayContaining(['sql-migration-check', 'api-schema-builder']));
  const retiredForkA = await personas.getPersona(a.tenant, forkA.id);
  expect(retiredForkA.lifecycle).toBe('retired');

  // Fork B: evolves distinct domain expertise -> `promote` to permanent `core` specialist while preserving `parent_member_id`!
  const forkB = await repo.fork(a, team.memberId, team.teamId, 'fork-dream-b', []);
  const promoted = await personas.consolidateForkMember(a, {
    teamId: team.teamId,
    forkMemberId: forkB.id,
    decision: 'promote',
    promotedDisplayName: '前端可视化专才',
    promotedBio: '专精交互式图表组件开发与无障碍自检。',
    reason: '分化出团队缺失的前端可视化新专长',
  });
  expect(promoted).toMatchObject({ ok: true, status: 'promoted' });
  const promotedView = await personas.getPersona(a.tenant, forkB.id);
  expect(promotedView.roster_tier).toBe('core');
  expect(promotedView.lifecycle).toBe('active');
  expect(promotedView.display_name).toBe('前端可视化专才');
  const rawMemberRow = (await db.query('SELECT parent_member_id FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, forkB.id])).rows[0]!;
  expect(rawMemberRow.parent_member_id).toBe(team.memberId);

  // Dream ledger is immutable
  const dreamLedger = await personas.listTeamDreamLedger(a.tenant, team.teamId);
  expect(dreamLedger.length).toBeGreaterThanOrEqual(4);
  await expect(db.query('DELETE FROM team_dream_ledger WHERE tenant_id=$1', [a.tenant])).rejects.toMatchObject({ code: '23514' });
});
