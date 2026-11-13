import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { LocalObjectStore, PlaneHttpClient, PlaneNativeClient, PlanePmAdapter, ProjectWorkspaceVfs } from '@harness/adapters';
import { ToolFixture } from '../../../packages/adapters/src/fixtures.js';
import type { Actor, ContextManifest } from '@harness/contracts';
import { PersonaStore } from '@harness/db';
import { destroyTestDatabase, testDatabase } from '../../../packages/db/src/testing.js';
import { HttpHarnessClient } from '../../api/src/client.js';
import { FakePiEngine } from '../../worker/src/engine.js';
import { PiWorker } from '../../worker/src/worker.js';
import { buildHarnessApp } from './app.js';
import { HarnessService } from './gateway.js';
import { FixtureLeaderPlanner } from './leader/fixture-planner.js';
import { listProjectAssets } from './assets/surface.js';
import { registerVerifiedBytesAsProjectAsset } from './leader/deliverable-assets.js';
import { confirmProjectPlan, intakePlaneProject, markProjectContextReady } from './plane-intake.js';

let root = '';
let planeServer: Server;
let db: ReturnType<typeof testDatabase>;
let app: ReturnType<typeof buildHarnessApp>;
let service: HarnessService;
let workerClient: HttpHarnessClient;

interface MockPlaneState {
  projects: Map<string, Record<string, unknown>>;
  issues: Map<string, Record<string, unknown>>;
  blockedBy: Map<string, Set<string>>;
  pages: Map<string, Record<string, unknown>>;
  comments: Map<string, Record<string, unknown>[]>;
}
let planeState: MockPlaneState;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-closure-p5-'));
  process.env.VFS_ROOT = root;
  db = testDatabase();
  await db.migrate();

  let seq = 1;
  planeState = {
    projects: new Map([
      ['plane-proj-1', { id: 'plane-proj-1', name: '电商日志异常检测', identifier: 'ECOM1', description: '原始需求：分析上传日志并产出排查报告。' }],
      ['plane-proj-2', { id: 'plane-proj-2', name: '二期日志巡检自动化', identifier: 'ECOM2', description: '复用一期沉淀经验完成二期巡检。' }],
    ]),
    issues: new Map(),
    blockedBy: new Map(),
    pages: new Map(),
    comments: new Map(),
  };

  planeServer = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const path = url.pathname;
      const method = req.method ?? 'GET';
      res.setHeader('Content-Type', 'application/json');
      const send = (status: number, payload: unknown) => { res.statusCode = status; res.end(JSON.stringify(payload)); };

      const projDetail = /^\/api\/v1\/workspaces\/lab\/projects\/([^/]+)\/$/.exec(path);
      if (projDetail) {
        const pid = projDetail[1]!;
        const p = planeState.projects.get(pid);
        if (!p) return send(404, {});
        if (method === 'GET') return send(200, p);
        if (method === 'PATCH') {
          const next = { ...p, ...body, updated_at: `v${++seq}` };
          planeState.projects.set(pid, next);
          return send(200, next);
        }
      }

      if (path.endsWith('/states/') && method === 'GET') {
        return send(200, { results: [{ id: 'st-todo', group: 'unstarted' }, { id: 'st-doing', group: 'started' }, { id: 'st-done', group: 'completed' }], next_page_results: false });
      }

      const issuesList = /^\/api\/v1\/workspaces\/lab\/projects\/([^/]+)\/issues\/$/.exec(path);
      if (issuesList) {
        const pid = issuesList[1]!;
        if (method === 'GET') {
          const list = [...planeState.issues.values()].filter(i => i.project_id === pid);
          return send(200, { results: list, next_page_results: false });
        }
        if (method === 'POST') {
          const iid = `issue-${++seq}`;
          const sanitizedDesc = typeof body.description_html === 'string'
            ? `<div>${body.description_html.replace(/^<div>([\s\S]*)<\/div>$/, '$1').replace(/<(br|hr)\s*\/?>/gi, '<$1>').replaceAll('&quot;', '"').replaceAll('&#39;', "'")}</div>`
            : body.description_html;
          const created = { id: iid, project_id: pid, sequence_id: seq, state: 'st-todo', updated_at: `v${seq}`, ...body, ...(sanitizedDesc !== undefined ? { description_html: sanitizedDesc } : {}) };
          planeState.issues.set(iid, created);
          return send(201, created);
        }
      }

      const issueDetail = /^\/api\/v1\/workspaces\/lab\/projects\/([^/]+)\/issues\/([^/]+)\/$/.exec(path);
      if (issueDetail) {
        const iid = issueDetail[2]!;
        const item = planeState.issues.get(iid);
        if (!item) return send(404, {});
        if (method === 'GET') return send(200, item);
        if (method === 'PATCH') {
          const sanitizedDesc = typeof body.description_html === 'string'
            ? `<div>${body.description_html.replace(/^<div>([\s\S]*)<\/div>$/, '$1').replace(/<(br|hr)\s*\/?>/gi, '<$1>').replaceAll('&quot;', '"').replaceAll('&#39;', "'")}</div>`
            : undefined;
          const next = { ...item, ...body, ...(sanitizedDesc !== undefined ? { description_html: sanitizedDesc } : {}), updated_at: `v${++seq}` };
          planeState.issues.set(iid, next);
          return send(200, next);
        }
      }

      const commentsMatch = /^\/api\/v1\/workspaces\/lab\/projects\/([^/]+)\/issues\/([^/]+)\/comments\/$/.exec(path);
      if (commentsMatch) {
        const iid = commentsMatch[2]!;
        const arr = planeState.comments.get(iid) ?? [];
        if (method === 'GET') return send(200, { results: arr, next_page_results: false });
        if (method === 'POST') {
          const cleanedComment = typeof body.comment_html === 'string'
            ? body.comment_html.replace(/<(br|hr)\s*\/?>/gi, '<$1>').replaceAll('&quot;', '"').replaceAll('&#39;', "'")
            : body.comment_html;
          const c = { id: `c-${++seq}`, ...body, ...(cleanedComment !== undefined ? { comment_html: cleanedComment } : {}) };
          arr.push(c);
          planeState.comments.set(iid, arr);
          return send(201, c);
        }
      }

      const relMatch = /^\/api\/v1\/workspaces\/lab\/projects\/([^/]+)\/work-items\/([^/]+)\/relations\/$/.exec(path);
      if (relMatch) {
        const pid = relMatch[1]!, iid = relMatch[2]!;
        const set = planeState.blockedBy.get(iid) ?? new Set<string>();
        planeState.blockedBy.set(iid, set);
        if (method === 'GET') {
          return send(200, { blocked_by: [...set].map(depId => ({ project_id: pid, issue_id: depId })), blocking: [], relates_to: [] });
        }
        if (method === 'POST') {
          for (const depId of (body.issues as string[]) ?? []) set.add(depId);
          return send(201, []);
        }
        if (method === 'DELETE') {
          const rel = url.searchParams.get('related_issue');
          if (rel) set.delete(rel);
          res.statusCode = 204;
          return res.end();
        }
      }

      const pagesList = /^\/api\/v1\/workspaces\/lab\/projects\/([^/]+)\/pages\/$/.exec(path);
      if (pagesList) {
        const pid = pagesList[1]!;
        if (method === 'GET') {
          return send(200, { results: [...planeState.pages.values()].filter(p => p.project_id === pid), next_page_results: false });
        }
        if (method === 'POST') {
          const pageId = `page-${++seq}`;
          const created = { id: pageId, project_id: pid, updated_at: `v${seq}`, ...body };
          planeState.pages.set(pageId, created);
          return send(201, created);
        }
      }

      const pageDetail = /^\/api\/v1\/workspaces\/lab\/projects\/([^/]+)\/pages\/([^/]+)\/$/.exec(path);
      if (pageDetail && method === 'PATCH') {
        const pageId = pageDetail[2]!;
        const prior = planeState.pages.get(pageId) ?? { id: pageId };
        const updated = { ...prior, ...body, updated_at: `v${++seq}` };
        planeState.pages.set(pageId, updated);
        return send(200, updated);
      }

      return send(404, {});
    });
  });
  planeServer.listen(0, '127.0.0.1');
  await once(planeServer, 'listening');
  const port = (planeServer.address() as { port: number }).port;

  const native = new PlaneNativeClient(new PlaneHttpClient({ baseUrl: `http://127.0.0.1:${port}`, workspace: 'lab', apiKey: 'test-pat' }), join(root, 'journal.json'));
  const pm = new PlanePmAdapter(native, join(root, 'authority.json'), join(root, 'mirror.json'));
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
  const harnessUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  workerClient = new HttpHarnessClient(harnessUrl, 'worker');
});

