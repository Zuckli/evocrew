import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { FilePmFixture, LocalObjectStore } from '@harness/adapters';
import { ToolFixture } from '../../../packages/adapters/src/fixtures.js';
import type { Actor, CommandInput, ProjectProjection } from '@harness/contracts';
import { PersonaStore, appendEvent, id, pickNextDisplayNameFromPool } from '@harness/db';
import { destroyTestDatabase, testDatabase } from '../../../packages/db/src/testing.js';
import { HarnessService } from './gateway.js';
import { computeReadySet, loadDispatchInput } from './dispatch/ready-set.js';
import { applyLeaderFailureDecisions, tickWorkerFailureReflections } from './leader/failure-recovery.js';
import { buildProjectHealthReport, evaluateDreamTriggers, type ProjectHealthReport } from './leader/health-report.js';
import { reviewSettledResult, type LeaderReviewer } from './leader/review.js';

let root = '';
let db: ReturnType<typeof testDatabase>;
let service: HarnessService;
let personas: PersonaStore;

const TENANT = 'v25-forensic';
const ACTOR: Actor = { tenant: TENANT, id: 'u1', role: 'user', projects: ['*'], canApprove: true, canCreateProjects: true };
const AUDIT = { tenant: TENANT, actor: 'u1', correlation: 'corr-v25' };

async function runCmd(projectId: string, input: CommandInput) {
  const row = await service.submit(ACTOR, projectId, input, id());
  for (let i = 0; i < 100; i++) {
    const status = (await db.query('SELECT status FROM commands WHERE id=$1', [row.id])).rows[0]?.status;
    if (!['accepted', 'awaiting_pm', 'running'].includes(String(status))) break;
    if (!(await service.processOne('dispatcher'))) break;
  }
  return (await db.query('SELECT * FROM commands WHERE id=$1', [row.id])).rows[0]!;
}

async function seedTeamAndSandboxProject(projectId: string, opts?: { teamId?: string; memberAId?: string; memberBId?: string }) {
  let teamId = opts?.teamId;
  let memberA = opts?.memberAId;
  let memberB = opts?.memberBId;

  if (!teamId) {
    const team = await service.repo.createTeam(AUDIT, 'V25 Team');
    teamId = team.teamId;
    memberA = team.memberId;
    memberB = `m-b-${id().slice(0, 6)}`;
    await db.query(
      `INSERT INTO members (tenant_id, id, team_id, role, lifecycle, revision, actor_id, correlation_id)
       VALUES ($1,$2,$3,'member','active',1,'u1','c1')`,
      [TENANT, memberB, teamId],
    );
    for (const mid of [memberA, memberB]) {
      await db.query(
        `INSERT INTO member_profiles (tenant_id, member_id, display_name, roster_tier, is_blank_slate, rank_level, bio, specialty_tags, revision, actor_id, correlation_id)
         VALUES ($1,$2,$3,'core',false,1,'专才',ARRAY['research'],1,'u1','c1')
         ON CONFLICT (tenant_id, member_id) DO UPDATE SET roster_tier='core', is_blank_slate=false, rank_level=1`,
        [TENANT, mid, `专才-${mid.slice(0, 6)}`],
      );
    }
  }

  await runCmd(projectId, {
    kind: 'CreateProject',
    payload: { name: `Project ${projectId}`, team_id: teamId, user_choice: 'new' },
  });
  await service.vfs.ensureProjectInitialized({ tenantId: TENANT, projectId, projectName: `Project ${projectId}`, description: '# Brief' });
  await service.setPolicy(ACTOR, '*', null, 1, `gp-${projectId}`).catch(() => {});
  await service.setPolicy(ACTOR, projectId, 'full_access', 0, `pp-${projectId}`).catch(() => {});

  await runCmd(projectId, {
    kind: 'RevisePlan',
    payload: {
      workitems: [
        {
          id: 'w1',
          title: '核心研究子任务',
          revision: 1,
          state: 'ready',
          dependencies: [],
          evidence: [],
          accepted: false,
          meta: {
            preferred_member_id: memberA!,
            acceptance_criteria: ['原标准A', '原标准B'],
          },
        },
      ],
    },
  });
  // Switch projection workspace_mode to sandbox_v1 AFTER RevisePlan projects from FilePmFixture
  await db.query(
    `UPDATE project_projections SET data = jsonb_set(data, '{workspace_mode}', '"sandbox_v1"'::jsonb) WHERE tenant_id=$1 AND id=$2`,
    [TENANT, projectId],
  );

  return { teamId: teamId!, projectId, memberA: memberA!, memberB: memberB! };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-v25-'));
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
  });
});

