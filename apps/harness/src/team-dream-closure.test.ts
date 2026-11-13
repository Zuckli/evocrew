import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { FilePmFixture, LocalObjectStore, ProjectWorkspaceVfs } from '@harness/adapters';
import { ToolFixture } from '../../../packages/adapters/src/fixtures.js';
import type { Actor, ContextManifest } from '@harness/contracts';
import { PersonaStore } from '@harness/db';
import { digest } from '@harness/domain';
import { destroyTestDatabase, testDatabase } from '../../../packages/db/src/testing.js';
import { HttpHarnessClient } from '../../api/src/client.js';
import { FakePiEngine, type EngineContext, type EngineResult } from '../../worker/src/engine.js';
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

/**
 * Scripted sandbox engine exercising:
 * - Project 1: Clean single-item run (0 friction, 0 forks) -> NREM fast-path skips LLM dream!
 * - Project 2: 1 Contract item + 4 Parallel Module items (exceeds 3 blank-slate workers -> triggers `auto-blank-fork` ephemeral_fork!)
 *   -> REM `__team_dream__` runs, de-dialects skill, writes bounded Team Playbook + shared asset, merges & retires ephemeral_fork!
 * - Project 3: Inherits Team Playbook + materialized `team-assets/templates/contract-readme.md` + merged parent skill!
 */
class FanOutDreamEngine extends FakePiEngine {
  override async run(c: EngineContext): Promise<EngineResult> {
    const intent = c.manifest.role_intent;
    if (intent === 'leader_decision' && c.manifest.project_id.includes('proj-fanout')) {
      const specialist = (c.manifest.project_context?.team_personas ?? []).find(
        m => m.role === 'member' && !m.is_blank_slate,
      );
      const plan = {
        workitems: [
          {
            id: 'c0-contract',
            title: 'C0 定义模块接口契约与校验脚本',
            description: '在 shared/schema.json 定义统一接口契约。',
            acceptance_criteria: ['产出 shared/schema.json'],
            depends_on: [] as string[],
            output_paths: ['shared/schema.json'],
          },
          ...['m1', 'm2', 'm3', 'm4'].map((mod, idx) => ({
            id: `mod-${mod}`,
            title: `实现子模块 ${mod.toUpperCase()}`,
            description: `遵守 shared/schema.json 实现 ${mod}。`,
            acceptance_criteria: [`产出 modules/${mod}.json 并符合契约`],
            depends_on: ['c0-contract'],
            ...(idx < 2 && specialist
              ? {
                  preferred_member_id: specialist.member_id,
                  assignment_mode: 'specialist' as const,
                  role_expectation: `并行实现 ${mod.toUpperCase()} 并沉淀可复用增量技能`,
                }
              : { assignment_mode: 'blank_slate' as const }),
            output_paths: [`modules/${mod}.json`],
            contract_refs: ['shared/schema.json'],
            verify_command: `node -e "const fs=require('fs'); JSON.parse(fs.readFileSync('modules/${mod}.json','utf8'));"`,
          })),
        ],
        rationale: '先落盘 shared/schema.json 活契约，再扇出 4 个并行模块实现（其中 2 路复用同一专才并发 fork，2 路按需派新白板）',
      };
      const planDigest = digest(plan);
      c.emit({ kind: 'plan.proposed', payload: { role: 'leader_decision', workitems: plan.workitems, rationale: plan.rationale, digest: planDigest } });
      c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'stop' } });
      return {
        tree: { header: { type: 'session', version: 3, id: c.manifest.attempt_id, timestamp: new Date().toISOString(), cwd: '/fixture' }, entries: [], active_leaf_id: null },
        aborted: false,
        stopReason: 'stop',
        evidence: [`plan:${planDigest}`],
      };
    }

    if (intent === 'workitem_execution' && c.manifest.project_id.includes('proj-fanout')) {
      const mounted = await this.vfs!.mountAttemptLayer({
        tenantId: c.manifest.tenant_id,
        projectId: c.manifest.project_id,
        attemptId: c.manifest.attempt_id,
        workitemId: c.manifest.workitem.id,
      });
      const outRel = c.manifest.workitem.id === 'c0-contract' ? 'shared/schema.json' : `modules/${c.manifest.workitem.id.replace('mod-', '')}.json`;
      const body =
        c.manifest.workitem.id === 'c0-contract'
          ? JSON.stringify({ version: 1, required_fields: ['module', 'status'] }, null, 2)
          : JSON.stringify({ module: c.manifest.workitem.id, status: 'ok' }, null, 2);
      const dest = join(mounted.layerPath, ...outRel.split('/'));
      await mkdir(join(mounted.layerPath, outRel.split('/')[0]!), { recursive: true });
      await writeFile(dest, body, 'utf8');
      const subPayload = { files: [{ path: outRel, bytes: Buffer.byteLength(body, 'utf8') }], summary: `Wrote ${outRel}` };
      const subDigest = digest(subPayload);
      c.emit({ kind: 'deliverable.submitted', payload: { ...subPayload, digest: subDigest } });
      c.emit({ kind: 'agent_settled', payload: { aborted: false, stop_reason: 'stop' } });
      return {
        tree: { header: { type: 'session', version: 3, id: c.manifest.attempt_id, timestamp: new Date().toISOString(), cwd: mounted.layerPath }, entries: [], active_leaf_id: null },
        aborted: false,
        stopReason: 'stop',
        evidence: [`deliverable:${subDigest}`],
      };
    }

    return super.run(c);
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-team-dream-'));
  process.env.VFS_ROOT = root;
  process.env.MAX_ACTIVE_ATTEMPTS = '6';
  db = testDatabase();
  await db.migrate();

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
    worker: { kind: 'worker', tenant: 'dream-lab', id: 'worker-1' },
    api: { kind: 'api', tenant: 'dream-lab', id: 'api' },
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  workerClient = new HttpHarnessClient(url, 'worker');
});

