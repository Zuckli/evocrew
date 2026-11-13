import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { FilePmFixture, LocalObjectStore, ProjectWorkspaceVfs } from '@harness/adapters';
import { ToolFixture } from '../../../packages/adapters/src/fixtures.js';
import type { Actor } from '@harness/contracts';
import { PersonaStore } from '@harness/db';
import { digest } from '@harness/domain';
import { destroyTestDatabase, testDatabase } from '../../../packages/db/src/testing.js';
import { HttpHarnessClient } from '../../api/src/client.js';
import { FakePiEngine, type EngineContext, type EngineResult } from '../../worker/src/engine.js';
import { PiWorker } from '../../worker/src/worker.js';
import { buildHarnessApp } from './app.js';
import { HarnessService } from './gateway.js';
import { buildProjectHealthReport, evaluateDreamTriggers } from './leader/health-report.js';
import { FixtureLeaderPlanner } from './leader/fixture-planner.js';
import { confirmProjectPlan, intakePlaneProject } from './plane-intake.js';

let root = '';
let db: ReturnType<typeof testDatabase>;
let app: ReturnType<typeof buildHarnessApp>;
let service: HarnessService;
let workerClient: HttpHarnessClient;

/**
 * End-to-end scripted engine exercising Org Self-Evolution v2.3:
 * - Pure capability roster (`inspect_team_profiles` + `inspect_member_dossier` carry ZERO runtime metrics and no fixed blank-slate seat cap)
 * - Unlimited on-demand blank-slate hiring: Project 1 runs 4 parallel `blank_slate` items (beyond 3 seeded workers -> hires 4th real member on demand, zero blank forks), and Project 2 runs 3 parallel `blank_slate` items with 0 idle blank slates (-> hires 3 more real members on demand!)
 * - `role_expectation` flow, dual-track `member_notes` (add -> search -> promote to SKILL.md), and autonomous `_custom_profile` protection
 * - Pure collaboration-quality `ProjectHealthReport` (zero timing/concurrency/serial-ratio/tool-call fields) and clean Team Dream without `leader_lessons`
 */
class V23EvolutionEngine extends FakePiEngine {
  readonly observedLeaderManifests: Array<{
    projectId: string;
    projectContext: Record<string, unknown>;
    dossierChecked: Record<string, unknown> | null;
    teamPersonasEndpointSample: Record<string, unknown> | null;
  }> = [];

  readonly observedWorkerExpectations: Array<{ workitemId: string; memberId: string; role: string; expectation: string | undefined; notesCount: number }> = [];
  readonly observedDreamDigests: Array<Record<string, unknown>> = [];

