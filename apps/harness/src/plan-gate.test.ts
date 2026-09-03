import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { LocalObjectStore, PlaneHttpClient, PlaneNativeClient, PlanePmAdapter } from '@harness/adapters';
import { ToolFixture } from '../../../packages/adapters/src/fixtures.js';
import type { ProjectProjection, WorkItemProjection } from '@harness/contracts';
import { destroyTestDatabase, testDatabase } from '../../../packages/db/src/testing.js';
import { HarnessService } from './gateway.js';
import { awaitCommandSettled } from './leader/command.js';
import { FixtureLeaderPlanner } from './leader/fixture-planner.js';
import { businessPlanDigest, planAwaitsConfirmation } from './plan-gate.js';
import { confirmProjectPlan, intakePlaneProject } from './plane-intake.js';

const item = (over: Partial<WorkItemProjection> & { id: string }): WorkItemProjection => ({
  title: over.id, revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false, ...over,
});
const project = (over: Partial<ProjectProjection> = {}): ProjectProjection => ({
  name: 'p', lifecycle: 'active', workspace_mode: 'sandbox_v1', plan_digest: 'd', plan_revision: 1,
  workitems: [item({ id: 'w1' }), item({ id: 'w2', dependencies: ['w1'] })], assets: [], risks: [], messages: [], acceptance: [], ...over,
});

test('the confirmed digest ignores state and revision churn, so internal plan revisions stay ungated', () => {
  const data = project({ plan_revision: 4, plan_confirmed_digest: businessPlanDigest(project().workitems), plan_confirmed_revision: 4 });
  expect(planAwaitsConfirmation(data)).toBe(false);
  const afterDispatch = project({
    plan_revision: 7, plan_confirmed_revision: 4, plan_confirmed_digest: businessPlanDigest(project().workitems),
    workitems: [item({ id: 'w1', state: 'in_progress', revision: 3, evidence: ['snapshot:1'] }), item({ id: 'w2', state: 'blocked', dependencies: ['w1'] })],
  });
  expect(planAwaitsConfirmation(afterDispatch)).toBe(false);
});

test('a re-plan that adds or re-wires business work re-opens the gate', () => {
  const confirmed = businessPlanDigest(project().workitems);
  const added = project({ plan_revision: 5, plan_confirmed_revision: 4, plan_confirmed_digest: confirmed, workitems: [...project().workitems, item({ id: 'w3' })] });
  expect(planAwaitsConfirmation(added)).toBe(true);
  const rewired = project({ plan_revision: 5, plan_confirmed_revision: 4, plan_confirmed_digest: confirmed, workitems: [item({ id: 'w1' }), item({ id: 'w2', dependencies: [] })] });
  expect(planAwaitsConfirmation(rewired)).toBe(true);
});

test('reserved system turns never count as plan changes and never open the gate on their own', () => {
  const confirmed = businessPlanDigest(project().workitems);
  const withReflect = project({
    plan_revision: 9, plan_confirmed_revision: 4, plan_confirmed_digest: confirmed,
    workitems: [...project().workitems, item({ id: '__reflect__:w1:attempt-1', state: 'ready' }), item({ id: '__leader_deliver__', state: 'ready' })],
  });
  expect(planAwaitsConfirmation(withReflect)).toBe(false);
  const nonSandbox: ProjectProjection = { ...project(), workspace_mode: undefined as never };
  delete (nonSandbox as { workspace_mode?: unknown }).workspace_mode;
  expect(planAwaitsConfirmation({ ...nonSandbox, workitems: [item({ id: 'w1' })] })).toBe(false);
});

test('projects confirmed before digests existed gate once, on the first plan revision after approval', () => {
  expect(planAwaitsConfirmation(project({ plan_revision: 6, plan_confirmed_revision: 5 }))).toBe(true);
  expect(planAwaitsConfirmation(project({ plan_revision: 5, plan_confirmed_revision: 5 }))).toBe(false);
});

