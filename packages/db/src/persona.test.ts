import { afterAll, beforeAll, expect, test } from 'vitest';
import { LEADER_DISPLAY_NAMES, WORKER_DISPLAY_NAMES } from './member-names.js';
import { BOUNDED_MEMORY_CHAR_LIMIT, MAX_ACTIVE_NOTES_PER_MEMBER, MAX_ACTIVE_SKILLS_PER_MEMBER, TEAM_PLAYBOOK_CHAR_LIMIT, PersonaStore, formatFrozenMemorySnapshot, formatLevel0SkillsCatalog, parseRosterTier } from './persona.js';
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
  expect(formatLevel0SkillsCatalog(worker.skills)).toContain('当前暂无已沉淀技能');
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

test('Step 1: CoW fork duplicates zero physical skill rows, bounded slots enforce cap, pruneMemberSkill archives/merges, and playbook blocks style lockdown', async () => {
  const freshTeam = await repo.createTeam(a, 'Step1 Guard Team');
  const workerId = freshTeam.memberId;

  // Fill worker up to MAX_ACTIVE_SKILLS_PER_MEMBER
  for (let i = 0; i < MAX_ACTIVE_SKILLS_PER_MEMBER; i++) {
    await personas.manageSkill(a, workerId, {
      action: 'create',
      slug: `cap-skill-${i}`,
      name: `Cap Skill ${i}`,
      description: `Focused skill number ${i}.`,
      category: 'analysis',
      content: `# Cap Skill ${i}\n\nReusable method ${i}.`,
    });
  }

  // Creating one more skill beyond slot limit is rejected with actionable error
  await expect(
    personas.manageSkill(a, workerId, {
      action: 'create',
      slug: 'cap-skill-overflow',
      name: 'Overflow Skill',
      description: 'Should be rejected when slots are full.',
      content: '# Overflow',
    }),
  ).rejects.toThrow('Active skill slot limit reached');

  // CoW fork creates ZERO duplicate rows in `member_skills`, yet transparently exposes parent's active skills
  const cowFork = await repo.fork(a, workerId, freshTeam.teamId, 'cow-fork-zero-dup', []);
  const rawForkSkillCount = Number(
    (await db.query('SELECT count(*)::int AS n FROM member_skills WHERE tenant_id=$1 AND member_id=$2', [a.tenant, cowFork.id])).rows[0]!.n,
  );
  expect(rawForkSkillCount).toBe(0);
  const forkPersona = await personas.getPersona(a.tenant, cowFork.id);
  expect(forkPersona.skills).toHaveLength(MAX_ACTIVE_SKILLS_PER_MEMBER);
  // Viewing inherited skill during execution increments parent's use_count
  const viewed = await personas.viewSkill(a.tenant, cowFork.id, 'cap-skill-0', { recordUse: true });
  expect(viewed.skill.use_count).toBe(1);
  const parentCheck = await personas.viewSkill(a.tenant, workerId, 'cap-skill-0', { recordUse: false });
  expect(parentCheck.skill.use_count).toBe(1);

  // Team Dream `pruneMemberSkill`: merge cap-skill-1 into cap-skill-0, then archive cap-skill-2
  await personas.viewSkill(a.tenant, workerId, 'cap-skill-1', { recordUse: true });
  const merged = await personas.pruneMemberSkill(a, {
    teamId: freshTeam.teamId,
    memberId: workerId,
    action: 'merge',
    slug: 'cap-skill-1',
    mergeIntoSlug: 'cap-skill-0',
    mergedContent: '# Cap Skill 0+1\n\nMerged canonical method.',
    reason: '合并重复方法并归档冗余词条',
  });
  expect(merged.ok).toBe(true);
  expect(merged.target_skill?.use_count).toBe(2);
  expect(merged.remaining_active_count).toBe(MAX_ACTIVE_SKILLS_PER_MEMBER - 1);

  const archived = await personas.pruneMemberSkill(a, {
    teamId: freshTeam.teamId,
    memberId: workerId,
    action: 'archive',
    slug: 'cap-skill-2',
    reason: '零调用僵尸技能归档释放槽位',
  });
  expect(archived.ok).toBe(true);
  expect(archived.remaining_active_count).toBe(MAX_ACTIVE_SKILLS_PER_MEMBER - 2);

  // Slot is now free: creating a new skill succeeds
  const createdAfterPrune = await personas.manageSkill(a, workerId, {
    action: 'create',
    slug: 'cap-skill-fresh',
    name: 'Fresh Skill',
    description: 'Now fits within bounded slot budget.',
    content: '# Fresh Skill\n\nClean method.',
  });
  expect(createdAfterPrune.skill?.slug).toBe('cap-skill-fresh');

  // Playbook anti-style-lockdown & domain-dialect guard rejects banning bullet lists or forcing audit jargon globally
  const badStylePb = await personas.manageTeamPlaybook(a, freshTeam.teamId, {
    playbookOps: [{ action: 'add', content: '深度交付物不以要点清单替代论证，全篇保持大段论述。' }],
  });
  expect(badStylePb.ok).toBe(false);
  const badJargonPb = await personas.manageTeamPlaybook(a, freshTeam.teamId, {
    playbookOps: [{ action: 'add', content: '所有对比必须单列分母不可通约并建立证据分层台账。' }],
  });
  expect(badJargonPb.ok).toBe(false);
});