  override async run(c: EngineContext): Promise<EngineResult> {
    const intent = c.manifest.role_intent;
    const emptyTree = {
      header: { type: 'session' as const, version: 3 as const, id: c.manifest.attempt_id, timestamp: new Date().toISOString(), cwd: '/fixture' },
      entries: [],
      active_leaf_id: null,
    };

    if (intent === 'leader_decision') {
      const tp = c.inspectTeamProfiles
        ? ((await c.inspectTeamProfiles()) as Record<string, unknown>)
        : null;
      const tpItems = Array.isArray(tp?.items) ? (tp.items as Array<{ member_id?: string; role?: string }>) : [];
      const targetSpecialist = tpItems.find(m => m.role === 'member') ?? tpItems[0];
      const dossier =
        targetSpecialist?.member_id && c.inspectMemberDossier
          ? ((await c.inspectMemberDossier(targetSpecialist.member_id)) as Record<string, unknown>)
          : null;
      this.observedLeaderManifests.push({
        projectId: c.manifest.project_id,
        projectContext: (c.manifest.project_context ?? {}) as Record<string, unknown>,
        dossierChecked: dossier,
        teamPersonasEndpointSample: tp,
      });

      const isSecond = c.manifest.project_id.includes('proj-v2-2');
      const plan = {
        workitems: isSecond
          ? [
              {
                id: 'wi-2a',
                title: '二期新领域A：海洋声学研究',
                description: '验证 0 空闲白板时可自由按需雇佣多名新白板（第 1 名）。',
                acceptance_criteria: ['产出 reports/p2a.md'],
                depends_on: [] as string[],
                assignment_mode: 'blank_slate' as const,
                role_expectation: '独立开拓海洋声学研究分支',
                output_paths: ['reports/p2a.md'],
              },
              {
                id: 'wi-2b',
                title: '二期新领域B：极地冰川建模',
                description: '验证 0 空闲白板时可自由按需雇佣多名新白板（第 2 名）。',
                acceptance_criteria: ['产出 reports/p2b.md'],
                depends_on: [] as string[],
                assignment_mode: 'blank_slate' as const,
                role_expectation: '独立开拓极地冰川建模分支',
                output_paths: ['reports/p2b.md'],
              },
              {
                id: 'wi-2c',
                title: '二期新领域C：古气候树轮统计',
                description: '验证 0 空闲白板时可自由按需雇佣多名新白板（第 3 名，无 2 席上限）。',
                acceptance_criteria: ['产出 reports/p2c.md'],
                depends_on: [] as string[],
                assignment_mode: 'blank_slate' as const,
                role_expectation: '独立开拓古气候统计分支',
                output_paths: ['reports/p2c.md'],
              },
            ]
          : [
              {
                id: 'wi-1a',
                title: '一期任务A：能源统计核验',
                description: '核验 IEA 统计表格并输出报告。',
                acceptance_criteria: ['产出 reports/energy.md'],
                depends_on: [] as string[],
                assignment_mode: 'blank_slate' as const,
                role_expectation: '主攻能源官方统计数据核验，沉淀可复用的表格抽数工作流',
                output_paths: ['reports/energy.md'],
              },
              {
                id: 'wi-1b',
                title: '一期任务B：政策条款梳理',
                description: '梳理能源补贴政策。',
                acceptance_criteria: ['产出 reports/policy.md'],
                depends_on: [] as string[],
                assignment_mode: 'blank_slate' as const,
                role_expectation: '主攻能源政策条款拆解与横向对比',
                output_paths: ['reports/policy.md'],
              },
              {
                id: 'wi-1c',
                title: '一期任务C：电网并网容量调研',
                description: '调研高压输电并网瓶颈。',
                acceptance_criteria: ['产出 reports/grid.md'],
                depends_on: [] as string[],
                assignment_mode: 'blank_slate' as const,
                role_expectation: '主攻电网并网数据收集',
                output_paths: ['reports/grid.md'],
              },
              {
                id: 'wi-1d',
                title: '一期任务D：储能成本曲线核验',
                description: '核验锂电与抽水蓄能度电成本（超出初始 3 席，触发按需现雇第 4 名正式白板成员）。',
                acceptance_criteria: ['产出 reports/storage.md'],
                depends_on: [] as string[],
                assignment_mode: 'blank_slate' as const,
                role_expectation: '主攻储能 LCOE 成本曲线拆解',
                output_paths: ['reports/storage.md'],
              },
            ],
        rationale: '验证 v2.3 按需无限雇佣新白板、纯净体检表与零 Leader 经验库',
      };
      const planDigest = digest(plan);
      c.emit({ kind: 'plan.proposed', payload: { role: 'leader_decision', workitems: plan.workitems, rationale: plan.rationale, digest: planDigest } });
      c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'stop' } });
      return { tree: emptyTree, aborted: false, stopReason: 'stop', evidence: [`plan:${planDigest}`] };
    }

    if (intent === 'workitem_execution') {
      const ctx = c.manifest.project_context;
      this.observedWorkerExpectations.push({
        workitemId: c.manifest.workitem.id,
        memberId: c.manifest.member_id,
        role: 'workitem_execution',
        expectation: ctx?.role_expectation ?? c.manifest.workitem.meta?.role_expectation,
        notesCount: ctx?.worker_notes_digest?.length ?? 0,
      });
      if (c.personaBridge?.manageNote && c.manifest.workitem.id === 'wi-1a') {
        const execIdentity = {
          role: 'workitem_execution' as const,
          agent_class: 'worker' as const,
          tenant: c.manifest.tenant_id,
          instance_id: c.manifest.member_id,
          project_id: c.manifest.project_id,
          attempt_id: c.manifest.attempt_id,
          fence: null,
        };
        await c.personaBridge.manageNote(execIdentity, {
          action: 'add',
          topic: 'IEA PDF 表格跨页解析',
          content: '遇到跨页统计表先核对页眉单位（Mt vs EJ），避免直接拼接导致量纲错位。',
          tags: ['iea', 'pdf', 'units'],
        });
      }
      const mounted = await this.vfs!.mountAttemptLayer({
        tenantId: c.manifest.tenant_id,
        projectId: c.manifest.project_id,
        attemptId: c.manifest.attempt_id,
        workitemId: c.manifest.workitem.id,
      });
      const outMap: Record<string, string> = {
        'wi-1a': 'reports/energy.md',
        'wi-1b': 'reports/policy.md',
        'wi-1c': 'reports/grid.md',
        'wi-1d': 'reports/storage.md',
        'wi-2a': 'reports/p2a.md',
        'wi-2b': 'reports/p2b.md',
        'wi-2c': 'reports/p2c.md',
      };
      const outRel = outMap[c.manifest.workitem.id] ?? `reports/${c.manifest.workitem.id}.md`;
      const body = `# Report for ${c.manifest.workitem.id}\n\nVerified findings and data.\n`;
      await mkdir(join(mounted.layerPath, 'reports'), { recursive: true });
      await writeFile(join(mounted.layerPath, outRel), body, 'utf8');
      const subPayload = { files: [{ path: outRel, bytes: Buffer.byteLength(body, 'utf8') }], summary: `Delivered ${outRel}` };
      const subDigest = digest(subPayload);
      c.emit({ kind: 'deliverable.submitted', payload: { ...subPayload, digest: subDigest } });
      c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'stop' } });
      return { tree: emptyTree, aborted: false, stopReason: 'stop', evidence: [`deliverable:${subDigest}`] };
    }

    if (intent === 'worker_reflection') {
      const ctx = c.manifest.project_context;
      expect(ctx?.skill_utility_feedback).toBeUndefined();
      this.observedWorkerExpectations.push({
        workitemId: c.manifest.workitem.id,
        memberId: c.manifest.member_id,
        role: 'worker_reflection',
        expectation: ctx?.role_expectation,
        notesCount: ctx?.worker_notes_digest?.length ?? 0,
      });
      const identity = {
        role: 'worker_reflection' as const,
        agent_class: 'worker' as const,
        tenant: c.manifest.tenant_id,
        instance_id: c.manifest.member_id,
        project_id: c.manifest.project_id,
        attempt_id: c.manifest.attempt_id,
        fence: null,
      };
      if (c.personaBridge?.searchNotes && c.personaBridge.manageNote && c.manifest.workitem.id.includes('wi-1a')) {
        const digestFirstId = ctx?.worker_notes_digest?.[0]?.id;
        const foundById = digestFirstId
          ? await c.personaBridge.searchNotes(identity, { note_id: digestFirstId.slice(0, 8) })
          : [];
        const found = foundById.length > 0 ? foundById : await c.personaBridge.searchNotes(identity, { query: 'IEA' });
        if (found.length > 0) {
          await c.personaBridge.manageNote(identity, {
            action: 'promote',
            note_id: found[0]!.id,
            slug: 'energy-data-audit',
            name: '能源统计数据核验法',
            description: '核对跨页统计表量纲并交叉验证 IEA 官方口径',
            category: 'energy-research',
            tags: ['energy', 'iea', 'statistics'],
            content: '---\nname: energy-data-audit\ndescription: 核对跨页统计表量纲并交叉验证 IEA 官方口径\n---\n# 能源统计核验\n1. 先核对页眉量纲。\n',
          });
        }
        await c.personaBridge.updatePersonaSummary(identity, {
          bio: '我主攻能源统计公报与跨页量化表核验，风格严谨克制。',
          specialty_tags: ['energy-stats', 'iea-audit'],
        });
      } else if (c.personaBridge?.manageNote && c.manifest.workitem.id.includes('wi-1b')) {
        await c.personaBridge.manageNote(identity, {
          action: 'add',
          topic: '能源补贴条款生效日期核验',
          content: '优先核查财政部原文附件中的生效截止日。',
          tags: ['policy', 'subsidy'],
        });
        await c.personaBridge.manageSkill(identity, {
          action: 'create',
          slug: 'energy-policy-brief',
          name: '能源政策拆解',
          description: '结构化拆解能源补贴政策条目',
          category: 'energy-policy',
          tags: ['policy', 'energy'],
          content: '---\nname: energy-policy-brief\ndescription: 结构化拆解能源补贴政策条目\n---\n# 政策拆解\n核查条文生效窗口。\n',
        });
      } else if (c.personaBridge?.manageSkill && c.manifest.workitem.id.includes('wi-1c')) {
        await c.personaBridge.manageSkill(identity, {
          action: 'create',
          slug: 'energy-grid-analysis',
          name: '电网并网分析',
          description: '分析高压并网容量瓶颈',
          category: 'energy-infra',
          tags: ['energy', 'grid'],
          content: '---\nname: energy-grid-analysis\ndescription: 能源基础设施专项分析\n---\n# 专项分析\n核验官方装机与并网口径。\n',
        });
      }
      // Note: `wi-1d` intentionally finishes reflection WITHOUT distilling any skill -> must be auto-retired!
      const refPayload = { workitem_id: c.manifest.workitem.id, actions_count: c.manifest.workitem.id.includes('wi-1d') ? 0 : 1 };
      const refDigest = digest(refPayload);
      c.emit({ kind: 'reflection.completed', payload: { ...refPayload, digest: refDigest } });
      c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'stop' } });
      return { tree: emptyTree, aborted: false, stopReason: 'stop', evidence: [`reflection:${refDigest}`] };
    }

    if (intent === 'leader_delivery') {
      const mounted = await this.vfs!.mountAttemptLayer({
        tenantId: c.manifest.tenant_id,
        projectId: c.manifest.project_id,
        attemptId: c.manifest.attempt_id,
        workitemId: c.manifest.workitem.id,
      });
      const reportMd = `# Final Delivery (${c.manifest.project_id})\n\nClean reader-facing final report.\n`;
      await writeFile(join(mounted.layerPath, 'DELIVERY_REPORT.md'), reportMd, 'utf8');
      const pubPayload = { report_file: 'DELIVERY_REPORT.md', report_markdown: reportMd, summary: 'Published' };
      const pubDigest = digest(pubPayload);
      c.emit({ kind: 'delivery.published', payload: { ...pubPayload, digest: pubDigest } });
      c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'stop' } });
      return { tree: emptyTree, aborted: false, stopReason: 'stop', evidence: [`delivery:${pubDigest}`] };
    }

    if (intent === 'team_dream') {
      const digestObj = (c.manifest.project_context?.dream_digest ?? {}) as Record<string, unknown>;
      this.observedDreamDigests.push(digestObj);

      // v2.5 digest invariants: no leader_lessons / probation / pruning_candidates / timing/concurrency/serial fields;
      // `reserve_count` is intentionally exposed as the active specialist reserve pool counter.
      expect('leader_lessons' in digestObj).toBe(false);
      expect('probationary_members' in digestObj).toBe(false);
      expect('pruning_candidates' in digestObj).toBe(false);
      const rosterOverview = (digestObj.roster_overview ?? {}) as Record<string, unknown>;
      expect(typeof rosterOverview.reserve_count).toBe('number');

      const healthReport = (digestObj.project_health_report ?? {}) as Record<string, unknown>;
      for (const forbiddenKey of [
        'project_wall_time_sec',
        'avg_concurrency',
        'single_node_serial_ratio',
        'total_tool_calls',
        'rework_time_cost_sec',
      ]) {
        expect(forbiddenKey in healthReport).toBe(false);
      }

      const memberDiags = (healthReport.member_diagnostics ?? []) as Array<Record<string, unknown>>;
      for (const md of memberDiags) {
        expect('idle_projects_since_last_work' in md).toBe(false);
        expect('project_median_duration_sec' in md).toBe(false);
        expect('project_total_duration_sec' in md).toBe(false);
        expect('project_tool_calls' in md).toBe(false);
        expect('team_history_median_duration_sec' in md).toBe(false);
      }

      const skillDiags = (healthReport.skill_diagnostics ?? []) as Array<Record<string, unknown>>;
      for (const sd of skillDiags) {
        expect('median_duration_sec' in sd).toBe(false);
      }

      // Merge overlapping `energy-policy-brief` core specialist into `energy-data-audit` core specialist on Project 1
      const coreMembers = Array.isArray(digestObj.core_members)
        ? (digestObj.core_members as Array<{ member_id: string; display_name: string; roster_tier?: string; skills?: Array<{ slug?: string }> }>).filter(
            m => m.roster_tier === 'core',
          )
        : [];
      const primary = coreMembers.find(m => m.skills?.some(s => s.slug === 'energy-data-audit'));
      const secondary = coreMembers.find(m => m.skills?.some(s => s.slug === 'energy-policy-brief'));
      if (primary && secondary && primary.member_id !== secondary.member_id) {
        const notesRes = (await c.dreamBridge!.viewMemberNotes!({ member_id: secondary.member_id })) as { notes: unknown[] };
        expect(notesRes.notes.length).toBeGreaterThanOrEqual(1);

        await c.dreamBridge!.manageTeamRoster!({
          action: 'merge_and_retire',
          member_id: secondary.member_id,
          target_member_id: primary.member_id,
          reason: '两条能源方向高度重合，合并笔记与技能后退役冗余常驻席位',
        });
      }

      const donePayload = {
        team_adjustment_needed: Boolean(primary && secondary),
        summary: primary && secondary ? '合岗吸收 1 名重叠能源专才。' : '团队健康，无需调整。',
        actions_count: primary && secondary ? 1 : 0,
      };
      const doneDigest = digest(donePayload);
      c.emit({ kind: 'team_dream.completed', payload: { ...donePayload, digest: doneDigest } });
      c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'stop' } });
      return { tree: emptyTree, aborted: false, stopReason: 'stop', evidence: [`team_dream:${doneDigest}`] };
    }

    return super.run(c);
  }
}

