import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { FilePmFixture, LocalObjectStore, ProjectWorkspaceVfs } from '@harness/adapters';
import { ToolFixture } from '../../../packages/adapters/src/fixtures.js';
import type { Actor } from '@harness/contracts';
import { PersonaStore } from '@harness/db';
import { formatRankCode, formatRankTierLabel, rankSublevel, rankTier } from '@harness/domain';
import { destroyTestDatabase, testDatabase } from '../../../packages/db/src/testing.js';
import { HttpHarnessClient } from '../../api/src/client.js';
import { FakePiEngine, type EngineContext, type EngineResult } from '../../worker/src/engine.js';
import { PiWorker } from '../../worker/src/worker.js';
import { buildHarnessApp } from './app.js';
import { HarnessService } from './gateway.js';
import { evaluateDreamTriggers, type ProjectHealthReport } from './leader/health-report.js';
import { FixtureLeaderPlanner } from './leader/fixture-planner.js';
import { intakePlaneProject } from './plane-intake.js';

let root = '';
let db: ReturnType<typeof testDatabase>;
let app: ReturnType<typeof buildHarnessApp>;
let service: HarnessService;
let workerClient: HttpHarnessClient;
let personas: PersonaStore;

const TENANT = 'v24-lab';
const ACTOR: Actor = { tenant: TENANT, id: 'u1', role: 'user', projects: ['*'], canApprove: true, canCreateProjects: true };
const AUDIT = { tenant: TENANT, actor: 'u1', correlation: 'corr-v24' };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-v24-'));
  process.env.VFS_ROOT = root;
  process.env.MAX_ACTIVE_ATTEMPTS = '6';
  db = testDatabase();
  await db.migrate();
  personas = new PersonaStore(db);
  service = new HarnessService({
    db,
    pm: new FilePmFixture(join(root, 'pm.json')),
    tools: new ToolFixture(),
    objects: new LocalObjectStore(join(root, 'objects')),
    leaderPlanner: new FixtureLeaderPlanner(),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  app = buildHarnessApp(service, {
    worker: { kind: 'worker', tenant: TENANT, id: 'worker-1' },
    api: { kind: 'api', tenant: TENANT, id: 'api' },
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  workerClient = new HttpHarnessClient(url, 'worker');
});

afterEach(async () => {
  await service.settleLeaderPlans();
  await app.close();
  await destroyTestDatabase(db);
  await rm(root, { recursive: true, force: true });
});

async function seedCoreSpecialist(teamId: string, id: string, displayName: string, rankLevel = 1): Promise<void> {
  await db.query(
    `INSERT INTO members(tenant_id, id, team_id, role, actor_id, correlation_id, lifecycle)
     VALUES($1, $2, $3, 'member', $4, $5, 'active')`,
    [TENANT, id, teamId, `actor-${id}`, `corr-${id}`],
  );
  await db.query(
    `INSERT INTO member_profiles(tenant_id, member_id, display_name, bio, specialty_tags, roster_tier, rank_level, actor_id, correlation_id)
     VALUES($1, $2, $3, $4, $5::text[], 'core', $6, $7, $8)`,
    [TENANT, id, displayName, `${displayName} 专精档案`, ['research'], rankLevel, `actor-${id}`, `corr-${id}`],
  );
  const created = await personas.manageSkill(AUDIT, id, {
    action: 'create',
    name: `${id}-skill`,
    description: `${displayName} 的专有方法论`,
    category: 'research',
    content: `---\nname: ${displayName}方法\ndescription: ${displayName}专有框架\ncategory: research\ntags: [research]\n---\n\n# ${displayName}方法\n实战步骤内容`,
  });
  await personas.manageSkill(AUDIT, id, {
    action: 'write_file',
    name: created.skill!.slug,
    file_path: 'references/ref.md',
    file_content: `${displayName} 参考细节`,
  });
  await personas.manageNote(AUDIT, id, {
    action: 'add',
    topic: `${displayName}避坑笔记`,
    content: `${displayName} 总结的关键实证口径`,
    tags: ['pitfall'],
  });
}

describe('Org Self-Evolution v2.4: Rank Tier Isolation, Parallel N->1 Handover, Two-Layer Dream, Concurrency & Snapshot Isolation', () => {
  test('Decision 1: Rank tier/sublevel math + Leader dossier strictly hides sublevel + cross-tier merge direction guard', async () => {
    expect(rankTier(1)).toBe(1);
    expect(rankSublevel(1)).toBe(1);
    expect(formatRankCode(1)).toBe('1-1');
    expect(rankTier(3)).toBe(1);
    expect(rankSublevel(3)).toBe(3);
    expect(formatRankCode(3)).toBe('1-3');
    expect(rankTier(4)).toBe(2);
    expect(rankSublevel(4)).toBe(1);
    expect(formatRankCode(4)).toBe('2-1');
    expect(formatRankTierLabel(4)).toBe('2段');

    const p = await intakePlaneProject(service, ACTOR, { plane_project_id: 'p-rank', name: '段位测试', auto_start_planning: false }, 'ik-rank');
    await seedCoreSpecialist(p.team_id, 'm-t1-a', '一段甲', 2); // 1-2 (1段)
    await seedCoreSpecialist(p.team_id, 'm-t2-a', '二段乙', 5); // 2-2 (2段)

    // Leader dossier MUST expose rank_tier & rank_tier_label ONLY, never rank_level / rank_sublevel / rank_code
    const dossier = await personas.getMemberDossier(TENANT, p.team_id, 'm-t2-a');
    expect(dossier.rank_tier).toBe(2);
    expect(dossier.rank_tier_label).toBe('2段');
    expect('rank_level' in dossier).toBe(false);
    expect('rank_sublevel' in dossier).toBe(false);
    expect('rank_code' in dossier).toBe(false);

    // Higher-tier (2段) -> Lower-tier (1段) MUST be forbidden!
    await expect(
      personas.planMergeHandoverGroup(AUDIT, {
        teamId: p.team_id,
        projectId: p.project_id,
        dreamAttemptId: 'dream-att-1',
        targetMemberId: 'm-t1-a',
        sourceMemberIds: ['m-t2-a'],
        roleExpectation: '非法逆向合并',
        reason: 'test',
      }),
    ).rejects.toThrow('cross_tier_merge_direction_forbidden');

    // Lower-tier (1段) -> Higher-tier (2段) MUST be allowed!
    const planned = await personas.planMergeHandoverGroup(AUDIT, {
      teamId: p.team_id,
      projectId: p.project_id,
      dreamAttemptId: 'dream-att-1',
      targetMemberId: 'm-t2-a',
      sourceMemberIds: ['m-t1-a'],
      roleExpectation: '二段吸收一段研究方法',
      reason: 'test',
    });
    expect(planned.group.status).toBe('pending');
    expect(planned.target_member_id).toBe('m-t2-a');
  });

  test('Decision 2 & 3: Parallel disjoint N->1 handover groups (one succeeds atomically, one fails with ZERO retirement) + Two-Layer Dream baseline refresh', async () => {
    const p = await intakePlaneProject(service, ACTOR, { plane_project_id: 'p-merge', name: '并行合岗与两层做梦', auto_start_planning: false }, 'ik-merge');
    await seedCoreSpecialist(p.team_id, 'm-tA', '主干甲', 1);
    await seedCoreSpecialist(p.team_id, 'm-sA1', '源甲一', 1);
    await seedCoreSpecialist(p.team_id, 'm-sA2', '源甲二', 1);
    await seedCoreSpecialist(p.team_id, 'm-tB', '主干乙', 1);
    await seedCoreSpecialist(p.team_id, 'm-sB1', '源乙一', 1);

    // Check Two-Layer Dream trigger: active core >= 5 above baseline 0 => global_org_dream!
    const cleanReport: ProjectHealthReport = {
      project_id: p.project_id,
      team_id: p.team_id,
      business_workitem_count: 3,
      total_business_attempts: 3,
      active_worker_count: 3,
      first_pass_rate: 1,
      rework_count: 0,
      replan_count: 0,
      failure_count: 0,
      member_diagnostics: [],
      skill_diagnostics: [],
    };
    const triggerGlobal = evaluateDreamTriggers(cleanReport, {
      projectsSinceLastDream: 0,
      cadenceProjects: 3,
      activeCoreCount: 5,
      lastGlobalDreamCoreBaseline: 0,
    });
    expect(triggerGlobal.dream_mode).toBe('global_org_dream');

    const triggerProject = evaluateDreamTriggers(cleanReport, {
      projectsSinceLastDream: 0,
      cadenceProjects: 3,
      activeCoreCount: 4,
      lastGlobalDreamCoreBaseline: 0,
    });
    expect(triggerProject.dream_mode).toBe('project_dream');

    // Plan Group A (2->1) and Group B (1->1) in parallel; verify overlapping group is rejected!
    const planA = await personas.planMergeHandoverGroup(AUDIT, {
      teamId: p.team_id,
      projectId: p.project_id,
      dreamAttemptId: 'dream-att-merge',
      targetMemberId: 'm-tA',
      sourceMemberIds: ['m-sA1', 'm-sA2'],
      roleExpectation: '吸收两位源同事的方法论，成长为综合研究主干',
      reason: '同域两源并一主干',
    });
    const planB = await personas.planMergeHandoverGroup(AUDIT, {
      teamId: p.team_id,
      projectId: p.project_id,
      dreamAttemptId: 'dream-att-merge',
      targetMemberId: 'm-tB',
      sourceMemberIds: ['m-sB1'],
      roleExpectation: '吸收源乙一的笔记并扩展覆盖范围',
      reason: '同域并岗',
    });
    await expect(
      personas.planMergeHandoverGroup(AUDIT, {
        teamId: p.team_id,
        projectId: p.project_id,
        dreamAttemptId: 'dream-att-merge',
        targetMemberId: 'm-tA',
        sourceMemberIds: ['m-sB1'],
        roleExpectation: '重复交叉组',
        reason: 'overlap',
      }),
    ).rejects.toThrow('merge_group_member_conflict');

    // Record global_org_dream completion so post-merge baseline sync triggers after both groups settle
    await personas.recordTeamDreamOutcome(AUDIT, p.team_id, { mode: 'completed', projectId: p.project_id, dreamMode: 'global_org_dream' });
    await db.query(
      `INSERT INTO project_events(tenant_id, project_id, kind, data, actor_id, correlation_id) VALUES($1, $2, 'team_dream_completed', '{"attempt_id":"dream-att-merge","dream_mode":"global_org_dream"}'::jsonb, 'u1', 'corr-v24')`,
      [TENANT, p.project_id],
    );

    // Tick merge scheduler: BOTH Group A and Group B must be dispatched concurrently!
    const dispatched = await service.tickTeamMerges('loop', TENANT);
    expect(dispatched.scheduled).toBe(2);

    // Custom engine: Group A succeeds (absorbs skills + notes), Group B fails!
    class SelectiveMergeEngine extends FakePiEngine {
      override async run(c: EngineContext): Promise<EngineResult> {
        if (c.manifest.role_intent === 'worker_merge_absorption' && c.manifest.workitem.id === `__merge__:${planB.group.id}`) {
          c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'error' } });
          return {
            tree: { header: { type: 'session', version: 3, id: c.manifest.attempt_id, timestamp: new Date().toISOString(), cwd: '/fixture' }, entries: [], active_leaf_id: null },
            aborted: false,
            stopReason: 'error',
            evidence: [],
          };
        }
        return super.run(c);
      }
    }
    const vfs = new ProjectWorkspaceVfs(root);
    const worker = new PiWorker(workerClient, new SelectiveMergeEngine(vfs), 'worker-1');
    while (await worker.runOnce()) { /* run both __merge__ attempts */ }

    // Settle merge groups via tickTeamMerges!
    await service.tickTeamMerges('loop', TENANT);

    const groups = await personas.listMergeHandoverGroups(TENANT, { teamId: p.team_id, projectId: p.project_id });
    const settledA = groups.find(g => g.id === planA.group.id)!;
    const settledB = groups.find(g => g.id === planB.group.id)!;
    expect(settledA.status).toBe('completed');
    expect(settledB.status).toBe('failed');

    // Group A assertions: Target A rank_level incremented 1 -> 2, BOTH sources retired, ALL source skills AND notes archived!
    const roster = await personas.listTeamPersonas(TENANT, p.team_id);
    const tA = roster.find(m => m.member_id === 'm-tA')!;
    const sA1 = roster.find(m => m.member_id === 'm-sA1')!;
    const sA2 = roster.find(m => m.member_id === 'm-sA2')!;
    expect(tA.rank_level).toBe(2);
    expect(tA.rank_code).toBe('1-2');
    expect(sA1.lifecycle).toBe('retired');
    expect(sA2.lifecycle).toBe('retired');
    expect(sA1.skills.filter(s => s.status === 'active')).toHaveLength(0);
    expect(sA2.skills.filter(s => s.status === 'active')).toHaveLength(0);
    expect(sA1.skills.every(s => s.status === 'archived')).toBe(true);
    expect(sA2.skills.every(s => s.status === 'archived')).toBe(true);
    expect(await personas.listMemberNotes(TENANT, 'm-sA1')).toHaveLength(0);
    expect(await personas.listMemberNotes(TENANT, 'm-sA2')).toHaveLength(0);
    // Target A absorbed skill + note!
    expect(tA.skills.some(s => s.status === 'active' && s.slug.startsWith('absorbed-'))).toBe(true);
    expect((await personas.listMemberNotes(TENANT, 'm-tA')).length).toBeGreaterThanOrEqual(2);

    // Group B assertions (failed): Target B rank_level stays 1, Source B stays ACTIVE with skills & notes INTACT!
    const tB = roster.find(m => m.member_id === 'm-tB')!;
    const sB1 = roster.find(m => m.member_id === 'm-sB1')!;
    expect(tB.rank_level).toBe(1);
    expect(sB1.lifecycle).toBe('active');
    expect(sB1.skills.filter(s => s.status === 'active').length).toBeGreaterThanOrEqual(1);
    expect((await personas.listMemberNotes(TENANT, 'm-sB1')).length).toBeGreaterThanOrEqual(1);

    // Baseline refreshed to post-merge active core count (3: m-tA, m-tB, m-sB1)!
    const pb = await personas.getTeamPlaybook(TENANT, p.team_id);
    expect(pb.last_global_dream_core_baseline).toBe(3);

    // CRITICAL: Both succeeded & failed `__merge__:*` bindings MUST auto-release on settlement so targets are never stuck busy!
    const openMergeBindings = await db.query(
      "SELECT id, workitem_id, state FROM bindings WHERE tenant_id=$1 AND workitem_id LIKE '__merge__:%' AND state<>'released'",
      [TENANT],
    );
    expect(openMergeBindings.rows).toHaveLength(0);
  });

  test('Decision 4: pruneMemberSkill(merge) updates metadata columns & supporting_files; legacy retire archives member_notes', async () => {
    const p = await intakePlaneProject(service, ACTOR, { plane_project_id: 'p-bugfix', name: 'Bugfix 核验', auto_start_planning: false }, 'ik-bugfix');
    await seedCoreSpecialist(p.team_id, 'm-keep', '保留者', 1);
    await seedCoreSpecialist(p.team_id, 'm-ret', '退役者', 1);
    await personas.manageSkill(AUDIT, 'm-keep', {
      action: 'create',
      name: 'dup-skill',
      description: '旧重复技能',
      category: 'old',
      content: '---\nname: 旧重复\ndescription: 旧描述\ncategory: old\n---\n旧内容',
    });

    const pruned = await personas.pruneMemberSkill(AUDIT, {
      teamId: p.team_id,
      memberId: 'm-keep',
      action: 'merge',
      slug: 'dup-skill',
      mergeIntoSlug: 'm-keep-skill',
      mergedContent: [
        '---',
        'name: 升级后的统一框架',
        'description: 融合两个旧技能后的全新描述',
        'category: unified-research',
        'tags: [macro, synthesis]',
        '---',
        '',
        '# 升级后的统一框架',
        '融合正文',
      ].join('\n'),
      supportingFiles: { 'references/merged-detail.md': '新合并的专题细节' },
      reason: '合并去重',
      projectId: p.project_id,
    });
    expect(pruned.target_skill?.slug).toBe('m-keep-skill');

    const updatedSkill = (await personas.viewSkill(TENANT, 'm-keep', 'm-keep-skill', { recordUse: false })).skill;
    expect(updatedSkill.name).toBe('升级后的统一框架');
    expect(updatedSkill.description).toBe('融合两个旧技能后的全新描述');
    expect(updatedSkill.category).toBe('unified-research');
    expect(updatedSkill.tags).toEqual(['macro', 'synthesis']);
    expect(updatedSkill.supporting_files['references/merged-detail.md']).toBe('新合并的专题细节');

    // Legacy merge_and_retire MUST also archive source member_notes!
    await personas.manageTeamRoster(AUDIT, {
      teamId: p.team_id,
      projectId: p.project_id,
      action: 'merge_and_retire',
      memberId: 'm-ret',
      targetMemberId: 'm-keep',
      reason: '旧协议兼容清理',
    });
    expect(await personas.listMemberNotes(TENANT, 'm-ret')).toHaveLength(0);
  });

  test('Decision 5 & 6: Same-specialist concurrent business bindings + per-member serial evolution + clean session after failed attempt vs snapshot preserved on rework', async () => {
    const p = await intakePlaneProject(service, ACTOR, { plane_project_id: 'p-conc', name: '并发与快照隔离', auto_start_planning: false }, 'ik-conc');
    await seedCoreSpecialist(p.team_id, 'm-solo', '并发专才', 1);

    // Seed executable workitems + reserved reflection workitems on project projection, and approve full_access policy
    const polRow = (await db.query(`SELECT version FROM policy_projections WHERE tenant_id=$1 AND scope=$2`, [TENANT, p.project_id])).rows[0];
    await service.setPolicy(ACTOR, p.project_id, 'full_access', Number(polRow?.version ?? 1), 'conc-full-access');
    const projRow = (await db.query(`SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2`, [TENANT, p.project_id])).rows[0]!;
    const projData = projRow.data as Record<string, unknown>;
    projData.workitems = [
      { id: 'wi-1', title: '并发任务 1', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false },
      { id: 'wi-2', title: '并发任务 2', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false },
      { id: '__reflect__:att-a', title: '反思 A', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false },
      { id: '__reflect__:att-b', title: '反思 B', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false },
    ];
    await db.query(
      `UPDATE project_projections SET data=$3::jsonb, observed_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2`,
      [TENANT, p.project_id, JSON.stringify(projData)],
    );

    const lane = await service.claimLeader(AUDIT, p.project_id, 'loop-conc', 60000, 'decision');
    const leaderEpoch = Number(lane.epoch);

    // Two concurrent business workitems bind to the SAME core specialist without forking!
    const att1 = await service.assign(AUDIT, p.project_id, {
      member_id: 'm-solo',
      workitem_id: 'wi-1',
      work_revision: 1,
      holder: 'loop-conc',
      leader_epoch: leaderEpoch,
      request_id: 'req-wi-1',
    });
    const att2 = await service.assign(AUDIT, p.project_id, {
      member_id: 'm-solo',
      workitem_id: 'wi-2',
      work_revision: 1,
      holder: 'loop-conc',
      leader_epoch: leaderEpoch,
      request_id: 'req-wi-2',
    });
    const b1 = (await db.query(`SELECT * FROM bindings WHERE tenant_id=$1 AND id=$2`, [TENANT, att1.binding_id])).rows[0]!;
    const b2 = (await db.query(`SELECT * FROM bindings WHERE tenant_id=$1 AND id=$2`, [TENANT, att2.binding_id])).rows[0]!;
    expect(b1.member_id).toBe('m-solo');
    expect(b2.member_id).toBe('m-solo');
    expect(b1.state).toBe('reserved');
    expect(b2.state).toBe('reserved');

    // Two concurrent personal evolution tasks (`__reflect__:*`) for the SAME member MUST serialize!
    const evo1 = await service.assign(AUDIT, p.project_id, {
      member_id: 'm-solo',
      workitem_id: '__reflect__:att-a',
      work_revision: 1,
      holder: 'loop-conc',
      leader_epoch: leaderEpoch,
      request_id: 'req-evo-1',
    });
    expect(evo1.id).toBeTruthy();
    await expect(
      service.assign(AUDIT, p.project_id, {
        member_id: 'm-solo',
        workitem_id: '__reflect__:att-b',
        work_revision: 1,
        holder: 'loop-conc',
        leader_epoch: leaderEpoch,
        request_id: 'req-evo-2',
      }),
    ).rejects.toThrow('evolution_member_busy');

    // Decision 6: Snapshot isolation — failed attempt retry MUST NOT inherit snapshot_ref; succeeded attempt follow-up DOES inherit snapshot_ref!
    await db.query(
      `UPDATE attempts SET phase='failed', writable=false, snapshot_ref='{"key":"snap-poisoned-1"}'::jsonb WHERE tenant_id=$1 AND id=$2`,
      [TENANT, att1.id],
    );
    const att1Retry = await db.transaction(async c => {
      const proj = (await c.query(`SELECT * FROM project_projections WHERE tenant_id=$1 AND id=$2`, [TENANT, p.project_id])).rows[0]!;
      return service.createAttempt(c, AUDIT, b1, proj as never, leaderEpoch, 'req-retry-1');
    });
    expect(att1Retry.snapshot_ref).toBeNull();

    await db.query(
      `UPDATE attempts SET phase='succeeded', writable=false, snapshot_ref='{"key":"snap-clean-2"}'::jsonb WHERE tenant_id=$1 AND id=$2`,
      [TENANT, att1Retry.id],
    );
    const att1Rework = await db.transaction(async c => {
      const proj = (await c.query(`SELECT * FROM project_projections WHERE tenant_id=$1 AND id=$2`, [TENANT, p.project_id])).rows[0]!;
      return service.createAttempt(c, AUDIT, b1, proj as never, leaderEpoch, 'req-rework-1');
    });
    expect(att1Rework.snapshot_ref).toEqual({ key: 'snap-clean-2' });
  });
});
