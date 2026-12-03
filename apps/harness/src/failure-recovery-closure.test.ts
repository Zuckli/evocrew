import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { LocalObjectStore, ProjectWorkspaceVfs } from '@harness/adapters';
import { FilePmFixture } from '../../../packages/adapters/src/persistent-fixtures.js';
import { ToolFixture } from '../../../packages/adapters/src/fixtures.js';
import type { Actor, ContextManifest, ProjectProjection } from '@harness/contracts';
import { PersonaStore } from '@harness/db';
import { digest } from '@harness/domain';
import { destroyTestDatabase, testDatabase } from '../../../packages/db/src/testing.js';
import { HttpHarnessClient } from '../../api/src/client.js';
import type { EngineContext, EngineResult, PiEngine } from '../../worker/src/engine.js';
import { FakePiEngine } from '../../worker/src/engine.js';
import { PiWorker } from '../../worker/src/worker.js';
import { buildHarnessApp } from './app.js';
import { HarnessService } from './gateway.js';
import { FixtureLeaderPlanner } from './leader/fixture-planner.js';
import { confirmProjectPlan, intakePlaneProject } from './plane-intake.js';

let root = '';
let db: ReturnType<typeof testDatabase>;
let app: ReturnType<typeof buildHarnessApp>;
let service: HarnessService;
let workerClient: HttpHarnessClient;
let vfs: ProjectWorkspaceVfs;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-fail-recovery-'));
  process.env.VFS_ROOT = root;
  vfs = new ProjectWorkspaceVfs(root);
  db = testDatabase();
  await db.migrate();

  const pm = new FilePmFixture(join(root, 'pm.json'));
  const objects = new LocalObjectStore(join(root, 'objects'));
  service = new HarnessService({
    db,
    pm,
    tools: new ToolFixture(),
    objects,
    leaderPlanner: new FixtureLeaderPlanner(),
    defaultRuntime: { model: { provider: 'fixture', id: 'fixture-model' } },
  });
  app = buildHarnessApp(service, {
    worker: { kind: 'worker', tenant: 'lab-tenant', id: 'worker-1' },
    api: { kind: 'api', tenant: 'lab-tenant', id: 'api' },
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  workerClient = new HttpHarnessClient(url, 'worker');
});

afterEach(async () => {
  delete process.env.VFS_ROOT;
  await app.close();
  await destroyTestDatabase(db);
  if (root) await rm(root, { recursive: true, force: true });
});

async function runFullControlTick(worker: PiWorker): Promise<void> {
  while (await service.processOne('loop')) { /* drain outbox */ }
  await service.tickLeaderAttempts('loop', 'lab-tenant');
  while (await worker.runOnce()) { /* run leased attempts */ }
  await service.settleLeaderAttempts('loop', 'lab-tenant');
  await service.tickLeaderReview('loop', 'lab-tenant');
  await service.tickWorkerFailureReflections('loop', 'lab-tenant');
  while (await worker.runOnce()) { /* run failure reflection attempts */ }
  await service.tickWorkerFailureReflections('loop', 'lab-tenant');
  await service.tickLeaderAttempts('loop', 'lab-tenant');
  while (await worker.runOnce()) { /* run leader recovery decision attempts */ }
  await service.settleLeaderAttempts('loop', 'lab-tenant');
  await service.tickPostDeliveryReflections('loop', 'lab-tenant');
  while (await worker.runOnce()) { /* run post-delivery skill reflection attempts */ }
  await service.tickPostDeliveryReflections('loop', 'lab-tenant');
  await service.tickLeaderDeliveries('loop', 'lab-tenant');
  while (await worker.runOnce()) { /* run delivery attempts */ }
  await service.tickLeaderDeliveries('loop', 'lab-tenant');
  await service.tickReadyDispatch('loop', 'lab-tenant');
}