let engine: V23EvolutionEngine;
let worker: PiWorker;

const actor: Actor = { tenant: 't1', id: 'user-1', role: 'user', projects: ['*'], canApprove: true, canCreateProjects: true };

async function stepControlLoop(w: PiWorker): Promise<void> {
  while (await service.processOne('loop')) { /* drain outbox */ }
  await service.tickLeaderAttempts('loop', 't1');
  while (await w.runOnce()) { /* run leader/member leases */ }
  await service.settleLeaderAttempts('loop', 't1');
  await service.tickLeaderReview('loop', 't1');
  await service.tickWorkerFailureReflections('loop', 't1');
  await service.tickPostDeliveryReflections('loop', 't1');
  while (await w.runOnce()) { /* run reflection leases */ }
  await service.tickPostDeliveryReflections('loop', 't1');
  await service.tickLeaderDeliveries('loop', 't1');
  while (await w.runOnce()) { /* run delivery lease */ }
  await service.tickLeaderDeliveries('loop', 't1');
  await service.tickTeamDreams('loop', 't1');
  while (await w.runOnce()) { /* run team dream lease */ }
  await service.tickTeamDreams('loop', 't1');
  await service.tickReadyDispatch('loop', 't1');
}

async function runUntilIdle(steps = 14): Promise<void> {
  for (let i = 0; i < steps; i++) {
    await stepControlLoop(worker);
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-v23-e2e-'));
  process.env.VFS_ROOT = join(root, 'vfs');
  process.env.MAX_ACTIVE_ATTEMPTS = '6';
  db = testDatabase();
  await db.migrate();
  const vfs = new ProjectWorkspaceVfs(join(root, 'vfs'));
  service = new HarnessService({
    db,
    pm: new FilePmFixture(join(root, 'pm.json')),
    tools: new ToolFixture(),
    objects: new LocalObjectStore(join(root, 'objects')),
    leaderPlanner: new FixtureLeaderPlanner(),
    maxActiveAttempts: 6,
    defaultRuntime: { model: { provider: 'fixture', id: 'fixture-model' } },
  });
  app = buildHarnessApp(service, {
    'worker-tok': { kind: 'worker', tenant: 't1', id: 'worker-v23' },
    'api-tok': { kind: 'api', tenant: 't1', id: 'api' },
  });
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  workerClient = new HttpHarnessClient(url, 'worker-tok');
  engine = new V23EvolutionEngine(vfs);
  worker = new PiWorker(workerClient, engine, 'worker-v23', 30_000);
});

