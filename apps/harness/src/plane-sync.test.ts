import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { PlaneHttpClient } from '@harness/adapters';
import { PlaneNativeClient } from '@harness/adapters';
import { testDatabase, destroyTestDatabase } from '../../../packages/db/src/testing.js';
import type { Database } from '@harness/db';
import { classifyMailbox } from './leader/activation.js';
import { PlaneSyncStore } from './pm-sync/store.js';
import { PlaneSyncEngine } from './pm-sync/engine.js';
import { PlaneSyncTriggers } from './pm-sync/triggers.js';
import { mirrorBaseline } from './pm-sync/reconcile.js';
import { planeTarget, type PlaneSyncTarget } from './pm-sync/types.js';

let db: Database, server: Server, root: string, store: PlaneSyncStore, triggers: PlaneSyncTriggers, requests: string[];
let issue: Record<string, unknown>, project: Record<string, unknown>, comments: Record<string, unknown>[];
let issueStatus: number, projectStatus: number;

const TEN = '2026-11-07T10:00:00.000Z', ELEVEN = '2026-11-07T11:00:00.000Z', NINE = '2026-11-07T09:00:00.000Z';
const issueTarget = (): PlaneSyncTarget => planeTarget({ tenant: 'tenant', projectId: 'project', planeProjectId: 'plane-project', workitemId: 'w1', planeIssueId: 'plane-issue' });
const projectTarget = (): PlaneSyncTarget => planeTarget({ tenant: 'tenant', projectId: 'project', planeProjectId: 'plane-project' });
const baseIssue = (): Record<string, unknown> => ({ id: 'plane-issue', name: 'harness-Example', description_html: '<p>plan</p>', state: 'todo', priority: 'none', parent: null, archived_at: null, start_date: null, target_date: null, assignees: [], labels: [], updated_at: TEN });
const count = async (sql: string, values: unknown[] = []): Promise<number> => Number((await db.query(sql, values)).rows[0]?.count ?? 0);

beforeEach(async () => {
 root = await mkdtemp(join(tmpdir(), 'plane-sync-'));
 db = testDatabase(); await db.migrate();
 requests = []; issueStatus = 200; projectStatus = 200;
 issue = baseIssue(); project = { id: 'plane-project', name: 'harness project', identifier: 'HP', updated_at: TEN }; comments = [];
 server = createServer((req, res) => {
  let raw = ''; req.on('data', chunk => { raw += chunk; });
  req.on('end', () => {
   const path = req.url ?? '', method = req.method ?? '';
   requests.push(`${method} ${path}`); res.setHeader('Content-Type', 'application/json');
   const send = (status: number, value: unknown) => { res.statusCode = status; res.end(JSON.stringify(value)); };
   if (path.endsWith('/comments/') && method === 'GET') { send(200, { results: comments, next_page_results: false }); return; }
   if (path.endsWith('/issues/plane-issue/') && method === 'GET') { if (issueStatus !== 200) { send(issueStatus, {}); return; } send(200, issue); return; }
   if (path.endsWith('/projects/plane-project/') && method === 'GET') { if (projectStatus !== 200) { send(projectStatus, {}); return; } send(200, project); return; }
   send(404, {});
  });
 });
 server.listen(0, '127.0.0.1'); await once(server, 'listening');
 const native = new PlaneNativeClient(new PlaneHttpClient({ baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, workspace: 'lab', apiKey: 'secret' }), join(root, 'requests'));
 store = new PlaneSyncStore(db, join(root, 'mirror.json'));
 const engine = new PlaneSyncEngine(native, store, () => ELEVEN);
 triggers = new PlaneSyncTriggers(engine, store);
});
afterEach(async () => {
 await new Promise<void>(resolve => server.close(() => resolve()));
 await destroyTestDatabase(db);
 await rm(root, { recursive: true, force: true });
});

test('a hand edit is recorded once in the inbox, delivered once to the Leader mailbox and never adopted as the write baseline', async () => {
 const target = issueTarget();
 await store.registerTarget(target, mirrorBaseline(target, issue, TEN));
 issue = { ...issue, state: 'done', updated_at: ELEVEN };

 const startup = await triggers.startupReconcile();
 expect(startup).toMatchObject({ targets: 1, observations: 1, recorded: 1, delivered: 1, dispositions: { escalate_to_leader: 1 } });
 // Same fact over periodic polling and a webhook: the inbox collapses it onto one row.
 await triggers.periodicPoll();
 await triggers.webhook({ event: 'issue', action: 'update', data: { id: 'plane-issue', project: 'plane-project' } });

 expect(await count("SELECT count(*)::int AS count FROM inbox WHERE source='plane'")).toBe(1);
 expect(await count("SELECT count(*)::int AS count FROM mailbox WHERE source='plane'")).toBe(1);
 expect(await count("SELECT count(*)::int AS count FROM project_events WHERE kind='external_change_detected'")).toBe(1);

 const mailbox = (await db.query("SELECT kind,payload FROM mailbox WHERE source='plane'")).rows[0]!;
 expect(mailbox.kind).toBe('PmWebhookObserved');
 expect(mailbox.payload).toMatchObject({ source: 'plane', kind: 'external_edit', disposition: 'escalate_to_leader', fields: ['state'] });
 expect(String((mailbox.payload as Record<string, unknown>).observed_at)).toBe(ELEVEN);
 expect(classifyMailbox({ kind: String(mailbox.kind), payload: mailbox.payload as Record<string, unknown> })).toBe('external_pm_change');

 const mirror = (await store.snapshot(target))!;
 expect(mirror.fields.state).toBe(mirrorBaseline(target, baseIssue(), TEN).fields.state);
 expect(mirror.values.state).toBe('todo');
});