afterEach(async () => {
  delete process.env.VFS_ROOT;
  delete process.env.MAX_ACTIVE_ATTEMPTS;
  await app.close();
  await destroyTestDatabase(db);
  if (root) await rm(root, { recursive: true, force: true });
});

async function stepControlLoop(worker: PiWorker): Promise<void> {
  while (await service.processOne('loop')) { /* drain outbox */ }
  await service.tickLeaderAttempts('loop', 'dream-lab');
  while (await worker.runOnce()) { /* run leader/member leases */ }
  await service.settleLeaderAttempts('loop', 'dream-lab');
  await service.tickLeaderReview('loop', 'dream-lab');
  await service.tickWorkerFailureReflections('loop', 'dream-lab');
  await service.tickPostDeliveryReflections('loop', 'dream-lab');
  while (await worker.runOnce()) { /* run reflection leases */ }
  await service.tickPostDeliveryReflections('loop', 'dream-lab');
  await service.tickLeaderDeliveries('loop', 'dream-lab');
  while (await worker.runOnce()) { /* run delivery lease */ }
  await service.tickLeaderDeliveries('loop', 'dream-lab');
  await service.tickTeamDreams('loop', 'dream-lab');
  while (await worker.runOnce()) { /* run team dream lease */ }
  await service.tickTeamDreams('loop', 'dream-lab');
  await service.tickReadyDispatch('loop', 'dream-lab');
}

