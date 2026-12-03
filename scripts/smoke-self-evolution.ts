/**
 * End-to-End Cross-Project Self-Evolution Smoke Verifier (`npm run smoke:self-evolution`).
 *
 * Proves the complete closed loop over real PostgreSQL + CoW Sandbox VFS + Plane Adapter + Live SSE:
 *   1. Project 1 manual intake -> auto team binding -> initial CSV attachment uploaded & materialized into `inputs/`
 *   2. Leader (`PI_ENGINE=pi` real LLM or `fixture`) inspects `inputs/` & team personas and proposes DAG plan -> syncs Plane Issues + `blocked_by`
 *   3. Plan Confirmation Gate pauses execution -> user confirms -> Blank-Slate Worker executes in CoW sandbox (`read`/`write`/`bash` + `submit_deliverable`)
 *   4. Leader accepts deliverables -> commits to VFS + registers verified SHA-256 assets -> triggers Worker `worker_reflection`
 *   5. Worker distills reusable Hermes `SKILL.md` into `member_skills` and graduates `is_blank_slate: true -> false`
 *   6. Leader runs `__leader_deliver__` -> writes《项目交付报告》to Plane Pages + updates Plane Project Description + Asset Center
 *   7. Project 2 arrives -> Leader sees graduated Specialist Worker -> Worker claims Project 2 lease with the distilled `SKILL.md` loaded in its Pi manifest!
 */
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalObjectStore, PlaneHttpClient, PlaneNativeClient, PlanePmAdapter, ProjectWorkspaceVfs } from '@harness/adapters';
import { ToolFixture } from '../packages/adapters/src/fixtures.js';
import type { Actor, ContextManifest } from '@harness/contracts';
import { PersonaStore } from '@harness/db';
import { destroyTestDatabase, testDatabase } from '../packages/db/src/testing.js';
import { HttpHarnessClient } from '../apps/api/src/client.js';
import { configuredEngine } from '../apps/worker/src/runtime.js';
import { PiWorker } from '../apps/worker/src/worker.js';
import { buildHarnessApp } from '../apps/harness/src/app.js';
import { listProjectAssets } from '../apps/harness/src/assets/surface.js';
import { HarnessService } from '../apps/harness/src/gateway.js';
import { registerVerifiedBytesAsProjectAsset } from '../apps/harness/src/leader/deliverable-assets.js';
import { FixtureLeaderPlanner } from '../apps/harness/src/leader/fixture-planner.js';
import { confirmProjectPlan, intakePlaneProject, markProjectContextReady } from '../apps/harness/src/plane-intake.js';

const piMode = process.env.PI_ENGINE ?? (process.env.PI_MODEL_PROVIDER && process.env.PI_MODEL_ID ? 'pi' : 'fixture');
const root = await mkdtemp(join(tmpdir(), 'smoke-self-evolution-'));
process.env.VFS_ROOT = root;
process.env.MAX_ACTIVE_ATTEMPTS = '4';

const db = testDatabase();
await db.migrate();

let seq = 1;
const planeProjects = new Map<string, Record<string, unknown>>([
  ['p-evo-1', { id: 'p-evo-1', name: '销售CSV指标审计', identifier: 'SALE1', description: '请读取 inputs/sales.csv 计算总销售额，写出 summary.md 并沉淀 CSV 审计技能。' }],
  ['p-evo-2', { id: 'p-evo-2', name: '二期销售月报核验', identifier: 'SALE2', description: '请复用团队已有的 CSV 审计技能核验新报表并输出 report.md。' }],
]);
const planeIssues = new Map<string, Record<string, unknown>>();
const planeBlockedBy = new Map<string, Set<string>>();
const planePages = new Map<string, Record<string, unknown>>();
const planeComments = new Map<string, Record<string, unknown>[]>();