afterEach(async () => {
  await destroyTestDatabase(db);
  if (root) await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe('v2.5 Forensic Fixes (Part A) & Systematic Evolution (Part B)', () => {
  test('P0-1: reassign_worker + rework preserves new member chronologically and never bounces back to higher-generation old member', async () => {
    const { projectId, memberA, memberB } = await seedTeamAndSandboxProject('proj-p01');

    // Member A held generations 1 and 2 (both released), then Leader reassigned to Member B (generation 1, released after review).
    await db.query(
      `INSERT INTO bindings (tenant_id, id, project_id, workitem_id, work_revision, member_id, role, generation, state, revision, actor_id, correlation_id, created_at)
       VALUES
         ($1,'b-a',$2,'w1',1,$3,'member',1,'released',1,'u1','c1', clock_timestamp() - interval '3 minutes'),
         ($1,'b-a',$2,'w1',2,$3,'member',2,'released',1,'u1','c1', clock_timestamp() - interval '2 minutes'),
         ($1,'b-b',$2,'w1',3,$4,'member',1,'released',1,'u1','c1', clock_timestamp() - interval '1 minute')`,
      [TENANT, projectId, memberA, memberB],
    );
    await db.query(
      `UPDATE project_projections
       SET data = jsonb_set(jsonb_set(data, '{workitems,0,revision}', '4'::jsonb), '{workitems,0,meta,preferred_member_id}', to_jsonb($3::text))
       WHERE tenant_id=$1 AND id=$2`,
      [TENANT, projectId, memberB],
    );

    const input = await loadDispatchInput(service, TENANT, projectId);
    const plan = computeReadySet(input);
    expect(plan.ready).toHaveLength(1);
    expect(plan.ready[0]!.member_id).toBe(memberB);

    // Also verify `execution.assign` picks `b-b` (Member B) rather than `b-a` (generation=2, Member A)!
    const lane = await service.claimLeader(AUDIT, projectId, 'leader-pod', 60000);
    const att = await service.assign(AUDIT, projectId, {
      member_id: memberB,
      workitem_id: 'w1',
      work_revision: 4,
      holder: 'leader-pod',
      leader_epoch: Number(lane.epoch),
      request_id: 'req-p01-rework',
    });
    expect(String(att.binding_id)).toBe('b-b');
    expect(Number(att.binding_generation)).toBe(2);
  });

  test('P0-2: failed attempt on current revision in sandbox_v1 blocks ready-set re-dispatch until Leader failure recovery advances revision', async () => {
    const { projectId, memberA } = await seedTeamAndSandboxProject('proj-p02');
    const lane = await service.claimLeader(AUDIT, projectId, 'leader-pod', 60000);
    const att = await service.assign(AUDIT, projectId, {
      member_id: memberA,
      workitem_id: 'w1',
      work_revision: 1,
      holder: 'leader-pod',
      leader_epoch: Number(lane.epoch),
      request_id: 'req-p02-1',
    });
    // Simulate lease_expired reclaim: attempt fails and binding is released, while workitem stays `ready` at rev 1.
    await db.query(`UPDATE attempts SET phase='failed', writable=false WHERE tenant_id=$1 AND id=$2`, [TENANT, String(att.id)]);
    await db.query(`UPDATE bindings SET state='released' WHERE tenant_id=$1 AND id=$2`, [TENANT, String(att.binding_id)]);

    const input = await loadDispatchInput(service, TENANT, projectId);
    expect(input.awaiting_failure_recovery_ids).toContain('w1');
    const plan = computeReadySet(input);
    expect(plan.ready).toHaveLength(0);
    expect(plan.skipped.some(s => s.workitem_id === 'w1' && s.reason === 'awaiting_failure_recovery')).toBe(true);
  });

  test('P0-3: Leader failure recovery updated_acceptance_criteria + guidance propagates into Reviewer input', async () => {
    const { projectId, memberA } = await seedTeamAndSandboxProject('proj-p03');

    await applyLeaderFailureDecisions(
      service,
      AUDIT,
      ACTOR,
      projectId,
      'leader-dec-att-1',
      [
        {
          workitem_id: 'w1',
          action: 'retry_same_worker',
          preserve_drafts: false,
          guidance: '由于上游 API 403，改用 2024 公开年报数据集完成降级分析',
          updated_acceptance_criteria: ['基于 2024 公开年报产出对比表与核心结论'],
          reason: '授权降级数据源',
        },
      ],
      'test-owner',
    );

    const projRow = (await db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [TENANT, projectId])).rows[0]!;
    const w1 = (projRow.data as ProjectProjection).workitems.find(w => w.id === 'w1')!;
    expect(w1.revision).toBe(2);
    expect(w1.meta?.acceptance_criteria).toEqual(['基于 2024 公开年报产出对比表与核心结论']);
    expect(w1.meta?.leader_retry_guidance).toContain('改用 2024 公开年报数据集');

    // Simulate settled attempt at rev 2 and verify Reviewer receives both updated criteria & leader_retry_guidance!
    const lane = await service.claimLeader(AUDIT, projectId, 'leader-pod', 60000);
    const att = await service.assign(AUDIT, projectId, {
      member_id: memberA,
      workitem_id: 'w1',
      work_revision: 2,
      holder: 'leader-pod',
      leader_epoch: Number(lane.epoch),
      request_id: 'req-p03-rev2',
    });
    await db.query(
      `UPDATE attempts SET phase='succeeded', writable=false, recovery_cursor=jsonb_build_object('evidence', jsonb_build_array('deliverable:report.md')) WHERE tenant_id=$1 AND id=$2`,
      [TENANT, String(att.id)],
    );

    let capturedGuidance: string | null | undefined;
    let capturedCriteria: string[] = [];
    const spyReviewer: LeaderReviewer = {
      name: 'spy-reviewer',
      async review(input) {
        capturedGuidance = input.workitem.leader_retry_guidance;
        capturedCriteria = input.workitem.acceptance_criteria;
        return { decision: 'accept', reason: '符合降级授权标准' };
      },
    };
    const leaderReviewerActor: Actor = { tenant: TENANT, id: 'leader-lane', role: 'user', projects: [projectId], canApprove: false };
    const res = await reviewSettledResult(service, AUDIT, leaderReviewerActor, {
      project_id: projectId,
      workitem_id: 'w1',
      attempt_id: String(att.id),
      owner: 'test-owner',
      reviewer: spyReviewer,
    });
    expect(res.decision).toBe('accept');
    expect(capturedCriteria).toEqual(['基于 2024 公开年报产出对比表与核心结论']);
    expect(capturedGuidance).toContain('改用 2024 公开年报数据集');
  });

  test('P1-4: idempotent_if_running protects live running Worker; explicit fencing expires old execution_leases', async () => {
    const { projectId, memberA } = await seedTeamAndSandboxProject('proj-p14');
    const lane = await service.claimLeader(AUDIT, projectId, 'leader-pod', 60000);
    const att1 = await service.assign(AUDIT, projectId, {
      member_id: memberA,
      workitem_id: 'w1',
      work_revision: 1,
      holder: 'leader-pod',
      leader_epoch: Number(lane.epoch),
      request_id: 'req-p14-1',
    });
    // Claim execution lease -> attempt enters `running` with active unexpired lease.
    const claimed = await service.claimExecution(TENANT, 'worker-1', 60000);
    expect(claimed?.manifest.attempt_id).toBe(String(att1.id));

    // Automated ScheduleAssignment replay (`idempotent_if_running: true`) MUST return att1 without fencing it!
    const dup = await service.assign(AUDIT, projectId, {
      member_id: memberA,
      workitem_id: 'w1',
      work_revision: 1,
      holder: 'leader-pod',
      leader_epoch: Number(lane.epoch),
      request_id: 'req-p14-replica-2',
      idempotent_if_running: true,
    });
    expect(String(dup.id)).toBe(String(att1.id));

    // Explicit forced recovery (`idempotent_if_running` unset) fences att1 AND immediately expires its old lease!
    const att2 = await service.assign(AUDIT, projectId, {
      member_id: memberA,
      workitem_id: 'w1',
      work_revision: 1,
      holder: 'leader-pod',
      leader_epoch: Number(lane.epoch),
      request_id: 'req-p14-forced-recovery',
    });
    expect(String(att2.id)).not.toBe(String(att1.id));
    const oldLeaseState = (
      await db.query('SELECT state FROM execution_leases WHERE tenant_id=$1 AND attempt_id=$2', [TENANT, String(att1.id)])
    ).rows[0]?.state;
    expect(oldLeaseState).toBe('expired');
  });

  test('P1-5: pure infra_lease_expired skips LLM __fail_reflect__, reports deterministically, and is excluded from health-report failure_count', async () => {
    const { teamId, projectId, memberA } = await seedTeamAndSandboxProject('proj-p15');
    const lane = await service.claimLeader(AUDIT, projectId, 'leader-pod', 60000);
    const att = await service.assign(AUDIT, projectId, {
      member_id: memberA,
      workitem_id: 'w1',
      work_revision: 1,
      holder: 'leader-pod',
      leader_epoch: Number(lane.epoch),
      request_id: 'req-p15-1',
    });
    // Mark attempt failed due to lease_expired reclaim (zero budget_exhausted / stagnation events)
    await db.query(`UPDATE attempts SET phase='failed', writable=false WHERE tenant_id=$1 AND id=$2`, [TENANT, String(att.id)]);
    await db.transaction(c =>
      appendEvent(c, AUDIT, projectId, 'execution_lease_reclaimed', {
        attempt_id: String(att.id),
        reason: 'lease_expired',
        deadline: new Date(Date.now() - 120_000).toISOString(),
      }),
    );

    const tick = await tickWorkerFailureReflections(service, { owner: 'loop', tenant: TENANT });
    expect(tick.reportedDirect).toBe(1);
    expect(tick.scheduled).toBe(0);

    const ev = (
      await db.query(
        `SELECT data FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind='worker_failure_reflection_completed'`,
        [TENANT, projectId],
      )
    ).rows[0]!;
    const report = (ev.data as { report: { failure_category: string; root_cause: string } }).report;
    expect(report.failure_category).toBe('infra_lease_expired');
    expect(report.root_cause).toContain('宿主机休眠');

    // Health report must NOT count `infra_lease_expired` toward `failure_count`!
    const hr = await buildProjectHealthReport(db, TENANT, projectId, teamId);
    expect(hr.failure_count).toBe(0);
  });

  test('B.2: global_org_dream dual cooldown gate, reserve pool lifecycle, and K=3 clean-project full-tier promotion', async () => {
    const cleanReport: ProjectHealthReport = {
      project_id: 'p-clean',
      team_id: 'team-v25',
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
    // Cooldown gate: 3rd project (`projectsSinceLastGlobalDream=2`) with +6 core stays `project_dream`
    expect(
      evaluateDreamTriggers(cleanReport, {
        projectsSinceLastDream: 0,
        cadenceProjects: 5,
        activeCoreCount: 11,
        lastGlobalDreamCoreBaseline: 5,
        projectsSinceLastGlobalDream: 2,
      }).dream_mode,
    ).toBe('project_dream');
    // 4th project (`projectsSinceLastGlobalDream=3`) with +5 core upgrades to `global_org_dream`
    expect(
      evaluateDreamTriggers(cleanReport, {
        projectsSinceLastDream: 0,
        cadenceProjects: 5,
        activeCoreCount: 10,
        lastGlobalDreamCoreBaseline: 5,
        projectsSinceLastGlobalDream: 3,
      }).dream_mode,
    ).toBe('global_org_dream');
    // 8th project (`projectsSinceLastGlobalDream=7`) with 0 net growth triggers periodic `global_org_dream`
    const periodic = evaluateDreamTriggers(cleanReport, {
      projectsSinceLastDream: 0,
      cadenceProjects: 5,
      activeCoreCount: 5,
      lastGlobalDreamCoreBaseline: 5,
      projectsSinceLastGlobalDream: 7,
    });
    expect(periodic.dream_mode).toBe('global_org_dream');
    expect(periodic.triggers).toContain('global_org_periodic_review');

    // Reserve pool round-trip (`move_to_reserve` preserves skills -> work accepted auto-promotes back to `core`)
    const { teamId, memberA, memberB } = await seedTeamAndSandboxProject('proj-b2-1');
    await personas.manageSkill(AUDIT, memberA, {
      action: 'create',
      slug: 'niche-hydrology',
      name: '水文建模',
      description: '流域径流核算',
      content: '# 水文建模\n详细流程',
    });
    const moved = await personas.manageTeamRoster(AUDIT, {
      teamId,
      action: 'move_to_reserve',
      memberId: memberA,
      reason: '窄域专题放入储备池待命',
      projectId: 'proj-b2-1',
    });
    expect(moved.ok).toBe(true);
    expect(moved.status).toBe('moved_to_reserve');
    expect((await personas.listSkills(TENANT, memberA)).map(s => s.slug)).toContain('niche-hydrology');

    const promotedBack = await personas.promoteReserveSpecialistOnWorkAccepted(AUDIT, {
      teamId,
      memberId: memberA,
      projectId: 'proj-b2-1',
      attemptId: 'att-accept-1',
    });
    expect(promotedBack).toBe(true);
    const tierAfter = (
      await db.query('SELECT roster_tier FROM member_profiles WHERE tenant_id=$1 AND member_id=$2', [TENANT, memberA])
    ).rows[0]?.roster_tier;
    expect(tierAfter).toBe('core');

    // K=3 clean projects full-tier promotion (`rank_level += 3`: 1 -> 4)
    for (const pid of ['proj-k1', 'proj-k2', 'proj-k3']) {
      await seedTeamAndSandboxProject(pid, { teamId, memberAId: memberA, memberBId: memberB });
      const lane = await service.claimLeader(AUDIT, pid, 'leader-pod', 60000);
      const att = await service.assign(AUDIT, pid, {
        member_id: memberA,
        workitem_id: 'w1',
        work_revision: 1,
        holder: 'leader-pod',
        leader_epoch: Number(lane.epoch),
        request_id: `req-${pid}`,
      });
      await db.query(`UPDATE attempts SET phase='succeeded', writable=false WHERE tenant_id=$1 AND id=$2`, [TENANT, String(att.id)]);
      await db.query(`UPDATE bindings SET state='released' WHERE tenant_id=$1 AND id=$2`, [TENANT, String(att.binding_id)]);
      await db.transaction(c =>
        appendEvent(c, AUDIT, pid, 'leader_review', {
          decision: 'accept',
          work_item_id: 'w1',
          attempt_id: String(att.id),
        }),
      );
    }
    const promo = await personas.maybeAwardCleanProjectTierPromotion(AUDIT, {
      teamId,
      memberId: memberA,
      projectId: 'proj-k3',
    });
    expect(promo.promoted).toBe(true);
    expect(promo.clean_projects).toBe(3);
    expect(promo.rank_before).toBe(1);
    expect(promo.rank_after).toBe(4);
    expect(promo.tiers_delta).toBe(1);

    // Idempotent second call does NOT double-promote!
    const promoRepeat = await personas.maybeAwardCleanProjectTierPromotion(AUDIT, {
      teamId,
      memberId: memberA,
      projectId: 'proj-k3',
    });
    expect(promoRepeat.promoted).toBe(false);
    expect(promoRepeat.rank_after).toBe(4);
  });

  test('B.3: expanded name pool allocates 160 unique names without numeric suffixes & skill_manage returns 10K soft watermark ledger_stats', async () => {
    const used = new Set<string>();
    for (let i = 0; i < 160; i++) {
      const name = pickNextDisplayNameFromPool('member', used);
      expect(name).not.toMatch(/·\d+$/);
      expect(used.has(name)).toBe(false);
      used.add(name);
    }

    const { memberA } = await seedTeamAndSandboxProject('proj-b3');
    const bigContent = `# 深度方法论\n${'实证分析要点与校验细则。'.repeat(950)}`; // > 10,000 chars
    const res = await personas.manageSkill(AUDIT, memberA, {
      action: 'create',
      slug: 'deep-method',
      name: '深度方法论',
      description: '方法论测试',
      content: bigContent,
    });
    expect(res.ledger_stats).toBeDefined();
    expect(res.ledger_stats!.soft_watermark_chars).toBe(10_000);
    expect(res.ledger_stats!.current_skill_md_chars).toBeGreaterThanOrEqual(10_000);
    expect(res.ledger_stats!.watermark_hint).toContain('references/');
  });
});
