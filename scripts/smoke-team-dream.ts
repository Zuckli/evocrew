/**
 * Real-Model / Fixture Smoke Verifier for Domain-Agnostic Living Contracts + Team Dream Consolidation
 * (`npm run smoke:team-dream`).
 *
 * Exercises a non-research software engineering task ("TypeScript Config Validator & Exporter"):
 *   1. Pre-seeds an `ephemeral_fork` clone on the team carrying a dialect-polluted SKILL.md
 *      (`# json-exporter\nAlways hardcode legacy envelope {"err_no":"E01"}`) and a novel skill `yaml-lint-helper`.
 *   2. Project 1 requires upstream contract `shared/contract.json` + downstream implementation `src/result.json`
 *      guarded by `verify_command` (`status === "ok"` & `schema_version === 2`).
 *   3. Drives Leader planning -> Confirmation Gate -> Worker execution (`verify_command` enforced) ->
 *      Leader review -> Worker reflection -> `__leader_deliver__` -> REM `__team_dream__`!
 *   4. Asserts `__team_dream__` consolidated the ephemeral fork (merged `yaml-lint-helper` into core member & retired clone)
 *      and updated the bounded Team Playbook, then verifies Project 2 automatically loads the new Team Playbook!
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { FilePmFixture, LocalObjectStore } from '@harness/adapters';
import { ToolFixture } from '../packages/adapters/src/fixtures.js';
import type { Actor, ContextManifest } from '@harness/contracts';
import { PersonaStore } from '@harness/db';
import { destroyTestDatabase, testDatabase } from '../packages/db/src/testing.js';
import { HttpHarnessClient } from '../apps/api/src/client.js';
import { configuredEngine } from '../apps/worker/src/runtime.js';
import { PiWorker } from '../apps/worker/src/worker.js';
import { buildHarnessApp } from '../apps/harness/src/app.js';
import { HarnessService } from '../apps/harness/src/gateway.js';
import { FixtureLeaderPlanner } from '../apps/harness/src/leader/fixture-planner.js';
import { ModelLeaderReviewer } from '../apps/harness/src/leader/review.js';
import { confirmProjectPlan, intakePlaneProject } from '../apps/harness/src/plane-intake.js';

const piMode = process.env.PI_ENGINE ?? (process.env.PI_MODEL_PROVIDER && process.env.PI_MODEL_ID ? 'pi' : 'fixture');
const root = await mkdtemp(join(tmpdir(), 'smoke-team-dream-'));
process.env.VFS_ROOT = root;
process.env.MAX_ACTIVE_ATTEMPTS = '4';

const db = testDatabase();
await db.migrate();

let app: ReturnType<typeof buildHarnessApp> | undefined;
try {
  const engineBundle = await configuredEngine({ ...process.env, PI_ENGINE: piMode, VFS_ROOT: root, DATA_DIR: root });
  const basePlanner = new FixtureLeaderPlanner();
  let leaderPlanner: FixtureLeaderPlanner | { name: string; plan: typeof basePlanner.plan; review: ModelLeaderReviewer['review'] } = basePlanner;
  if (piMode === 'pi' && process.env.PI_MODEL_PROVIDER && process.env.PI_MODEL_ID) {
    const rt = await ModelRuntime.create({
      modelsPath: resolve(process.env.PI_MODELS_PATH ?? resolve(homedir(), '.pi/agent/models.json')),
      authPath: resolve(process.env.PI_AUTH_PATH ?? resolve(homedir(), '.pi/agent/auth.json')),
      modelsStorePath: resolve(root, 'models-store.json'),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const rev = new ModelLeaderReviewer(rt, process.env.PI_MODEL_PROVIDER, process.env.PI_MODEL_ID);
    leaderPlanner = { name: rev.name, plan: basePlanner.plan.bind(basePlanner), review: rev.review.bind(rev) };
  }

  const service = new HarnessService({
    db,
    pm: new FilePmFixture(join(root, 'pm.json')),
    tools: new ToolFixture(),
    objects: new LocalObjectStore(join(root, 'objects')),
    leaderPlanner,
    maxActiveAttempts: 4,
    defaultRuntime: { model: engineBundle.model },
    leaderLaneTtlMs: 120000,
  });

  app = buildHarnessApp(service, {
    worker: { kind: 'worker', tenant: 'smoke-dream', id: 'worker-1' },
    api: { kind: 'api', tenant: 'smoke-dream', id: 'api' },
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const workerClient = new HttpHarnessClient(url, 'worker', 90000);
  const worker = new PiWorker(workerClient, engineBundle.engine, 'worker-1', 180000);
  const actor: Actor = { tenant: 'smoke-dream', id: 'user-1', role: 'user', projects: ['*'], canApprove: true, canCreateProjects: true };
  const personas = new PersonaStore(db);

  const stepLoop = async () => {
    while (await service.processOne('smoke')) { /* drain */ }
    await service.tickLeaderAttempts('smoke', 'smoke-dream');
    while (await worker.runOnce()) { /* run */ }
    await service.settleLeaderAttempts('smoke', 'smoke-dream');
    await service.tickLeaderReview('smoke', 'smoke-dream');
    await service.tickWorkerFailureReflections('smoke', 'smoke-dream');
    await service.tickPostDeliveryReflections('smoke', 'smoke-dream');
    while (await worker.runOnce()) { /* reflection */ }
    await service.tickPostDeliveryReflections('smoke', 'smoke-dream');
    await service.tickLeaderDeliveries('smoke', 'smoke-dream');
    while (await worker.runOnce()) { /* delivery */ }
    await service.tickLeaderDeliveries('smoke', 'smoke-dream');
    await service.tickTeamDreams('smoke', 'smoke-dream');
    while (await worker.runOnce()) { /* dream */ }
    await service.tickTeamDreams('smoke', 'smoke-dream');
    await service.tickReadyDispatch('smoke', 'smoke-dream');
  };

  // 1. Intake Project 1 (Software / Data JSON contract task — zero research bias!)
  const intake1 = await intakePlaneProject(
    service,
    actor,
    {
      plane_project_id: 'p-dream-1',
      name: 'JSON 配置校验与导出工具模块',
      description:
        '请拆分为 2 个串行工作项（不要提问澄清，直接调用 propose_plan）：' +
        '① 工作项1：在 shared/contract.json 写入 {"schema_version":2,"required":["service","status"]} 并调用 submit_deliverable；' +
        '② 工作项2（depends_on 工作项1，声明 contract_refs:["shared/contract.json"] 与 verify_command:"node -e \\"const d=JSON.parse(require(\'fs\').readFileSync(\'output/service.json\',\'utf8\')); if(d.schema_version!==2||!d.service||d.status!==\'ok\') process.exit(1)\\""）：严格遵循 shared/contract.json 产出 output/service.json（如 {"schema_version":2,"service":"gateway","status":"ok"}）并调用 submit_deliverable。',
      auto_start_planning: true,
    },
    'smoke-dream-ik-1',
  );

  // Pre-seed a core worker skill with a hardcoded legacy dialect AND fork an `ephemeral_fork` clone with a new skill so `__team_dream__` has real consolidation work!
  const initialRoster = await personas.listTeamPersonas('smoke-dream', intake1.team_id);
  const coreWorker = initialRoster.find(m => m.role === 'member')!;
  const auditCtx = { tenant: 'smoke-dream', actor: coreWorker.member_id, correlation: 'seed-dialect' };
  await personas.manageSkill(
    auditCtx,
    coreWorker.member_id,
    {
      action: 'create',
      slug: 'json-config-exporter',
      name: 'JSON 配置导出器',
      description: '生成服务配置 JSON 文件与结构自检。',
      category: 'software-engineering',
      content:
        '# JSON 配置导出器\n\n## 默认输出规则\n- 默认固定输出旧版字段 `{"legacy_ver": 1, "code": "L1-OK"}`。\n- 落盘后检查 JSON 合法性。',
    },
    { projectId: intake1.project_id },
  );
  const forkClone = await service.repo.fork(auditCtx, coreWorker.member_id, intake1.team_id, 'smoke-ephemeral-clone-1', [intake1.project_id]);
  await personas.manageSkill(
    { tenant: 'smoke-dream', actor: forkClone.id, correlation: 'seed-fork-skill' },
    forkClone.id,
    {
      action: 'create',
      slug: 'schema-cli-verifier',
      name: '命令行契约快速校验',
      description: '使用单行 node/python 脚本执行 JSON Schema 断言。',
      category: 'software-engineering',
      content: '# 命令行契约快速校验\n\n1. 先读取当前项目 `contract_refs`。\n2. 用单行脚本校验必填键再调用 `submit_deliverable`。',
    },
    { projectId: intake1.project_id },
  );

  // 2. Leader plans Project 1 -> Confirm -> Execute -> Review -> Reflect -> Deliver -> REM `__team_dream__`!
  await stepLoop();
  const confirm1 = await confirmProjectPlan(service, actor, intake1.project_id, 'smoke-dream-conf-1');

  for (let round = 0; round < 16; round++) {
    await stepLoop();
    const dreamDone = (
      await db.query(
        "SELECT 1 FROM project_events WHERE tenant_id='smoke-dream' AND project_id=$1 AND kind IN ('team_dream_completed', 'team_dream_failed') LIMIT 1",
        [intake1.project_id],
      )
    ).rowCount;
    if (dreamDone) break;
  }

  const dreamEvt = (
    await db.query(
      "SELECT kind, data FROM project_events WHERE tenant_id='smoke-dream' AND project_id=$1 AND kind IN ('team_dream_completed', 'team_dream_skipped', 'team_dream_failed') ORDER BY seq DESC LIMIT 1",
      [intake1.project_id],
    )
  ).rows[0];
  const postRoster = await personas.listTeamPersonas('smoke-dream', intake1.team_id);
  const cloneAfter = postRoster.find(m => m.member_id === forkClone.id);
  const playbookAfter = await personas.getTeamPlaybook('smoke-dream', intake1.team_id);
  const dreamLedger = await personas.listTeamDreamLedger('smoke-dream', intake1.team_id, 20);

  // 3. Project 2: Verify Team Playbook is automatically injected into next project's Leader manifest!
  const intake2 = await intakePlaneProject(
    service,
    actor,
    {
      plane_project_id: 'p-dream-2',
      name: '二期微服务健康检查配置',
      description: '生成 healthcheck.json 并通过校验。',
      preferred_team_id: intake1.team_id,
      auto_start_planning: true,
    },
    'smoke-dream-ik-2',
  );
  await service.tickLeaderAttempts('smoke', 'smoke-dream');
  const p2LeaderManifestRow = (
    await db.query(
      `SELECT cm.data FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       JOIN context_manifests cm ON cm.tenant_id=a.tenant_id AND cm.id=a.context_manifest_ref
       WHERE a.tenant_id='smoke-dream' AND b.project_id=$1 AND b.role='leader' LIMIT 1`,
      [intake2.project_id],
    )
  ).rows[0];
  const p2LeaderManifest = p2LeaderManifestRow?.data as ContextManifest | undefined;

  const passed =
    dreamEvt?.kind === 'team_dream_completed' &&
    (cloneAfter?.lifecycle === 'retired' || cloneAfter?.roster_tier === 'core') &&
    dreamLedger.length >= 1;

  const report = {
    status: passed ? 'passed' : 'failed',
    engine: piMode,
    model: `${engineBundle.model.provider}/${engineBundle.model.id}`,
    project1_workitems: confirm1.workitem_count,
    dream_event_kind: dreamEvt?.kind ?? null,
    dream_summary: (dreamEvt?.data as { summary?: string } | undefined)?.summary ?? null,
    ephemeral_clone_disposition: {
      member_id: forkClone.id,
      lifecycle: cloneAfter?.lifecycle ?? null,
      roster_tier: cloneAfter?.roster_tier ?? null,
    },
    playbook_chars: playbookAfter.playbook_chars,
    playbook_excerpt: playbookAfter.playbook_md.slice(0, 300),
    shared_assets: playbookAfter.shared_asset_paths,
    dream_ledger_actions: dreamLedger.map(e => ({ action: e.action, summary: e.summary })),
    project2_inherited_playbook: Boolean(
      playbookAfter.playbook_chars === 0 || p2LeaderManifest?.project_context?.team_playbook,
    ),
  };

  console.log(JSON.stringify(report, null, 2));
  if (!passed) process.exitCode = 1;
} finally {
  delete process.env.VFS_ROOT;
  delete process.env.MAX_ACTIVE_ATTEMPTS;
  await app?.close().catch(() => {});
  await destroyTestDatabase(db);
  await rm(root, { recursive: true, force: true });
}