const planeServer = createServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    res.setHeader('Content-Type', 'application/json');
    const send = (status: number, data: unknown) => { res.statusCode = status; res.end(JSON.stringify(data)); };

    const pm = /^\/api\/v1\/workspaces\/lab\/projects\/([^/]+)\/$/.exec(path);
    if (pm) {
      const p = planeProjects.get(pm[1]!);
      if (!p) return send(404, {});
      if (method === 'GET') return send(200, p);
      if (method === 'PATCH') { const next = { ...p, ...body, updated_at: `v${++seq}` }; planeProjects.set(pm[1]!, next); return send(200, next); }
    }
    if (path.endsWith('/states/')) {
      return send(200, { results: [{ id: 'st-todo', group: 'unstarted' }, { id: 'st-doing', group: 'started' }, { id: 'st-done', group: 'completed' }], next_page_results: false });
    }
    const il = /^\/api\/v1\/workspaces\/lab\/projects\/([^/]+)\/issues\/$/.exec(path);
    if (il) {
      const pid = il[1]!;
      if (method === 'GET') return send(200, { results: [...planeIssues.values()].filter(i => i.project_id === pid), next_page_results: false });
      if (method === 'POST') { const id = `iss-${++seq}`; const created = { id, project_id: pid, sequence_id: seq, state: 'st-todo', updated_at: `v${seq}`, ...body }; planeIssues.set(id, created); return send(201, created); }
    }
    const idet = /^\/api\/v1\/workspaces\/lab\/projects\/([^/]+)\/issues\/([^/]+)\/$/.exec(path);
    if (idet) {
      const item = planeIssues.get(idet[2]!);
      if (!item) return send(404, {});
      if (method === 'GET') return send(200, item);
      if (method === 'PATCH') { const next = { ...item, ...body, updated_at: `v${++seq}` }; planeIssues.set(idet[2]!, next); return send(200, next); }
    }
    const cm = /^\/api\/v1\/workspaces\/lab\/projects\/([^/]+)\/issues\/([^/]+)\/comments\/$/.exec(path);
    if (cm) {
      const arr = planeComments.get(cm[2]!) ?? [];
      if (method === 'GET') return send(200, { results: arr, next_page_results: false });
      if (method === 'POST') { const c = { id: `c-${++seq}`, ...body }; arr.push(c); planeComments.set(cm[2]!, arr); return send(201, c); }
    }
    const rmMatch = /^\/api\/v1\/workspaces\/lab\/projects\/([^/]+)\/work-items\/([^/]+)\/relations\/$/.exec(path);
    if (rmMatch) {
      const pid = rmMatch[1]!, iid = rmMatch[2]!;
      const set = planeBlockedBy.get(iid) ?? new Set<string>();
      planeBlockedBy.set(iid, set);
      if (method === 'GET') return send(200, { blocked_by: [...set].map(x => ({ project_id: pid, issue_id: x })), blocking: [], relates_to: [] });
      if (method === 'POST') { for (const x of (body.issues as string[]) ?? []) set.add(x); return send(201, []); }
      if (method === 'DELETE') { const r = url.searchParams.get('related_issue'); if (r) set.delete(r); res.statusCode = 204; return res.end(); }
    }
    const pg = /^\/api\/v1\/workspaces\/lab\/projects\/([^/]+)\/pages\/$/.exec(path);
    if (pg) {
      const pid = pg[1]!;
      if (method === 'GET') return send(200, { results: [...planePages.values()].filter(p => p.project_id === pid), next_page_results: false });
      if (method === 'POST') { const id = `pg-${++seq}`; const created = { id, project_id: pid, updated_at: `v${seq}`, ...body }; planePages.set(id, created); return send(201, created); }
    }
    const pgd = /^\/api\/v1\/workspaces\/lab\/projects\/([^/]+)\/pages\/([^/]+)\/$/.exec(path);
    if (pgd && method === 'PATCH') {
      const updated = { ...(planePages.get(pgd[2]!) ?? { id: pgd[2]! }), ...body, updated_at: `v${++seq}` };
      planePages.set(pgd[2]!, updated);
      return send(200, updated);
    }
    return send(404, {});
  });
});

planeServer.listen(0, '127.0.0.1');
await once(planeServer, 'listening');
const planePort = (planeServer.address() as { port: number }).port;