afterEach(async () => {
  delete process.env.VFS_ROOT;
  await app.close();
  await new Promise<void>(resolve => planeServer.close(() => resolve()));
  await destroyTestDatabase(db);
  if (root) await rm(root, { recursive: true, force: true });
});

async function runControlStep(worker: PiWorker, pm: PlanePmAdapter): Promise<void> {
  while (await service.processOne('loop')) { /* drain outbox */ }
  await service.tickLeaderAttempts('loop', 'lab-tenant');
  while (await worker.runOnce()) { /* run worker leases */ }
  await service.settleLeaderAttempts('loop', 'lab-tenant');
  await service.tickLeaderReview('loop', 'lab-tenant');
  await service.tickPostDeliveryReflections('loop', 'lab-tenant');
  while (await worker.runOnce()) { /* run reflection leases */ }
  await service.tickPostDeliveryReflections('loop', 'lab-tenant');
  await service.tickLeaderDeliveries('loop', 'lab-tenant');
  while (await worker.runOnce()) { /* run delivery lease */ }
  await service.tickLeaderDeliveries('loop', 'lab-tenant');
  await service.tickReadyDispatch('loop', 'lab-tenant');
  await pm.flush(50);
}

test('Full Plane E2E Closure: Manual Intake -> Attachment VFS -> Leader Plan + blocked_by -> Plan Gate Confirm -> Blank-Slate Worker Execution & Hermes Skill Evolution -> Plane Pages/Desc/Asset Delivery -> Project 2 Specialist Reuse', async () => {
  const actor: Actor = { tenant: 'lab-tenant', id: 'user-1', role: 'user', projects: ['*'], canApprove: true, canCreateProjects: true };
  const pm = service.pm as PlanePmAdapter;
  const vfs = new ProjectWorkspaceVfs(root);
  const worker = new PiWorker(workerClient, new FakePiEngine(vfs), 'worker-1');
  const personas = new PersonaStore(db);

  // 1. Project 1 manual intake with initial attachment
  const intake1 = await intakePlaneProject(
    service,
    actor,
    {
      plane_project_id: 'plane-proj-1',
      name: '电商日志异常检测',
      identifier: 'ECOM1',
      description: '原始需求：分析上传日志并产出排查报告。',
      auto_start_planning: false,
    },
    'intake-1',
  );
  expect(intake1.auto_created_team).toBe(true);
  expect(intake1.awaiting_context).toBe(true);

  // Team initially has 1 fixed Leader + 0 pre-seeded blank-slate workers (fresh blank-slate workers are hired purely on demand)
  const initialTeamPersonas = await personas.listTeamPersonas('lab-tenant', intake1.team_id);
  expect(initialTeamPersonas.filter(p => p.role === 'member')).toHaveLength(0);

  // Upload verified initial attachment and call context-ready
  await registerVerifiedBytesAsProjectAsset(
    db,
    service.objects,
    { tenant: 'lab-tenant', actor: 'user-1', correlation: 'upload-1' },
    {
      projectId: intake1.project_id,
      name: 'access_error.log',
      bytes: Buffer.from('2026-11-14 ERROR timeout on /checkout\n'),
      intentSeed: 'init-log-1',
    },
  );
  const ctxReady = await markProjectContextReady(service, actor, intake1.project_id, {}, 'ctx-ready-1');
  expect(ctxReady.materialized_files).toEqual(['access_error.log']);

  // 2. Leader runs planning -> syncs 2 Plane Issues + native `blocked_by` relation, and PAUSES at Plan Confirmation Gate!
  await runControlStep(worker, pm);
  expect(planeState.issues.size).toBe(2);
  const syncedIssues = [...planeState.issues.values()];
  // Verify reserved `__leader_plan__` was NOT synced to Plane Issues!
  expect(syncedIssues.some(i => String(i.name).includes('__leader'))).toBe(false);
  // Verify downstream issue has native `blocked_by` pointing to upstream issue!
  const hasBlockedBy = [...planeState.blockedBy.values()].some(set => set.size === 1);
  expect(hasBlockedBy).toBe(true);

  // Verify nothing executed yet because Plan Confirmation Gate holds business items!
  const preConfirmAttempts = (
    await db.query(
      `SELECT a.id FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       WHERE a.tenant_id='lab-tenant' AND b.project_id=$1 AND b.role='member'`,
      [intake1.project_id],
    )
  ).rows;
  expect(preConfirmAttempts).toHaveLength(0);

  // 3. User clicks "Confirm Plan & Start Execution" -> reconciles Plane Issues + relations and unlocks DAG!
  const confirmed = await confirmProjectPlan(service, actor, intake1.project_id, 'confirm-1');
  expect(confirmed.reconciled_from_plane).toBe(true);
  expect(confirmed.dispatched_count).toBe(1); // Upstream item 1 dispatched immediately; downstream item 2 waits on `blocked_by`!

  // 4. Drive control loop to completion (Workitem 1 -> Review + Asset + Reflection -> Workitem 2 -> Review + Asset + Reflection -> Leader Final Delivery!)
  for (let round = 0; round < 8; round++) {
    await runControlStep(worker, pm);
  }

  // Verify Plane Pages received《项目交付报告》with clean GFM table HTML and zero internal SHA-256 asset dump!
  expect(planeState.pages.size).toBe(1);
  const deliveryPage = [...planeState.pages.values()][0]!;
  expect(deliveryPage.name).toBe('项目交付报告');
  expect(String(deliveryPage.description_html)).toContain('<table><tbody>');
  expect(String(deliveryPage.description_html)).toContain('<th><p>');
  expect(String(deliveryPage.description_html)).not.toContain('已校验交付资产索引');
  expect(String(deliveryPage.description_html)).not.toContain('本项目团队自进化沉淀技能');

  // Verify Plane Project Description preserved original brief AND appended delivery record!
  const updatedPlaneProj = planeState.projects.get('plane-proj-1')!;
  expect(String(updatedPlaneProj.description)).toContain('原始需求：分析上传日志并产出排查报告。');
  expect(String(updatedPlaneProj.description)).toContain('--- [Agent Team 交付记录] ---');

  // Verify Project Asset Center has initial attachment + 2 workitem deliverables + DELIVERY_REPORT.md (all SHA-256 verified!)
  const assetsPage = await listProjectAssets(db, 'lab-tenant', intake1.project_id, { limit: 20 });
  expect(assetsPage.items.length).toBeGreaterThanOrEqual(3);
  expect(assetsPage.items.every(a => a.verified)).toBe(true);

  // Verify Blank-Slate Worker graduated into a Specialist Worker with distilled Hermes SKILL.md!
  const postProject1Personas = await personas.listTeamPersonas('lab-tenant', intake1.team_id);
  const graduatedWorkers = postProject1Personas.filter(p => p.role === 'member' && !p.is_blank_slate && p.skills.length > 0);
  expect(graduatedWorkers.length).toBeGreaterThanOrEqual(1);
  const specialist = graduatedWorkers[0]!;
  expect(specialist.skills[0]!.slug).toContain('skill-');

  // 5. Project 2 arrives -> binds the same team -> Leader sees graduated Specialist Worker -> Worker's Pi manifest loads the distilled Skill!
  const intake2 = await intakePlaneProject(
    service,
    actor,
    {
      plane_project_id: 'plane-proj-2',
      name: '二期日志巡检自动化',
      identifier: 'ECOM2',
      description: '复用一期沉淀经验完成二期巡检。',
      preferred_team_id: intake1.team_id,
      auto_start_planning: true,
    },
    'intake-2',
  );
  expect(intake2.team_id).toBe(intake1.team_id);

  // Leader plans Project 2
  await runControlStep(worker, pm);
  // Confirm Project 2 plan -> dispatches to the graduated Specialist Worker!
  await confirmProjectPlan(service, actor, intake2.project_id, 'confirm-2');

  const proj2ManifestRow = (
    await db.query(
      `SELECT m.data FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       JOIN context_manifests m ON m.tenant_id=a.tenant_id AND m.id=a.context_manifest_ref
       WHERE a.tenant_id='lab-tenant' AND b.project_id=$1 AND b.role='member'
       ORDER BY a.created_at ASC LIMIT 1`,
      [intake2.project_id],
    )
  ).rows[0];
  expect(proj2ManifestRow).toBeDefined();
  const proj2Manifest = proj2ManifestRow!.data as ContextManifest;
  expect(proj2Manifest.member_id).toBe(specialist.member_id);
  expect(proj2Manifest.persona_snapshot?.is_blank_slate).toBe(false);
  expect(proj2Manifest.persona_snapshot?.skills_catalog.map(s => s.slug)).toEqual(
    expect.arrayContaining(specialist.skills.map(s => s.slug)),
  );
});