test('End-to-End Living Contracts + Two-Layer Team Dream + Same-Specialist Concurrent Execution Closure', async () => {
  const actor: Actor = { tenant: 'dream-lab', id: 'u1', role: 'user', projects: ['*'], canApprove: true, canCreateProjects: true };
  const vfs = new ProjectWorkspaceVfs(root);
  const worker = new PiWorker(workerClient, new FanOutDreamEngine(vfs), 'worker-1');
  const personas = new PersonaStore(db);

  // ── 1. Project 1: Clean 2-item sequential run -> v2.4 runs Layer-1 `project_dream` after every delivered project! ──
  const p1 = await intakePlaneProject(
    service,
    actor,
    { plane_project_id: 'proj-clean-1', name: '简单单线配置生成', auto_start_planning: true },
    'ik-p1',
  );
  await stepControlLoop(worker);
  await confirmProjectPlan(service, actor, p1.project_id, 'conf-p1');
  for (let i = 0; i < 12; i++) await stepControlLoop(worker);

  const p1DreamEv = (
    await db.query("SELECT data FROM project_events WHERE tenant_id='dream-lab' AND project_id=$1 AND kind='team_dream_completed'", [p1.project_id])
  ).rows;
  expect(p1DreamEv).toHaveLength(1);
  expect(p1DreamEv[0]?.data).toMatchObject({ dream_mode: 'project_dream' });

  // ── 2. Project 2: 4-way parallel fan-out (2 parallel tasks concurrently on the SAME specialist -> NO ephemeral_fork!; 2 on blank slates!) ──
  const preRoster = await personas.listTeamPersonas('dream-lab', p1.team_id);
  expect(preRoster.filter(m => m.role === 'member' && m.lifecycle === 'active' && !m.is_blank_slate).length).toBeGreaterThanOrEqual(1);

  const p2 = await intakePlaneProject(
    service,
    actor,
    { plane_project_id: 'proj-fanout-2', name: '四模块并行网关开发', preferred_team_id: p1.team_id, auto_start_planning: true },
    'ik-p2',
  );
  await stepControlLoop(worker); // Leader plans C0 + 4 parallel modules
  await confirmProjectPlan(service, actor, p2.project_id, 'conf-p2'); // Dispatches C0 first!

  // Drive C0 -> unlocks 4 parallel modules (same specialist handles 2 in parallel without forking) -> reviews + reflections + delivery + `__team_dream__`!
  for (let i = 0; i < 16; i++) await stepControlLoop(worker);

  // Verify upstream living contract `shared/schema.json` was injected into downstream module Worker's `ContextManifest.project_context.active_contracts`!
  const modManifestRows = (
    await db.query(
      `SELECT cm.data FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       JOIN context_manifests cm ON cm.tenant_id=a.tenant_id AND cm.id=a.context_manifest_ref
       WHERE a.tenant_id='dream-lab' AND b.project_id=$1 AND b.workitem_id='mod-m1' LIMIT 1`,
      [p2.project_id],
    )
  ).rows;
  expect(modManifestRows).toHaveLength(1);
  const modManifest = modManifestRows[0]!.data as ContextManifest;
  expect(modManifest.project_context?.active_contracts?.[0]).toMatchObject({
    path: 'shared/schema.json',
    excerpt: expect.stringContaining('"required_fields"'),
  });

  // Verify BOTH mod-m1 and mod-m2 were executed by the SAME specialist concurrently without spawning any ephemeral_fork!
  const modMemberRows = (
    await db.query(
      `SELECT DISTINCT b.workitem_id, b.member_id FROM bindings b
       WHERE b.tenant_id='dream-lab' AND b.project_id=$1 AND b.workitem_id IN ('mod-m1', 'mod-m2')`,
      [p2.project_id],
    )
  ).rows;
  expect(modMemberRows).toHaveLength(2);
  expect(modMemberRows[0]!.member_id).toBe(modMemberRows[1]!.member_id);

  // Verify `__team_dream__` completed and ZERO ephemeral forks were ever created!
  const p2DreamEv = (
    await db.query("SELECT data FROM project_events WHERE tenant_id='dream-lab' AND project_id=$1 AND kind='team_dream_completed'", [p2.project_id])
  ).rows;
  expect(p2DreamEv).toHaveLength(1);

  const postDreamRoster = await personas.listTeamPersonas('dream-lab', p1.team_id);
  const activeWorkers = postDreamRoster.filter(m => m.role === 'member' && m.lifecycle === 'active');
  expect(postDreamRoster.filter(w => w.roster_tier === 'ephemeral_fork')).toHaveLength(0);

  // Verify core workers hold skills distilled across the parallel modules!
  const allCoreSlugs = activeWorkers.flatMap(w => w.skills.map(s => s.slug));
  expect(allCoreSlugs.length).toBeGreaterThanOrEqual(1);

  // Verify Team Playbook was updated and `projects_since_last_dream` reset to 0!
  const playbook = await personas.getTeamPlaybook('dream-lab', p1.team_id);
  expect(playbook.projects_since_last_dream).toBe(0);
  expect(playbook.playbook_md).toContain('共享活契约');
  expect(playbook.shared_asset_paths).toContain('templates/contract-readme.md');

  // ── 3. Project 3: Next project automatically materializes `team-assets/` and injects `Team Playbook` into Leader & Workers! ──
  const p3 = await intakePlaneProject(
    service,
    actor,
    { plane_project_id: 'proj-next-3', name: '三期跨领域数据清洗', preferred_team_id: p1.team_id, auto_start_planning: true },
    'ik-p3',
  );
  const p3Vfs = await vfs.readManifest('dream-lab', p3.project_id);
  const rev1Path = vfs.revisionPath('dream-lab', p3.project_id, p3Vfs!.current_revision);
  const materializedTemplate = await readFile(join(rev1Path, 'team-assets', 'templates', 'contract-readme.md'), 'utf8');
  expect(materializedTemplate).toContain('# Project Shared Contract');

  await stepControlLoop(worker); // Leader plans p3
  const p3LeaderManifestRow = (
    await db.query(
      `SELECT cm.data FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       JOIN context_manifests cm ON cm.tenant_id=a.tenant_id AND cm.id=a.context_manifest_ref
       WHERE a.tenant_id='dream-lab' AND b.project_id=$1 AND b.role='leader' LIMIT 1`,
      [p3.project_id],
    )
  ).rows[0];
  const p3LeaderManifest = p3LeaderManifestRow!.data as ContextManifest;
  expect(p3LeaderManifest.project_context?.team_playbook).toContain('共享活契约');
  expect(p3LeaderManifest.project_context?.team_shared_assets).toContain('templates/contract-readme.md');

  // Verify Step 1 NREM Reflection Gate: clean execution on already-graduated specialists skips unnecessary worker_reflection!
  await confirmProjectPlan(service, actor, p3.project_id, 'conf-p3');
  for (let i = 0; i < 10; i++) await stepControlLoop(worker);
  const p3SkippedReflections = (
    await db.query(
      "SELECT data FROM project_events WHERE tenant_id='dream-lab' AND project_id=$1 AND kind='worker_reflection_skipped' AND data->>'reason'='clean_pass_nrem_skip'",
      [p3.project_id],
    )
  ).rows;
  expect(p3SkippedReflections.length).toBeGreaterThanOrEqual(1);
});