test('confirmProjectPlan preserves unsynced relations under PROJECT_CAP flush limits and never resurrects superseded or paused workitems', async () => {
  const root = await mkdtemp(join(tmpdir(), 'plan-gate-plane-'));
  const db = testDatabase();
  await db.migrate();
  let seq = 1;
  const issues = new Map<string, Record<string, unknown>>();
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const method = req.method ?? 'GET';
      res.setHeader('Content-Type', 'application/json');
      const send = (code: number, data: unknown) => { res.statusCode = code; res.end(JSON.stringify(data)); };
      if (path.endsWith('/states/') && method === 'GET') {
        return send(200, { results: [{ id: 'st-todo', group: 'unstarted' }, { id: 'st-doing', group: 'started' }, { id: 'st-done', group: 'completed' }, { id: 'st-cancel', group: 'cancelled' }], next_page_results: false });
      }
      if (/\/projects\/p-cap\/issues\/$/.test(path)) {
        if (method === 'GET') return send(200, { results: [...issues.values()], next_page_results: false });
        if (method === 'POST') {
          const id = `iss-${++seq}`;
          const created = { id, project_id: 'p-cap', sequence_id: seq, state: 'st-todo', updated_at: `v${seq}`, ...body };
          issues.set(id, created);
          return send(201, created);
        }
      }
      const issDetail = /\/projects\/p-cap\/issues\/([^/]+)\/$/.exec(path);
      if (issDetail) {
        const cur = issues.get(issDetail[1]!);
        if (!cur) return send(404, {});
        if (method === 'GET') return send(200, cur);
        if (method === 'PATCH') {
          const next = { ...cur, ...body, ...(typeof body.description_html === 'string' ? { description_html: body.description_html } : {}), updated_at: `v${++seq}` };
          issues.set(issDetail[1]!, next);
          return send(200, next);
        }
      }
      // Simulate Plane returning empty relations before Harness relation tasks have flushed (due to PROJECT_CAP = 8)!
      if (/\/work-items\/[^/]+\/relations\/$/.test(path)) {
        if (method === 'GET') return send(200, { blocked_by: [], blocking: [] });
        if (method === 'POST') return send(201, { id: `rel-${++seq}` });
      }
      return send(200, { id: 'p-cap', name: 'Cap Test', identifier: 'CAP' });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;

  try {
    const client = new PlaneHttpClient({ baseUrl: `http://127.0.0.1:${port}`, workspace: 'lab', apiKey: 'k', timeoutMs: 5000 });
    const native = new PlaneNativeClient(client, join(root, 'requests.json'));
    const pm = new PlanePmAdapter(native, join(root, 'authority.json'), join(root, 'mirror.json'));
    const service = new HarnessService({ db, pm, tools: new ToolFixture(), objects: new LocalObjectStore(join(root, 'obj')), leaderPlanner: new FixtureLeaderPlanner() });
    const actor = { tenant: 'lab', id: 'u1', role: 'user' as const, projects: ['*'], canApprove: true, canCreateProjects: true };

    const intake = await intakePlaneProject(service, actor, { plane_project_id: 'p-cap', name: 'Cap Test', auto_start_planning: false }, 'ik-1');
    // Plan 9 items (> PROJECT_CAP=8 so flush(200) inside confirmProjectPlan leaves `relations` tasks pending!)
    // including 1 `superseded` zombie item and 1 `paused` item!
    const plannedItems: WorkItemProjection[] = [
      item({ id: 't1', title: 'T1 基线', state: 'ready', dependencies: [] }),
      ...Array.from({ length: 6 }, (_, idx) => item({ id: `t${idx + 2}`, title: `T${idx + 2} 支线`, state: 'proposed', dependencies: ['t1'] })),
      item({ id: 't-paused', title: 'T-Paused 故障待审', state: 'paused', dependencies: [] }),
      item({ id: 't11-zombie', title: 'T11 旧版已废弃', state: 'superseded', revision: 2, dependencies: [] }),
    ];
    const rev = await service.submit(actor, intake.project_id, { kind: 'RevisePlan', payload: { workitems: plannedItems } }, 'seed-plan');
    await awaitCommandSettled(service, 'lab', String(rev.id), 'test');

    const confirmed = await confirmProjectPlan(service, actor, intake.project_id, 'confirm-1');
    // Only 8 active business items (t1 + t2..t7 + t-paused), excluding superseded zombie!
    expect(confirmed.workitem_count).toBe(8);

    const proj = (await db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', ['lab', intake.project_id])).rows[0]!.data as ProjectProjection;
    const byId = new Map(proj.workitems.map(w => [w.id, w]));
    // Unsynced `t2 -> t1` dependency survived even though Plane had 0 relations flushed yet!
    expect(byId.get('t2')?.dependencies).toEqual(['t1']);
    expect(byId.get('t2')?.state).not.toBe('ready');
    // Superseded & paused items were NOT resurrected into `ready`!
    expect(byId.get('t11-zombie')?.state).toBe('superseded');
    expect(byId.get('t-paused')?.state).toBe('paused');
  } finally {
    server.close();
    await destroyTestDatabase(db).catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});