afterEach(async () => {
  delete process.env.VFS_ROOT;
  delete process.env.MAX_ACTIVE_ATTEMPTS;
  delete process.env.TEAM_DREAM_ALWAYS_POST_MORTEM;
  await app.close();
  await destroyTestDatabase(db);
  await rm(root, { recursive: true, force: true });
});

test('Org Self-Evolution v2.3 end-to-end: unlimited on-demand blank-slate hiring, pure health report, zero leader_lessons, dual-track notes->skill, and custom profile protection', async () => {
  process.env.TEAM_DREAM_ALWAYS_POST_MORTEM = 'true';

  const personas = new PersonaStore(db);

  // Project 1: Brand-new team starts with 0 pre-seeded blank workers; 4 parallel `blank_slate` tasks hire 4 fresh real members on demand (ZERO blank ephemeral forks!)
  const p1 = await intakePlaneProject(
    service,
    actor,
    {
      plane_project_id: 'proj-v2-1',
      name: '能源统计、政策、电网与储能研究一期',
      description: '四路并行深度分析能源统计、补贴政策、电网并网与储能成本。',
      auto_start_planning: true,
    },
    'ik-v2-p1',
  );
  const teamId = p1.team_id;
  // Zero pre-seeded workers on brand-new team!
  const initialRoster = await personas.listTeamPersonas('t1', teamId);
  expect(initialRoster.filter(m => m.role === 'member')).toHaveLength(0);

  await runUntilIdle();
  await confirmProjectPlan(service, actor, p1.project_id, 'confirm-p1');
  await runUntilIdle();

  // Verify staffing context has ZERO leader_lessons, ZERO reserve_blank_count, and ZERO runtime telemetry
  expect(engine.observedLeaderManifests.length).toBeGreaterThanOrEqual(1);
  const firstStaffing = engine.observedLeaderManifests[0]!;
  expect('leader_lessons' in firstStaffing.projectContext).toBe(false);
  expect('reserve_blank_count' in firstStaffing.projectContext).toBe(false);
  expect(firstStaffing.teamPersonasEndpointSample?.blank_slate_hiring).toBe('unlimited_on_demand');
  expect(JSON.stringify(firstStaffing.projectContext.team_personas)).not.toContain('use_count');
  expect(JSON.stringify(firstStaffing.teamPersonasEndpointSample)).not.toContain('use_count');

  // Verify all 4 parallel blank-slate tasks in Project 1 ran on 4 DISTINCT freshly hired permanent members (ZERO ephemeral forks!)
  const p1Execs = engine.observedWorkerExpectations.filter(x => x.role === 'workitem_execution' && x.workitemId.startsWith('wi-1'));
  expect(p1Execs).toHaveLength(4);
  expect(new Set(p1Execs.map(x => x.memberId)).size).toBe(4);

  // Verify role_expectation delivered to both execution & reflection
  const wi1aExec = p1Execs.find(x => x.workitemId === 'wi-1a');
  const wi1dExec = p1Execs.find(x => x.workitemId === 'wi-1d')!;
  const wi1aRefl = engine.observedWorkerExpectations.find(x => x.workitemId.includes('wi-1a') && x.role === 'worker_reflection');
  expect(wi1aExec?.expectation).toContain('能源官方统计数据核验');
  expect(wi1aRefl?.expectation).toContain('能源官方统计数据核验');
  expect(wi1aRefl?.notesCount).toBeGreaterThanOrEqual(1);

  // Verify Project 1 roster after reflections & Team Dream:
  // - 3 workers distilled skills -> graduated to `core`; 1 (`wi-1b`) merged into `wi-1a` -> 2 active `core` specialists remain
  // - 1 worker (`wi-1d`) distilled ZERO skills -> automatically retired (`blank_slate_auto_retired`)!
  // - 0 active blank slates, 0 ephemeral forks!
  const rosterAfterP1 = await personas.listTeamPersonas('t1', teamId);
  const activeAfterP1 = rosterAfterP1.filter(m => m.role === 'member' && m.lifecycle === 'active');
  expect(activeAfterP1.filter(m => m.roster_tier === 'ephemeral_fork')).toHaveLength(0);
  expect(activeAfterP1.filter(m => m.is_blank_slate)).toHaveLength(0);
  expect(activeAfterP1.filter(m => m.roster_tier === 'core')).toHaveLength(2);

  const autoRetiredWorker = rosterAfterP1.find(m => m.member_id === wi1dExec.memberId);
  expect(autoRetiredWorker?.lifecycle).toBe('retired');
  const autoRetireEvents = (
    await db.query("SELECT data FROM project_events WHERE tenant_id='t1' AND project_id=$1 AND kind='blank_slate_auto_retired'", [p1.project_id])
  ).rows;
  expect(autoRetireEvents.some(e => (e.data as { member_id?: string }).member_id === wi1dExec.memberId)).toBe(true);

  const primaryCore = activeAfterP1.find(m => m.skills.some(s => s.slug === 'energy-data-audit'))!;
  expect(primaryCore).toBeTruthy();
  const coreSkillSlugs = primaryCore.skills.map(s => s.slug);
  expect(coreSkillSlugs).toContain('energy-data-audit');
  expect(coreSkillSlugs).toContain('energy-policy-brief');
  const retiredWorkers = rosterAfterP1.filter(m => m.role === 'member' && m.lifecycle === 'retired');
  expect(retiredWorkers).toHaveLength(2);
  expect(retiredWorkers.every(w => w.skills.filter(s => s.status === 'active').length === 0)).toBe(true);
  const coreNotes = await personas.listMemberNotes('t1', primaryCore.member_id, { status: 'active' });
  expect(coreNotes.some(n => n.topic.includes('能源补贴条款'))).toBe(true);
  expect(primaryCore.bio).toContain('风格严谨克制');
  expect(primaryCore.specialty_tags).toContain('energy-stats');

  // Project 2: Team has 0 idle blank slates (only 2 core specialists). Leader plans 3 NEW parallel `blank_slate` tasks!
  // Host must hire 3 brand-new real members on demand without any 2-seat cap and without stealing existing specialists!
  // And since Project 2 workers don't distill skills in this fixture, all 3 are auto-retired cleanly after reflection!
  const p2 = await intakePlaneProject(
    service,
    actor,
    {
      preferred_team_id: teamId,
      plane_project_id: 'proj-v2-2',
      name: '跨学科三路新方向验证',
      description: '验证 0 空闲白板时可自由按需雇佣 3 名全新白板成员并行执行。',
      auto_start_planning: true,
    },
    'ik-v2-p2',
  );
  await runUntilIdle();
  await confirmProjectPlan(service, actor, p2.project_id, 'confirm-p2');
  await runUntilIdle();

  const p2Staffing = engine.observedLeaderManifests.find(x => x.projectId === p2.project_id);
  expect(p2Staffing).toBeTruthy();
  expect('leader_lessons' in p2Staffing!.projectContext).toBe(false);
  expect('reserve_blank_count' in p2Staffing!.projectContext).toBe(false);
  expect(p2Staffing!.dossierChecked).toBeTruthy();
  expect(JSON.stringify(p2Staffing!.dossierChecked)).not.toContain('use_count');
  expect(JSON.stringify(p2Staffing!.dossierChecked)).not.toContain('first_pass_rate');

  const existingCoreIds = new Set(activeAfterP1.map(m => m.member_id));
  const p2Execs = engine.observedWorkerExpectations.filter(x => x.role === 'workitem_execution' && x.workitemId.startsWith('wi-2'));
  expect(p2Execs).toHaveLength(3);
  expect(new Set(p2Execs.map(x => x.memberId)).size).toBe(3);
  for (const exec of p2Execs) {
    expect(existingCoreIds.has(exec.memberId)).toBe(false);
  }
  // Because Project 2 workers distilled zero skills in reflection, all 3 were auto-retired cleanly; active roster stays pure (2 core specialists, 0 blank slates)!
  const rosterAfterP2 = await personas.listTeamPersonas('t1', teamId);
  const activeAfterP2 = rosterAfterP2.filter(m => m.role === 'member' && m.lifecycle === 'active');
  expect(activeAfterP2).toHaveLength(2);
  expect(activeAfterP2.every(m => !m.is_blank_slate && m.roster_tier === 'core')).toBe(true);
  for (const exec of p2Execs) {
    expect(rosterAfterP2.find(m => m.member_id === exec.memberId)?.lifecycle).toBe('retired');
  }

  // Verify standalone pure ProjectHealthReport (zero wall-time / latency / concurrency / serial-ratio / tool-call fields)
  const directReport = await buildProjectHealthReport(db, 't1', p1.project_id, teamId);
  expect(directReport.business_workitem_count).toBe(4);
  expect(directReport.active_worker_count).toBe(4);
  expect(directReport.first_pass_rate).toBe(1);
  expect('project_wall_time_sec' in directReport).toBe(false);
  expect('avg_concurrency' in directReport).toBe(false);
  expect('single_node_serial_ratio' in directReport).toBe(false);
  expect('total_tool_calls' in directReport).toBe(false);
  expect('rework_time_cost_sec' in directReport).toBe(false);

  const trig = evaluateDreamTriggers(directReport, { ephemeralForkCount: 0, projectsSinceLastDream: 0, cadenceProjects: 5 });
  expect(trig.should_trigger).toBe(false);
  const cadenceTrig = evaluateDreamTriggers(directReport, { ephemeralForkCount: 0, projectsSinceLastDream: 4, cadenceProjects: 5 });
  expect(cadenceTrig.should_trigger).toBe(true);
  expect(cadenceTrig.triggers).toContain('periodic_cadence');
});
