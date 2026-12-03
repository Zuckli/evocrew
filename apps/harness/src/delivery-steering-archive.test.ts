import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { FilePmFixture, FileToolFixture, JobAdapterFixture, JobToolAdapter, LocalObjectStore } from '@harness/adapters';
import type { Actor, ContextManifest, ProjectProjection } from '@harness/contracts';
import { PersonaStore, type Database } from '@harness/db';
import { destroyTestDatabase, testDatabase } from '../../../packages/db/src/testing.js';
import { buildRoleHost } from '../../worker/src/role-host.js';
import { buildTurnPrompt, validateUserFacingDeliveryReport } from '../../worker/src/sdk.js';
import { FakePiEngine } from '../../worker/src/engine.js';
import { PiWorker, type WorkerTransport } from '../../worker/src/worker.js';
import { buildHarnessApp, type ServiceIdentity } from './app.js';
import { HarnessService } from './gateway.js';
import { renderDeliveryReportHtml } from './leader/delivery.js';
import { MAX_REVIEW_REWORK_ROUNDS, type LeaderReviewer } from './leader/review.js';
import { applyLeaderDirectivesAndBroadcast } from './leader/steering.js';
import { confirmProjectPlan, intakePlaneProject, markProjectContextReady } from './plane-intake.js';

const TEST_TOKENS: Record<string, ServiceIdentity> = {
  'api-tok': { kind: 'api', tenant: 'gov-lab', id: 'api' },
  'sched-tok': { kind: 'scheduler', tenant: 'gov-lab', id: 'scheduler' },
  'worker-tok': { kind: 'worker', tenant: 'gov-lab', id: 'worker-1' },
};