test('Org Self-Evolution v2.1: 3-tier roster, skill-gated profile updates, atomic skill batch, clean playbook, notes->skill, leader lessons, pure dossier, merge_and_retire skill archival', async () => {
  const v2Team = await repo.createTeam(a, 'V2.1 Evolution Team');
  const leaderPersona = await personas.getPersona(a.tenant, v2Team.leaderId);
  const firstMember = await personas.getPersona(a.tenant, v2Team.memberId);
  expect(LEADER_DISPLAY_NAMES).toContain(leaderPersona.display_name);
  expect(WORKER_DISPLAY_NAMES).toContain(firstMember.display_name);
  expect(MAX_ACTIVE_NOTES_PER_MEMBER).toBeGreaterThanOrEqual(80);
  expect(firstMember.is_blank_slate).toBe(true);
  expect(firstMember.roster_tier).toBe('reserve');

  // Legacy 'probationary' DB values fold cleanly to 'core'
  expect(parseRosterTier('probationary')).toBe('core');

  // 1. Invariant: 0-skill worker CANNOT write specialty bio/tags via self-service (`requireActiveSkillForIdentity: true`)
  await expect(
    personas.updateProfile(
      a,
      v2Team.memberId,
      { bio: '尚无技能就写自我介绍', specialty_tags: ['premature'] },
      { requireActiveSkillForIdentity: true },
    ),
  ).rejects.toMatchObject({ code: 'persona_profile_requires_skill' });

  // Even after adding working notes (0 skills), worker stays reserve & blank_slate
  const addedNote = await personas.manageNote(
    a,
    v2Team.memberId,
    {
      action: 'add',
      topic: 'SEC 10-K 财年口径对齐踩坑',
      content: '对比苹果与微软财报时，必须先统一自然年与财年截止月份，避免 Q4 错位。',
      tags: ['sec', 'finance'],
    },
    { projectId: 'proj-alpha' },
  );
  expect(addedNote.ok).toBe(true);
  expect(addedNote.note?.verified_project_ids).toEqual(['proj-alpha']);
  expect((await personas.getPersona(a.tenant, v2Team.memberId)).roster_tier).toBe('reserve');
  expect((await personas.getPersona(a.tenant, v2Team.memberId)).is_blank_slate).toBe(true);

  const searched = await personas.searchMemberNotes(a, v2Team.memberId, {
    query: '财年口径',
    projectId: 'proj-beta',
  });
  expect(searched).toHaveLength(1);
  expect(searched[0]!.hit_count).toBe(1);
  expect(searched[0]!.verified_project_ids).toEqual(['proj-alpha', 'proj-beta']);

  // Direct lookup by 8-char short note_id prefix (Level-0 catalog -> Level-1 body fetch)
  const shortPrefix = addedNote.note!.id.slice(0, 8);
  const byPrefix = await personas.searchMemberNotes(a, v2Team.memberId, {
    noteId: shortPrefix,
    projectId: 'proj-gamma',
  });
  expect(byPrefix).toHaveLength(1);
  expect(byPrefix[0]!.id).toBe(addedNote.note!.id);
  expect(byPrefix[0]!.hit_count).toBe(2);
  expect(byPrefix[0]!.verified_project_ids).toEqual(['proj-alpha', 'proj-beta', 'proj-gamma']);
  const missingById = await personas.searchMemberNotes(a, v2Team.memberId, { noteId: '00000000' });
  expect(missingById).toHaveLength(0);

  // `manageNote` also resolves unique 8-char short note_id prefixes directly (matches working notes catalog format)
  const updatedByPrefix = await personas.manageNote(
    a,
    v2Team.memberId,
    {
      action: 'update',
      note_id: shortPrefix,
      append_content: '补充：若遇 52/53 周财年，同时标注周数差异。',
    },
    { projectId: 'proj-gamma' },
  );
  expect(updatedByPrefix.ok).toBe(true);
  expect(updatedByPrefix.note?.id).toBe(addedNote.note!.id);
  expect(updatedByPrefix.note?.content).toContain('52/53 周财年');
  await expect(
    personas.manageNote(a, v2Team.memberId, { action: 'archive', note_id: shortPrefix.slice(0, 3) }),
  ).rejects.toThrow('note_not_found');

  // 2. Promoting note -> SKILL.md auto-graduates reserve -> core directly (also accepting 8-char prefix)!
  const promoted = await personas.manageNote(
    a,
    v2Team.memberId,
    {
      action: 'promote',
      note_id: shortPrefix,
      slug: 'fiscal-year-normalization',
      name: 'Fiscal Year Normalization',
      description: '跨公司财报口径与财年错位标准化核验方法。',
      category: 'finance',
      content: '# Fiscal Year Normalization\n\n1. Align calendar quarters before YoY/QoQ comparisons.',
    },
    { projectId: 'proj-beta' },
  );
  expect(promoted.ok).toBe(true);
  expect(promoted.note?.status).toBe('promoted');
  expect(promoted.note?.promoted_skill_slug).toBe('fiscal-year-normalization');
  expect(promoted.promoted_skill?.slug).toBe('fiscal-year-normalization');
  expect((await personas.getPersona(a.tenant, v2Team.memberId)).roster_tier).toBe('core');
  expect((await personas.getPersona(a.tenant, v2Team.memberId)).is_blank_slate).toBe(false);

  // Now that >=1 active skill exists, self-service profile update succeeds & custom profile is preserved across later skill edits
  const afterProfile = await personas.updateProfile(
    a,
    v2Team.memberId,
    {
      display_name: '数据架构专才',
      bio: '擅长时序数据分析、口径核验与可视化交叉校验。',
      specialty_tags: ['timeseries', 'data-verification'],
    },
    { requireActiveSkillForIdentity: true },
  );
  expect(afterProfile.roster_tier).toBe('core');
  expect(afterProfile.bio).toBe('擅长时序数据分析、口径核验与可视化交叉校验。');

  // 3. Hermes atomic batch `manageSkillBatch`: create + write_file succeeds atomically; error rolls back whole batch!
  const batchOk = await personas.manageSkillBatch(a, v2Team.memberId, [
    {
      action: 'create',
      slug: 'quantitative-benchmarking',
      name: 'Quantitative Benchmarking',
      description: '类级量化基准分析方法论',
      category: 'finance',
      content: '# Quantitative Benchmarking\n\nSee references/ratios.md.',
    },
    {
      action: 'write_file',
      name: 'quantitative-benchmarking',
      file_path: 'references/ratios.md',
      file_content: '# Ratio Definitions\nROE = Net Income / Equity',
    },
  ]);
  expect(batchOk.results).toHaveLength(2);
  const viewedRef = await personas.viewSkill(a.tenant, v2Team.memberId, 'quantitative-benchmarking', { filePath: 'references/ratios.md' });
  expect(viewedRef.file_content).toContain('ROE = Net Income / Equity');

  // Atomic rollback check: second op fails -> first op's create must NOT persist
  await expect(
    personas.manageSkillBatch(a, v2Team.memberId, [
      {
        action: 'create',
        slug: 'rolled-back-skill',
        name: 'Rolled Back',
        description: 'Should be rolled back',
        content: '# Should not exist',
      },
      {
        action: 'patch',
        name: 'rolled-back-skill',
        old_string: 'NON_EXISTENT_SUBSTRING',
        new_string: 'BOOM',
      },
    ]),
  ).rejects.toThrow('skill_patch_target_not_found');
  expect((await personas.listSkills(a.tenant, v2Team.memberId)).some(s => s.slug === 'rolled-back-skill')).toBe(false);

  // Verify custom bio & specialty_tags were NOT overwritten by syncProfileSpecialtiesTx
  const afterSkill = await personas.getPersona(a.tenant, v2Team.memberId);
  expect(afterSkill.bio).toBe('擅长时序数据分析、口径核验与可视化交叉校验。');
  expect(afterSkill.specialty_tags).toEqual(['timeseries', 'data-verification']);
  expect(afterSkill.skills[0]!.skill_md_chars).toBeGreaterThan(20);

  // 4. Clean Team Playbook rendering: zero bare `§` characters on add/patch!
  const pb1 = await personas.manageTeamPlaybook(a, v2Team.teamId, {
    playbookOps: [
      { action: 'add', content: '原则一：并行分支提前对齐核心输入口径。' },
      { action: 'add', content: '原则二：最终交付报告面向终端读者，不残留内部编号。' },
    ],
  });
  expect(pb1.ok).toBe(true);
  expect(pb1.playbook.playbook_md).not.toContain('§');
  expect(pb1.playbook.playbook_md).toContain('原则一');
  expect(pb1.playbook.playbook_md).toContain('原则二');

  // 5. Pure dossier MUST exclude runtime metrics (`use_count`, pass rate, latency)
  const dossier = await personas.getMemberDossier(a.tenant, v2Team.teamId, v2Team.memberId);
  expect(dossier.display_name).toBe('数据架构专才');
  expect(dossier.roster_tier).toBe('core');
  expect(dossier.skills).toHaveLength(2);
  expect('use_count' in dossier.skills[0]!).toBe(false);

  // 6. Leader independent management lessons
  const lessonsRes = await personas.manageLeaderLessons(a, {
    teamId: v2Team.teamId,
    projectId: 'proj-beta',
    operations: [
      { action: 'add', category: 'decomposition', lesson: '两步简单研究任务不必拆成 5 个子项，避免合流开销大于并行收益。' },
      { action: 'add', category: 'expectation', lesson: '派单时写清“交付边界与校验方式”，减少返工。' },
    ],
  });
  expect(lessonsRes.changed).toBe(2);
  expect(lessonsRes.lessons).toHaveLength(2);
  const updatedLessons = await personas.manageLeaderLessons(a, {
    teamId: v2Team.teamId,
    operations: [{ action: 'archive', lesson_id: lessonsRes.lessons[0]!.id }],
  });
  expect(updatedLessons.lessons).toHaveLength(1);

  // 7. Reserve pool replenishment + natural Chinese name de-duplication + merge_and_retire (transfers skills+notes AND archives source member's skills!)
  const rep = await personas.replenishReservePool(a, v2Team.teamId, { minReserve: 2 });
  expect(rep.created_member_ids).toHaveLength(2);
  expect(rep.current_reserve_count).toBe(2);
  const repNames = await Promise.all(rep.created_member_ids.map(mid => personas.getPersona(a.tenant, mid).then(p => p.display_name)));
  for (const nm of repNames) {
    expect(WORKER_DISPLAY_NAMES).toContain(nm);
    expect(nm).not.toContain('储备成员');
  }
  expect(new Set(repNames).size).toBe(2);

  // Give second member a note + skill -> auto graduates straight to `core`, then merge_and_retire into first core member
  const secondId = rep.created_member_ids[0]!;
  await personas.manageNote(a, secondId, {
    action: 'add',
    topic: '跨数据源去重经验',
    content: '优先保留官方监管披露，其次学术预印本。',
    tags: ['dedup'],
  });
  await personas.manageSkill(a, secondId, {
    action: 'create',
    slug: 'source-deduplication',
    name: 'Source Deduplication',
    description: '多来源引用冲突消解与优先级排序。',
    content: '# Source Deduplication\n\nOfficial filings override blogs.',
  });
  expect((await personas.getPersona(a.tenant, secondId)).roster_tier).toBe('core');

  const mergedRoster = await personas.manageTeamRoster(a, {
    teamId: v2Team.teamId,
    action: 'merge_and_retire',
    memberId: secondId,
    targetMemberId: v2Team.memberId,
    reason: '两人在数据核验方向重合，合岗并人保持精干编制',
  });
  expect(mergedRoster.ok).toBe(true);
  expect(mergedRoster.status).toBe('merged_and_retired');
  expect(mergedRoster.merged_slugs).toEqual(['source-deduplication']);
  expect(mergedRoster.transferred_notes).toBe(1);
  expect((await personas.getPersona(a.tenant, secondId)).lifecycle).toBe('retired');
  // Invariant: retired source member must have ZERO active skills left!
  const orphanActiveSkills = await personas.listSkills(a.tenant, secondId);
  expect(orphanActiveSkills.filter(s => s.status === 'active')).toHaveLength(0);
  const transferred = await personas.listMemberNotes(a.tenant, v2Team.memberId);
  expect(transferred.some(n => n.topic === '跨数据源去重经验')).toBe(true);
});