let app: ReturnType<typeof buildHarnessApp> | undefined;
try {
  const engineBundle = await configuredEngine({ ...process.env, PI_ENGINE: piMode, VFS_ROOT: root, DATA_DIR: root });
  const native = new PlaneNativeClient(new PlaneHttpClient({ baseUrl: `http://127.0.0.1:${planePort}`, workspace: 'lab', apiKey: 'pat' }), join(root, 'journal.json'));
  const pm = new PlanePmAdapter(native, join(root, 'authority.json'), join(root, 'mirror.json'));
  const objects = new LocalObjectStore(join(root, 'objects'));
  const service = new HarnessService({
    db,
    pm,
    tools: new ToolFixture(),
    objects,
    leaderPlanner: new FixtureLeaderPlanner(),
    defaultRuntime: { model: engineBundle.model },
    leaderLaneTtlMs: 120000,
  });

  app = buildHarnessApp(service, {
    worker: { kind: 'worker', tenant: 'smoke', id: 'worker-1' },
    api: { kind: 'api', tenant: 'smoke', id: 'api' },
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const workerClient = new HttpHarnessClient(url, 'worker', 60000);
  const apiClient = new HttpHarnessClient(url, 'api', 30000);
  const worker = new PiWorker(workerClient, engineBundle.engine, 'worker-1', 120000);
  const actor: Actor = { tenant: 'smoke', id: 'user-1', role: 'user', projects: ['*'], canApprove: true, canCreateProjects: true };
  const personas = new PersonaStore(db);

  const stepLoop = async () => {
    while (await service.processOne('smoke')) { /* drain */ }
    await service.tickLeaderAttempts('smoke', 'smoke');
    while (await worker.runOnce()) { /* run */ }
    await service.settleLeaderAttempts('smoke', 'smoke');
    await service.tickLeaderReview('smoke', 'smoke');
    await service.tickPostDeliveryReflections('smoke', 'smoke');
    while (await worker.runOnce()) { /* reflection */ }
    await service.tickPostDeliveryReflections('smoke', 'smoke');
    await service.tickLeaderDeliveries('smoke', 'smoke');
    while (await worker.runOnce()) { /* delivery */ }
    await service.tickLeaderDeliveries('smoke', 'smoke');
    await service.tickReadyDispatch('smoke', 'smoke');
    await pm.flush(50);
  };

  // Project 1
  const intake1 = await intakePlaneProject(
    service,
    actor,
    {
      plane_project_id: 'p-evo-1',
      name: '销售CSV指标审计',
      identifier: 'SALE1',
      description: '请拆分为 1 个子任务：读取 inputs/sales.csv 计算总金额并写入 summary.md，完成后调用 submit_deliverable。',
      auto_start_planning: false,
    },
    'smoke-intake-1',
  );
  await registerVerifiedBytesAsProjectAsset(
    db,
    objects,
    { tenant: 'smoke', actor: 'user-1', correlation: 'smoke-up-1' },
    {
      projectId: intake1.project_id,
      name: 'sales.csv',
      bytes: Buffer.from('item,amount\nA,120\nB,280\n'),
      intentSeed: 'sales-csv-1',
    },
  );
  await markProjectContextReady(service, actor, intake1.project_id, {}, 'smoke-ctx-1');

  await stepLoop(); // Leader plans Project 1
  const confirm1 = await confirmProjectPlan(service, actor, intake1.project_id, 'smoke-confirm-1');

  for (let i = 0; i < 12; i++) {
    await stepLoop();
    const published = (
      await db.query("SELECT 1 FROM project_events WHERE tenant_id='smoke' AND project_id=$1 AND kind='project_delivery_published' LIMIT 1", [intake1.project_id])
    ).rowCount;
    if (published) break;
  }

  const sseDump = await apiClient.raw('GET', `/internal/projects/${intake1.project_id}/agent-sessions/stream?once=1`);
  const sseText = sseDump.body.toString('utf8');
  const assets1 = await listProjectAssets(db, 'smoke', intake1.project_id, { limit: 20 });
  const teamAfter1 = await personas.listTeamPersonas('smoke', intake1.team_id);
  const graduated = teamAfter1.filter(p => p.role === 'member' && !p.is_blank_slate && p.skills.length > 0);

  // Project 2
  const intake2 = await intakePlaneProject(
    service,
    actor,
    {
      plane_project_id: 'p-evo-2',
      name: '二期销售月报核验',
      identifier: 'SALE2',
      description: '请拆分为 1 个 CSV 数据审计子任务，优先指派团队中已具备 CSV 相关技能的专长 Worker 执行。',
      preferred_team_id: intake1.team_id,
      auto_start_planning: true,
    },
    'smoke-intake-2',
  );
  await stepLoop(); // Leader plans Project 2
  await confirmProjectPlan(service, actor, intake2.project_id, 'smoke-confirm-2');

  const p2ManifestRow = (
    await db.query(
      `SELECT m.data FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       JOIN context_manifests m ON m.tenant_id=a.tenant_id AND m.id=a.context_manifest_ref
       WHERE a.tenant_id='smoke' AND b.project_id=$1 AND b.role='member'
       ORDER BY a.created_at ASC LIMIT 1`,
      [intake2.project_id],
    )
  ).rows[0];
  const p2Manifest = p2ManifestRow?.data as ContextManifest | undefined;

  const summary = {
    status:
      planePages.size >= 1 &&
      assets1.items.length >= 2 &&
      graduated.length >= 1 &&
      sseText.includes('assistant.text_delta') &&
      Boolean(p2Manifest && !p2Manifest.persona_snapshot?.is_blank_slate && (p2Manifest.persona_snapshot?.skills_catalog.length ?? 0) >= 1)
        ? 'passed'
        : 'failed',
    engine: piMode,
    model: `${engineBundle.model.provider}/${engineBundle.model.id}`,
    project1_planned_workitems: confirm1.workitem_count,
    plane_issues_synced: planeIssues.size,
    plane_delivery_pages_written: planePages.size,
    verified_assets_count: assets1.items.length,
    graduated_workers: graduated.map(g => ({ member_id: g.member_id, skills: g.skills.map(s => s.slug) })),
    sse_has_text_delta: sseText.includes('assistant.text_delta'),
    project2_assigned_specialist: p2Manifest?.member_id ?? null,
    project2_loaded_skills: p2Manifest?.persona_snapshot?.skills_catalog.map(s => s.slug) ?? [],
  };

  console.log(JSON.stringify(summary, null, 2));
  if (summary.status !== 'passed') process.exitCode = 1;
} finally {
  delete process.env.VFS_ROOT;
  await app?.close().catch(() => {});
  await new Promise<void>(resolve => planeServer.close(() => resolve()));
  await destroyTestDatabase(db);
  await rm(root, { recursive: true, force: true });
}