class HttpWorkerTransport implements WorkerTransport {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}
  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text}`);
    return (text ? JSON.parse(text) : {}) as T;
  }
}

describe('Unit: Markdown Rendering, De-Jargoning Gate & Conversational Role Prompts', () => {
  test('renderDeliveryReportHtml compiles GFM tables, code blocks, quotes, lists, and inline marks with zero trailing hash spam', () => {
    const md = [
      '# 黄仁勋履历研究报告',
      '',
      '> 数据截止：2026-11-16（均已核对公开披露文件）',
      '',
      '## 核心阶段概览',
      '',
      '| 阶段 | 时间 | 关键里程碑 |',
      '| --- | --- | --- |',
      '| 早期职业 | 1983–1993 | 任职 **AMD** 与 `LSI Logic` |',
      '| 创立与上市 | 1993–1999 | 联合创立 NVIDIA，[SEC 招股书](https://www.sec.gov) 披露每股 `$12.00` |',
      '',
      '---',
      '',
      '1. 首条有序要点',
      '2. 第二条 *重点* 要点',
      '',
      '```bash',
      'npm test && echo "<ok>"',
      '```',
    ].join('\n');

    const html = renderDeliveryReportHtml({
      reportMarkdown: md,
      assets: [{ name: 'check.py', workitem_id: 'w1', bytes: 500, sha256: 'sha256:abcdef1234567890abcdef123456' }],
      evolvedSkills: [{ member_id: 'm12345678', slug: 'some-skill', name: 'Some Skill' }],
    });

    expect(html).toContain('<h1>黄仁勋履历研究报告</h1>');
    expect(html).toContain('<blockquote><p>数据截止：2026-11-16（均已核对公开披露文件）</p></blockquote>');
    expect(html).toContain('<table><tbody><tr><th><p>阶段</p></th><th><p>时间</p></th><th><p>关键里程碑</p></th></tr>');
    expect(html).toContain('<td><p>任职 <strong>AMD</strong> 与 <code>LSI Logic</code></p></td>');
    expect(html).toContain('<a href="https://www.sec.gov" target="_blank" rel="noopener noreferrer">SEC 招股书</a>');
    expect(html).toContain('<hr>');
    expect(html).toContain('<ol>\n<li><p>首条有序要点</p></li>\n<li><p>第二条 <em>重点</em> 要点</p></li>\n</ol>');
    expect(html).toContain('<pre><code class="language-bash">npm test &amp;&amp; echo &quot;&lt;ok&gt;&quot;</code></pre>');
    expect(html).not.toContain('check.py');
    expect(html).not.toContain('已校验交付资产索引');
    expect(html).not.toContain('本项目团队自进化沉淀技能');
  });

  test('validateUserFacingDeliveryReport blocks internal ledger codes, host debug fields, and QA self-test jargon while passing clean reports', () => {
    const polluted = [
      '# 项目交付报告',
      '- 项目：plane-60680ef7-0adf-4715-9da4-90888d9c57b7｜工作项：__leader_deliver__｜沙箱 VFS 基线：rev-18',
      '- 早年任职 AMD [F-26][C1-04]，出生信息仅线索 [R-04][R-05]。',
      '- 结论共 64 条：不可归因 35 条；不可归因不等于查无此事；学历归入不可归因。',
      '- 假 PASS 防护：反向变异自证 6/6 命中 FAIL，回填请求 BF-01。',
    ].join('\n');

    const bad = validateUserFacingDeliveryReport(polluted);
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.issues.length).toBeGreaterThanOrEqual(3);
    }

    const clean = [
      '# 黄仁勋履历调研报告',
      '',
      '## 一、早年求学与职业起步（1963–1993）',
      '黄仁勋（Jensen Huang，法定英文名 Jen-Hsun Huang）1963 年出生于台湾，先后获俄勒冈州立大学电机工程学士（BSEE）与斯坦福大学电机工程硕士（MSEE）。据 NVIDIA 1999 年上市招股书披露，他在创立 NVIDIA 前于 1983–1985 年任 AMD 微处理器设计师，1985–1993 年任职于 LSI Logic 并担任 Coreware 部门总监。',
    ].join('\n');
    expect(validateUserFacingDeliveryReport(clean)).toEqual({ ok: true });
  });

  test('resolveTools gates direct_worker & broadcast_team_notice strictly on has_user_message_wake and buildTurnPrompt continues Worker sessions naturally', () => {
    const baseLeaderManifest: ContextManifest = {
      schema_version: 1,
      id: 'm-1',
      tenant_id: 'gov-lab',
      project_id: 'p-1',
      member_id: 'ldr-1',
      binding_id: 'b-1',
      binding_generation: 1,
      attempt_id: 'att-1',
      role: 'leader',
      workitem: { id: '__leader_plan__', title: 'Leader 规划', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false },
      authority_epoch: 'auth-1',
      leader_epoch: 1,
      attempt_epoch: 1,
      plan_digest: 'sha256:111',
      work_revision: 1,
      memory_ref: null,
      pi_version: '1.4.0',
      extension_versions: { controlled_tools: '1', workspace_sandbox: '1' },
      model: { provider: 'fixture', id: 'fixture-model' },
      tools: [],
      action_slots: [],
      policy_version: 1,
      global_epoch: 1,
      project_epoch: 1,
      mailbox_inputs: [],
      reconciled_effects_highwater: '0',
      workspace_mode: 'sandbox_v1',
      role_intent: 'leader_decision',
      project_context: { has_user_message_wake: false },
    };

    const hostWithoutUserMsg = buildRoleHost(baseLeaderManifest);
    expect(hostWithoutUserMsg.tools).not.toContain('direct_worker');
    expect(hostWithoutUserMsg.tools).not.toContain('broadcast_team_notice');

    const hostWithUserMsg = buildRoleHost({
      ...baseLeaderManifest,
      project_context: { has_user_message_wake: true },
    });
    expect(hostWithUserMsg.tools).toContain('direct_worker');
    expect(hostWithUserMsg.tools).toContain('broadcast_team_notice');

    const workerManifest: ContextManifest = {
      ...baseLeaderManifest,
      role: 'member',
      role_intent: 'workitem_execution',
      workitem: {
        id: 'w-final',
        title: '最终报告合成',
        revision: 2,
        state: 'in_progress',
        dependencies: [],
        evidence: [],
        accepted: false,
        meta: { is_final_delivery: true },
      },
      project_context: {
        is_final_delivery: true,
        reopen_mode: 'review_rework',
        last_review_feedback: '请删除 [F-01] 等内部编号并合并分片正文。',
      },
    };
    const workerHost = buildRoleHost(workerManifest);
    expect(workerHost.tools).toContain('publish_project_delivery');
    const turnPrompt = buildTurnPrompt(workerHost, workerManifest, true);
    expect(turnPrompt).toContain('Leader 评审打回改进意见（同一会话续改）');
    expect(turnPrompt).toContain('请删除 [F-01] 等内部编号并合并分片正文');
  });
});