test('Scenario 1: Budget exhaustion failure -> Worker failure reflection (saves bounded_memory + reports drafts) -> Leader retry_same_worker -> Retry inherits sandbox drafts & succeeds -> Full project completes', async () => {
  const actor: Actor = { tenant: 'lab-tenant', id: 'user-1', role: 'user', projects: ['*'], canApprove: true, canCreateProjects: true };
  const baseFake = new FakePiEngine(vfs);
  let workitemExecCount = 0;
  let retryManifestCaptured: ContextManifest | null = null;
  let retrySawCarriedDraftContent = '';

  const scriptedEngine: PiEngine = {
    async run(c: EngineContext): Promise<EngineResult> {
      const intent = c.manifest.role_intent ?? (c.manifest.role === 'leader' ? 'leader_decision' : 'workitem_execution');
      if (intent === 'workitem_execution' && c.manifest.workitem.id === '解析项目输入与梳理结构') {
        workitemExecCount += 1;
        if (workitemExecCount === 1) {
          // 1st attempt: writes intermediate research notes into CoW layer, then hits max_turns budget_exhausted!
          const mounted = await vfs.mountAttemptLayer({
            tenantId: c.manifest.tenant_id,
            projectId: c.manifest.project_id,
            attemptId: c.manifest.attempt_id,
            workitemId: c.manifest.workitem.id,
          });
          const draftFile = join(mounted.layerPath, 'notes', 'yao_sources_draft.md');
          await mkdir(dirname(draftFile), { recursive: true });
          await writeFile(draftFile, '# 姚顺雨信源草稿\n- 2025-12 出任腾讯首席 AI 科学家\n', 'utf8');

          c.emit({
            kind: 'budget_exhausted',
            payload: { limit: 'max_turns', value: 20, used: { turns: 21, tool_calls: 23 } },
          });
          c.emit({
            kind: 'agent_settled',
            payload: { aborted: false, stop_reason: 'error' },
          });
          return {
            tree: {
              header: { type: 'session', version: 3, id: c.manifest.attempt_id, timestamp: new Date().toISOString(), cwd: mounted.layerPath },
              entries: [],
              active_leaf_id: null,
            },
            aborted: false,
            stopReason: 'error',
            evidence: [],
          };
        }

        // 2nd attempt (retry): verify carry_over_attempt_id & leader guidance are present AND draft file is mounted in workspace!
        retryManifestCaptured = c.manifest;
        const mounted = await vfs.mountAttemptLayer({
          tenantId: c.manifest.tenant_id,
          projectId: c.manifest.project_id,
          attemptId: c.manifest.attempt_id,
          workitemId: c.manifest.workitem.id,
          ...(c.manifest.project_context?.carry_over_attempt_id
            ? { seedFromAttemptId: c.manifest.project_context.carry_over_attempt_id }
            : {}),
        });
        retrySawCarriedDraftContent = await readFile(join(mounted.layerPath, 'notes', 'yao_sources_draft.md'), 'utf8');
      }
      return baseFake.run(c);
    },
  };

  const worker = new PiWorker(workerClient, scriptedEngine, 'worker-1');
  const intake = await intakePlaneProject(
    service,
    actor,
    {
      plane_project_id: 'plane-fail-rec-1',
      name: '调研姚顺雨加入腾讯后的大模型改造',
      description: '验证子任务预算耗尽后的失败复盘、草稿继承与 Leader 恢复闭环。',
      auto_start_planning: true,
    },
    'intake-rec-1',
  );

  // Leader plans -> confirm plan
  await runFullControlTick(worker);
  await confirmProjectPlan(service, actor, intake.project_id, 'confirm-rec-1');

  // Drive ticks: Attempt 1 fails -> Worker failure reflection -> Leader decides retry_same_worker -> Attempt 2 succeeds -> Downstream item 2 succeeds -> Delivery!
  for (let i = 0; i < 10; i++) {
    await runFullControlTick(worker);
  }

  expect(workitemExecCount).toBe(2);
  expect(retrySawCarriedDraftContent).toContain('2025-12 出任腾讯首席 AI 科学家');
  expect(retryManifestCaptured).not.toBeNull();
  expect(retryManifestCaptured!.project_context?.carry_over_attempt_id).toBeTruthy();
  expect(retryManifestCaptured!.project_context?.carry_over_files).toContain('notes/yao_sources_draft.md');
  expect(retryManifestCaptured!.project_context?.leader_retry_guidance).toContain('anysearch');
  expect(retryManifestCaptured!.project_context?.last_failure_summary).toContain('max_turns');

  // Verify Worker bounded_memory captured the pitfall note during failure reflection!
  const personas = new PersonaStore(db);
  const workerPersona = await personas.getPersona('lab-tenant', retryManifestCaptured!.member_id);
  expect(workerPersona.bounded_memory).toContain('避坑记录');

  // Verify the entire project completed all workitems + final Leader delivery without getting stuck!
  const projRow = (await db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', ['lab-tenant', intake.project_id])).rows[0]!;
  const projData = projRow.data as ProjectProjection;
  const businessItems = projData.workitems.filter(w => !w.id.startsWith('__'));
  expect(businessItems.length).toBe(2);
  expect(businessItems.every(w => w.accepted && w.state === 'done')).toBe(true);

  const deliveryEvents = (
    await db.query(
      "SELECT data FROM project_events WHERE tenant_id='lab-tenant' AND project_id=$1 AND kind='project_delivery_published'",
      [intake.project_id],
    )
  ).rows;
  expect(deliveryEvents).toHaveLength(1);
});

test('Scenario 2: Worker failure reflection recommends reassign_worker -> Leader releases original worker and reassigns revision 2 to another team member without recovery_original_member_required deadlock', async () => {
  const actor: Actor = { tenant: 'lab-tenant', id: 'user-1', role: 'user', projects: ['*'], canApprove: true, canCreateProjects: true };
  const baseFake = new FakePiEngine(vfs);
  const executingMembers: string[] = [];

  const reassignEngine: PiEngine = {
    async run(c: EngineContext): Promise<EngineResult> {
      const intent = c.manifest.role_intent ?? (c.manifest.role === 'leader' ? 'leader_decision' : 'workitem_execution');
      if (intent === 'workitem_execution' && c.manifest.workitem.id === '解析项目输入与梳理结构') {
        executingMembers.push(c.manifest.member_id);
        if (executingMembers.length === 1) {
          c.emit({ kind: 'message_end', payload: { role: 'assistant', stop_reason: 'error', content: [] } });
          c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'error' } });
          return {
            tree: {
              header: { type: 'session', version: 3, id: c.manifest.attempt_id, timestamp: new Date().toISOString(), cwd: '/fixture' },
              entries: [],
              active_leaf_id: null,
            },
            aborted: false,
            stopReason: 'error',
            evidence: [],
          };
        }
      }
      if (intent === 'worker_failure_reflection') {
        const failPayload = {
          workitem_id: c.manifest.workitem.id,
          source_attempt_id: c.manifest.project_context?.reflection_source_attempt_id ?? null,
          failure_category: 'upstream_model_timeout',
          root_cause: '当前 Worker 会话环境异常，建议释放当前 Worker 并改派团队其他成员执行',
          completed_progress: '尚未生成有效文件',
          draft_files: [] as string[],
          recommended_action: 'reassign_worker' as const,
          next_attempt_guidance: '由新成员使用 anysearch 直接完成核验清单。',
        };
        const d = digest(failPayload);
        c.emit({ kind: 'failure.reported', payload: { ...failPayload, digest: d } });
        c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'stop' } });
        return {
          tree: {
            header: { type: 'session', version: 3, id: c.manifest.attempt_id, timestamp: new Date().toISOString(), cwd: '/fixture' },
            entries: [],
            active_leaf_id: null,
          },
          aborted: false,
          stopReason: 'stop',
          evidence: [`failure_report:${d}`],
        };
      }
      return baseFake.run(c);
    },
  };

  const worker = new PiWorker(workerClient, reassignEngine, 'worker-1');
  const intake = await intakePlaneProject(
    service,
    actor,
    {
      plane_project_id: 'plane-fail-rec-2',
      name: '跨成员改派恢复验证',
      description: '验证原 Worker 失败释放后改派给新 Worker 不会触发 recovery_original_member_required。',
      auto_start_planning: true,
    },
    'intake-rec-2',
  );

  await runFullControlTick(worker);
  await confirmProjectPlan(service, actor, intake.project_id, 'confirm-rec-2');

  for (let i = 0; i < 10; i++) {
    await runFullControlTick(worker);
  }

  expect(executingMembers.length).toBe(2);
  expect(executingMembers[0]).not.toBe(executingMembers[1]);

  const projRow = (await db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', ['lab-tenant', intake.project_id])).rows[0]!;
  const projData = projRow.data as ProjectProjection;
  expect(projData.workitems.filter(w => !w.id.startsWith('__')).every(w => w.accepted)).toBe(true);
});