test('a deleted project marks the mirror unavailable and escalates without throwing', async () => {
 const target = projectTarget();
 await store.registerTarget(target, mirrorBaseline(target, project, TEN));
 projectStatus = 404;

 const summary = await triggers.startupReconcile();
 expect(summary).toMatchObject({ targets: 1, observations: 1, recorded: 1, delivered: 1, dispositions: { mark_unavailable: 1 } });
 expect((await store.snapshot(target))?.available).toBe(false);
 expect(await count("SELECT count(*)::int AS count FROM project_events WHERE kind='plane_source_unavailable'")).toBe(1);
 expect(await count("SELECT count(*)::int AS count FROM inbox WHERE payload->>'kind'='deleted'")).toBe(1);
 expect(await count("SELECT count(*)::int AS count FROM mailbox WHERE source='plane'")).toBe(1);

 const blocked = await triggers.preWrite({ target, fields: { name: 'new name' }, request_key: 'write-after-delete' });
 expect(blocked).toMatchObject({ allowed: false, disposition: 'mark_unavailable', reason: 'plane_object_deleted' });
});

test('a revoked permission marks the mirror unavailable and wakes the Leader', async () => {
 const target = issueTarget();
 await store.registerTarget(target, mirrorBaseline(target, issue, TEN));
 issueStatus = 403;

 const summary = await triggers.startupReconcile();
 expect(summary).toMatchObject({ observations: 1, recorded: 1, delivered: 1, dispositions: { mark_unavailable: 1 } });
 expect((await store.snapshot(target))?.available).toBe(false);
 const fact = (await db.query("SELECT payload FROM inbox WHERE source='plane'")).rows[0]!;
 expect(fact.payload).toMatchObject({ kind: 'permission_revoked', reason: 'plane_permission_revoked', http_status: 403 });
});

test('an out-of-order older revision is rejected without rolling the mirror back', async () => {
 const target = issueTarget();
 await store.registerTarget(target, mirrorBaseline(target, issue, TEN));
 issue = { ...issue, state: 'done', updated_at: NINE };

 const summary = await triggers.periodicPoll();
 expect(summary).toMatchObject({ observations: 1, recorded: 1, delivered: 0, dispositions: { repair_mirror: 1 } });
 expect(await count("SELECT count(*)::int AS count FROM mailbox WHERE source='plane'")).toBe(0);

 const mirror = (await store.snapshot(target))!;
 expect(mirror.remote_revision).toBe(TEN);
 expect(mirror.fields.state).toBe(mirrorBaseline(target, baseIssue(), TEN).fields.state);
 expect(mirror.values.state).toBe('todo');
 const fact = (await db.query("SELECT payload FROM inbox WHERE source='plane'")).rows[0]!;
 expect(fact.payload).toMatchObject({ reason: 'plane_stale_observation_rejected', remote_revision: NINE });
});

test('pre-write reconciliation refuses a write after an external edit and records the conflict', async () => {
 const target = issueTarget();
 await store.registerTarget(target, mirrorBaseline(target, issue, TEN));
 issue = { ...issue, state: 'done', updated_at: ELEVEN };
 await triggers.periodicPoll();
 expect(await count("SELECT count(*)::int AS count FROM inbox WHERE source='plane'")).toBe(1);
 expect(await count("SELECT count(*)::int AS count FROM mailbox WHERE source='plane'")).toBe(1);
 const patchCount = requests.filter(entry => entry.startsWith('PATCH') || entry.startsWith('POST')).length;

 const result = await triggers.preWrite({ target, fields: { state: 'todo' }, request_key: 'write-1' });
 expect(result).toMatchObject({ allowed: false, disposition: 'escalate_to_leader', reason: 'plane_external_edit_conflicts_with_pre_write', fields: ['state'] });
 expect(requests.filter(entry => entry.startsWith('PATCH') || entry.startsWith('POST')).length).toBe(patchCount);
 expect(await count("SELECT count(*)::int AS count FROM inbox WHERE source='plane'")).toBe(1);
 expect(await count("SELECT count(*)::int AS count FROM mailbox WHERE source='plane'")).toBe(1);
 expect(await count("SELECT count(*)::int AS count FROM project_events WHERE kind='plane_write_blocked'")).toBe(1);
 expect((await store.snapshot(target))?.values.state).toBe('todo');
});

test('comments and irrelevant fields never wake the Leader', async () => {
 const target = issueTarget();
 await store.registerTarget(target, mirrorBaseline(target, issue, TEN));
 issue = { ...issue, updated_at: ELEVEN };
 comments.push({ id: 'comment-1', comment_html: '<p>ordinary remark</p>' });

 const summary = await triggers.periodicPoll();
 // One comment fact is recorded, but no plan-affecting field changed and no mailbox wake occurs.
 expect(summary).toMatchObject({ observations: 2, recorded: 1, delivered: 0, dispositions: { accept_external: 2 } });
 expect(await count("SELECT count(*)::int AS count FROM mailbox WHERE source='plane'")).toBe(0);
 expect(await triggers.periodicPoll()).toMatchObject({ observations: 1, recorded: 0, delivered: 0 });
 expect(await count("SELECT count(*)::int AS count FROM inbox WHERE source='plane'")).toBe(1);
});