describe('Integration: Bounded In-Session Rework, Live Steering, Scoped Broadcast & Full Team Archiving', () => {
  let db: Database;
  let root: string;
  let app: FastifyInstance;
  let baseUrl: string;
  let service: HarnessService;
  let reworkRejectCounter = 0;

  beforeEach(async () => {
    reworkRejectCounter = 0;
    db = testDatabase();
    await db.migrate();
    root = await mkdtemp(join(tmpdir(), 'harness-gov-e2e-'));
    process.env.VFS_ROOT = root;

    const pm = new FilePmFixture(join(root, 'pm.json'));
    const fileTools = new FileToolFixture(join(root, 'tools.json'));
    const jobs = new JobAdapterFixture(join(root, 'jobs.json'));
    const jobTools = new JobToolAdapter(jobs);
    const objects = new LocalObjectStore(join(root, 'objects'));

    const testReviewer: LeaderReviewer = {
      name: 'bounded-test-reviewer',
      async review(input) {
        if (input.workitem.id.includes('生成核心方案') && reworkRejectCounter < 5) {
          reworkRejectCounter += 1;
          return {
            decision: 'rework',
            reason: `第 ${reworkRejectCounter} 次模拟实质性改进要求`,
            required_changes: ['补充读者导读与结论表'],
          };
        }
        return { decision: 'accept', reason: '验收通过' };
      },
    };

    service = new HarnessService({
      db,
      pm,
      tools: {
        profile: fileTools.profile,
        execute: input => (['submit_job', 'stop_job', 'release_lease', 'list_checkpoints'].includes(input.action) ? jobTools.execute(input) : fileTools.execute(input)),
        reconcile: input => (['submit_job', 'stop_job', 'release_lease', 'list_checkpoints'].includes(input.action) ? jobTools.reconcile(input) : fileTools.reconcile(input)),
      },
      objects,
      jobs,
      leaderPlanner: {
        name: 'bounded-test-reviewer',
        plan: async () => ({ workitems: [], rationale: 'unused' }),
        review: testReviewer.review.bind(testReviewer),
      },
      defaultRuntime: { model: { provider: 'fixture', id: 'fixture-model' } },
    });

    app = buildHarnessApp(service, TEST_TOKENS);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    delete process.env.VFS_ROOT;
    await app.close();
    await destroyTestDatabase(db);
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function stepControl(worker: PiWorker): Promise<void> {
    while (await service.processOne('loop')) { /* drain */ }
    await service.tickLeaderAttempts('loop', 'gov-lab');
    while (await worker.runOnce()) { /* run */ }
    await service.settleLeaderAttempts('loop', 'gov-lab');
    await service.tickLeaderReview('loop', 'gov-lab');
    await service.tickPostDeliveryReflections('loop', 'gov-lab');
    while (await worker.runOnce()) { /* reflect */ }
    await service.tickPostDeliveryReflections('loop', 'gov-lab');
    await service.tickLeaderDeliveries('loop', 'gov-lab');
    while (await worker.runOnce()) { /* fallback delivery if any */ }
    await service.tickLeaderDeliveries('loop', 'gov-lab');
    await service.tickReadyDispatch('loop', 'gov-lab');
  }

  test('Worker executes final delivery, bounded rework converges at MAX_REVIEW_REWORK_ROUNDS=2 on same Worker & same SessionTree, and Team Archive fully isolates archived teams while preserving post-mortem history', async () => {
    const actor: Actor = { tenant: 'gov-lab', id: 'u1', role: 'user', projects: ['*'], canApprove: true, canCreateProjects: true };
    const transport = new HttpWorkerTransport(baseUrl, 'worker-tok');
    const worker = new PiWorker(transport, new FakePiEngine(service.vfs), 'worker-1');

    // 1. Create Project 1 -> Leader plans 2 items (item 2 has `is_final_delivery: true`)
    const p1 = await intakePlaneProject(
      service,
      actor,
      { plane_project_id: 'p-gov-1', name: '系统架构调研', description: '产出清晰可读的调研结论', auto_start_planning: true },
      'intake-gov-1',
    );
    await stepControl(worker);
    await confirmProjectPlan(service, actor, p1.project_id, 'confirm-gov-1');

    // Drive execution: Reviewer keeps returning `rework` on item 2, but Harness MUST cap rework at MAX_REVIEW_REWORK_ROUNDS (2) -> total 3 attempts on the EXACT SAME Worker!
    for (let i = 0; i < 12; i++) {
      await stepControl(worker);
    }

    // Verify `project_delivery_published` landed WITHOUT any `__leader_deliver__` Leader session!
    const pubEvents = (
      await db.query("SELECT data FROM project_events WHERE tenant_id='gov-lab' AND project_id=$1 AND kind='project_delivery_published'", [p1.project_id])
    ).rows;
    expect(pubEvents).toHaveLength(1);

    const leaderDeliverAttempts = (
      await db.query(
        `SELECT a.id FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
         WHERE a.tenant_id='gov-lab' AND b.project_id=$1 AND b.role='leader' AND b.workitem_id='__leader_deliver__'`,
        [p1.project_id],
      )
    ).rows;
    expect(leaderDeliverAttempts).toHaveLength(0);

    // Verify bounded rework on item 2: ran 1 + MAX_REVIEW_REWORK_ROUNDS (3) attempts on the SAME Worker, inheriting snapshot_generation 0 -> 1 -> 2!
    const item2Attempts = (
      await db.query(
        `SELECT a.id, a.snapshot_generation, b.member_id, m.data AS manifest
         FROM attempts a
         JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
         JOIN context_manifests m ON m.tenant_id=a.tenant_id AND m.id=a.context_manifest_ref
         WHERE a.tenant_id='gov-lab' AND b.project_id=$1 AND left(b.workitem_id, 2) <> '__' AND b.workitem_id LIKE '%生成核心方案%'
         ORDER BY a.created_at ASC`,
        [p1.project_id],
      )
    ).rows;
    expect(item2Attempts).toHaveLength(MAX_REVIEW_REWORK_ROUNDS + 1);
    const uniqueMembers = new Set(item2Attempts.map(r => String(r.member_id)));
    expect(uniqueMembers.size).toBe(1);
    const secondManifest = item2Attempts[1]!.manifest as ContextManifest;
    expect(secondManifest.project_context?.reopen_mode).toBe('review_rework');
    expect(secondManifest.project_context?.last_review_feedback).toContain('模拟实质性改进要求');
    expect(secondManifest.project_context?.carry_over_attempt_id).toBe(String(item2Attempts[0]!.id));

    // Verify Team Dream domain-agnostic guardrail rejects single-domain survey jargon in Team Playbook
    const personas = new PersonaStore(db);
    const pollutedAttempt = await personas.manageTeamPlaybook(
      { tenant: 'gov-lab', actor: 'u1', correlation: 'test-pb' },
      p1.team_id,
      {
        playbookOps: [{ action: 'add', content: '所有项目必建 F/R/I/V 台账并跑假 PASS 防护三件套' }],
      },
    );
    expect(pollutedAttempt.ok).toBe(false);
    expect(pollutedAttempt.message).toContain('domain-agnostic');

    // 2. Test Live Steering Queue (`/internal/leases/:id/steers`) & Guardrails on `applyLeaderDirectivesAndBroadcast`
    await expect(
      applyLeaderDirectivesAndBroadcast(
        service,
        { tenant: 'gov-lab', actor: 'ldr', correlation: 'g1' },
        actor,
        p1.project_id,
        'att-no-user-wake',
        {
          directives: [{ workitem_id: 'any', instruction: '补充一点', reason: 'test' }],
          broadcasts: [],
          hasUserMessageWake: false,
          hasProposedPlan: false,
        },
        'loop',
      ),
    ).rejects.toThrow('steering_requires_user_message_wake');

    await expect(
      applyLeaderDirectivesAndBroadcast(
        service,
        { tenant: 'gov-lab', actor: 'ldr', correlation: 'g2' },
        actor,
        p1.project_id,
        'att-conflict',
        {
          directives: [],
          broadcasts: [{ notice: '微调篇幅', scope_summary: '全篇' }],
          hasUserMessageWake: true,
          hasProposedPlan: true,
        },
        'loop',
      ),
    ).rejects.toThrow('broadcast_incompatible_with_replan');

    // 2b. Verify live broadcast reopening (`broadcast_self_check` on completed items) + live `attempt_steers` delivery via `/internal/leases/:id/steers`!
    const p1ProjBefore = (await db.query("SELECT data FROM project_projections WHERE tenant_id='gov-lab' AND id=$1", [p1.project_id])).rows[0]!.data as ProjectProjection;
    const firstBizId = p1ProjBefore.workitems.find(w => !w.id.startsWith('__'))!.id;
    const appliedBc = await applyLeaderDirectivesAndBroadcast(
      service,
      { tenant: 'gov-lab', actor: 'ldr', correlation: 'g-live' },
      actor,
      p1.project_id,
      'att-user-refine-1',
      {
        directives: [],
        broadcasts: [{ notice: '请在结论段补充适用版本说明', scope_summary: '全篇结论' }],
        hasUserMessageWake: true,
        hasProposedPlan: false,
      },
      'loop',
    );
    expect(appliedBc.broadcast_id).toMatch(/^bc-/);
    expect(appliedBc.reopened_workitem_count).toBeGreaterThanOrEqual(1);

    const p1ProjAfterBc = (await db.query("SELECT data FROM project_projections WHERE tenant_id='gov-lab' AND id=$1", [p1.project_id])).rows[0]!.data as ProjectProjection;
    const reopenedFirst = p1ProjAfterBc.workitems.find(w => w.id === firstBizId)!;
    expect(reopenedFirst.accepted).toBe(false);
    expect(reopenedFirst.meta?.reopen_mode).toBe('broadcast_self_check');

    // Dispatch reopened self-check -> claim its lease -> inject a live `direct_worker` steer while running -> verify `/internal/leases/:id/steers` delivers & ACKs once!
    await service.tickReadyDispatch('loop', 'gov-lab', [p1.project_id]);
    while (await service.processOne('loop')) { /* drain ScheduleAssignment */ }

    const claimed = await transport.request<{ lease: { id: string; claim_generation: number; manifest: ContextManifest } | null }>(
      'POST',
      '/internal/leases/claim',
      { ttl_ms: 60000 },
    );
    expect(claimed.lease).not.toBeNull();
    const activeWid = claimed.lease!.manifest.workitem.id;
    const liveDir = await applyLeaderDirectivesAndBroadcast(
      service,
      { tenant: 'gov-lab', actor: 'ldr', correlation: 'g-steer-inflight' },
      actor,
      p1.project_id,
      'att-user-steer-2',
      {
        directives: [{ workitem_id: activeWid, instruction: '重点突出核心架构演进时间轴', reason: '用户追问补充' }],
        broadcasts: [],
        hasUserMessageWake: true,
        hasProposedPlan: false,
      },
      'loop',
    );
    expect(liveDir.steered_attempt_count).toBe(1);

    const steers1 = await transport.request<{ steers: { id: string; source_kind: string; message: string }[] }>(
      'POST',
      `/internal/leases/${claimed.lease!.id}/steers`,
      { claim_generation: claimed.lease!.claim_generation },
    );
    expect(steers1.steers).toHaveLength(1);
    expect(steers1.steers[0]!.message).toContain('重点突出核心架构演进时间轴');

    // Second poll returns empty (idempotent atomic delivery)
    const steers2 = await transport.request<{ steers: unknown[] }>(
      'POST',
      `/internal/leases/${claimed.lease!.id}/steers`,
      { claim_generation: claimed.lease!.claim_generation },
    );
    expect(steers2.steers).toHaveLength(0);

    // Release test lease cleanly before testing team archive occupancy guard -> archive
    await db.query("UPDATE bindings SET state='released' WHERE tenant_id='gov-lab' AND project_id=$1", [p1.project_id]);
    await db.query("UPDATE attempts SET writable=false, phase='cancelled' WHERE tenant_id='gov-lab' AND writable");
    //    - `/internal/teams/directory` shows `team_count: 0`, `archived_team_count: 1`, `specialists: []` (0 leaked workers!),
    //      while `teams` still lists Team 1 with `lifecycle: 'retired'` and its historical project `p1` intact!
    //    - Creating Project 2 automatically initializes a BRAND-NEW Team + BRAND-NEW Leader + 3 BRAND-NEW Blank-Slate Workers!
    //    - Explicitly requesting archived `preferred_team_id` is rejected!
    const archRes = await fetch(`${baseUrl}/internal/teams/${encodeURIComponent(p1.team_id)}/archive`, {
      method: 'POST',
      headers: { authorization: 'Bearer api-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ actor: { tenant: 'gov-lab', id: 'u1' }, reason: '封存旧团队复盘' }),
    });
    expect(archRes.status).toBe(200);
    const archJson = (await archRes.json()) as { team: { lifecycle: string }; changed: boolean };
    expect(archJson.changed).toBe(true);
    expect(archJson.team.lifecycle).toBe('retired');

    const dirRes = await fetch(`${baseUrl}/internal/teams/directory`, {
      headers: { authorization: 'Bearer api-tok' },
    });
    expect(dirRes.status).toBe(200);
    const dirJson = (await dirRes.json()) as {
      summary: { team_count: number; archived_team_count: number; specialist_count: number };
      teams: { team_id: string; lifecycle: string; projects: { project_id: string }[] }[];
      specialists: unknown[];
    };
    expect(dirJson.summary.team_count).toBe(0);
    expect(dirJson.summary.archived_team_count).toBe(1);
    expect(dirJson.summary.specialist_count).toBe(0);
    expect(dirJson.specialists).toHaveLength(0);
    expect(dirJson.teams).toHaveLength(1);
    expect(dirJson.teams[0]!.team_id).toBe(p1.team_id);
    expect(dirJson.teams[0]!.lifecycle).toBe('retired');
    expect(dirJson.teams[0]!.projects.some(pr => pr.project_id === p1.project_id)).toBe(true);

    // Explicit preferred_team_id pointing to archived team MUST be rejected
    await expect(
      intakePlaneProject(
        service,
        actor,
        { plane_project_id: 'p-gov-archived-ref', name: '不应绑旧团', preferred_team_id: p1.team_id },
        'intake-bad',
      ),
    ).rejects.toThrow('team_not_found');

    // New project with auto team allocation creates a brand-new team, brand-new leader, and 3 fresh blank-slate workers!
    const p2 = await intakePlaneProject(
      service,
      actor,
      { plane_project_id: 'p-gov-2', name: '全新起点项目', description: '从全新团队出发', auto_start_planning: false },
      'intake-gov-2',
    );
    expect(p2.auto_created_team).toBe(true);
    expect(p2.team_id).not.toBe(p1.team_id);

    const p2Personas = await personas.listTeamPersonas('gov-lab', p2.team_id);
    const p2Workers = p2Personas.filter(m => m.role === 'member');
    expect(p2Workers).toHaveLength(3);
    expect(p2Workers.every(w => w.is_blank_slate && w.skills.length === 0)).toBe(true);
  });
});