test('Scenario 3: Long Chinese workitem IDs (>200 chars reconcile key) do not fail idempotency_key_required, and zero-deliverable / length-truncated sandbox run fails instead of false-positive acceptance', async () => {
  const actor: Actor = { tenant: 'lab-tenant', id: 'user-1', role: 'user', projects: ['*'], canApprove: true, canCreateProjects: true };
  const baseFake = new FakePiEngine(vfs);

  const longPlan = {
    workitems: [
      { title: 'W1 事实基线与时间线：姚顺雨身份加入腾讯经过与现任职权边界深度核查台账', description: '建立事实基线', acceptance_criteria: ['输出台账'], depends_on: [] as string[] },
      { title: 'W2 技术路线与模型产出：混元系列进展与技术主张全景对比研究报告', description: '梳理技术路线', acceptance_criteria: ['输出报告'], depends_on: ['W1 事实基线与时间线：姚顺雨身份加入腾讯经过与现任职权边界深度核查台账'] },
      { title: 'W3 支持一：算力集群基础设施与资本开支资源投入专项核验报告', description: '梳理算力投入', acceptance_criteria: ['输出报告'], depends_on: ['W1 事实基线与时间线：姚顺雨身份加入腾讯经过与现任职权边界深度核查台账'] },
      { title: 'W4 支持二：微信生态元宝产品落地与商业化协同路径分析报告', description: '梳理商业化协同', acceptance_criteria: ['输出报告'], depends_on: ['W1 事实基线与时间线：姚顺雨身份加入腾讯经过与现任职权边界深度核查台账'] },
      { title: 'W5 外部评价：行业争议点与大模型部门改造效果客观评估清单', description: '汇总外部评价', acceptance_criteria: ['输出清单'], depends_on: ['W1 事实基线与时间线：姚顺雨身份加入腾讯经过与现任职权边界深度核查台账'] },
    ],
    rationale: '超长中文标题串并行规划验证',
  };

  let zeroDeliverableInjected = false;
  let reworkTriggeredOnZeroDeliverable = false;

  const customEngine: PiEngine = {
    async run(c: EngineContext): Promise<EngineResult> {
      const intent = c.manifest.role_intent ?? (c.manifest.role === 'leader' ? 'leader_decision' : 'workitem_execution');
      if (intent === 'leader_decision' && !c.manifest.mailbox_inputs.some(m => m.text.includes('WorkerFailureReported'))) {
        const d = digest(longPlan);
        c.emit({ kind: 'plan.proposed', payload: { role: 'leader_decision', ...longPlan, digest: d } });
        c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'stop' } });
        return {
          tree: { header: { type: 'session', version: 3, id: c.manifest.attempt_id, timestamp: new Date().toISOString(), cwd: '/fixture' }, entries: [], active_leaf_id: null },
          aborted: false,
          stopReason: 'stop',
          evidence: [`plan:${d}`],
        };
      }
      if (intent === 'workitem_execution' && !zeroDeliverableInjected) {
        zeroDeliverableInjected = true;
        // Simulate a worker settling `succeeded` with NO `deliverable:` evidence (only snapshot ref added on settle) -> reviewSettledResult must reject as `rework`, never false-accept!
        c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'stop' } });
        return {
          tree: { header: { type: 'session', version: 3, id: c.manifest.attempt_id, timestamp: new Date().toISOString(), cwd: '/fixture' }, entries: [], active_leaf_id: null },
          aborted: false,
          stopReason: 'stop',
          evidence: [],
        };
      }
      return baseFake.run(c);
    },
  };

  const worker = new PiWorker(workerClient, customEngine, 'worker-1');
  const intake = await intakePlaneProject(
    service,
    actor,
    {
      plane_project_id: 'plane-long-ids-3',
      name: '超长中文工作项幂等键与空交付拦截验证',
      description: '验证超长中文依赖项对账幂等键截断哈希以及空交付拦截。',
      auto_start_planning: true,
    },
    'intake-long-3',
  );

  // Leader proposes the 5 long-Chinese-ID items -> reconcile runs without idempotency_key_required!
  await runFullControlTick(worker);
  await confirmProjectPlan(service, actor, intake.project_id, 'confirm-long-3');

  for (let i = 0; i < 14; i++) {
    await runFullControlTick(worker);
    const revEv = (await db.query("SELECT data FROM project_events WHERE tenant_id='lab-tenant' AND project_id=$1 AND kind='leader_review' AND data->>'decision'='rework'", [intake.project_id])).rows;
    if (revEv.length > 0) reworkTriggeredOnZeroDeliverable = true;
  }

  expect(reworkTriggeredOnZeroDeliverable).toBe(true);
  const projRow = (await db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', ['lab-tenant', intake.project_id])).rows[0]!;
  const projData = projRow.data as ProjectProjection;
  const activeBusiness = projData.workitems.filter(w => !w.id.startsWith('__') && w.state !== 'superseded');
  expect(activeBusiness).toHaveLength(5);
  expect(activeBusiness.every(w => w.accepted && w.state === 'done')).toBe(true);
});
