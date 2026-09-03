import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { PlaneHttpClient } from './plane-http.js';
import { PlaneNativeClient } from './plane-native.js';
import type { PlaneProtectedWriteRequest } from './plane-protected.js';
import { PlaneWriteVerifier, type PlaneMirrorRecord } from './plane-write-verify.js';

let root: string, server: Server, native: PlaneNativeClient, mirror: MemoryMirror, verifier: PlaneWriteVerifier;
let requests: string[], patches: number, version: number;
let ignorePatch: boolean, externalOnPatch: boolean, failReadAfterPatch: boolean, failRead: boolean;
let issue: Record<string, unknown>, comments: Record<string, unknown>[];

class MemoryMirror {
 records: PlaneMirrorRecord[] = [];
 fail = false;
 async save(record: PlaneMirrorRecord): Promise<void> {
  if (this.fail) throw new Error('mirror_write_failed');
  this.records.push(structuredClone(record));
 }
 get last(): PlaneMirrorRecord | null { return this.records.at(-1) ?? null; }
}

const request = (overrides: Partial<PlaneProtectedWriteRequest> = {}): PlaneProtectedWriteRequest => ({
 request_key: 'request-1', kind: 'issue_update', project_id: 'plane-project', issue_id: 'issue-1', source_revision: 7, expected_fields: { name: 'new name' }, expected_revision: 'v0', ...overrides,
});

beforeEach(async () => {
 root = await mkdtemp(join(tmpdir(), 'plane-write-verify-'));
 requests = []; patches = 0; version = 0; ignorePatch = false; externalOnPatch = false; failReadAfterPatch = false; failRead = false;
 issue = { id: 'issue-1', name: 'old name', description_html: '<p>old</p>', state: 'todo', priority: 'none', parent: null, archived_at: null, updated_at: 'v0' };
 comments = [];
 server = createServer((req, res) => {
  let raw = ''; req.on('data', chunk => { raw += chunk; });
  req.on('end', () => {
   const body = raw ? JSON.parse(raw) as Record<string, unknown> : {}, path = req.url ?? '', method = req.method ?? '';
   requests.push(`${method} ${path}`); res.setHeader('Content-Type', 'application/json');
   const send = (status: number, value: unknown) => { res.statusCode = status; res.end(JSON.stringify(value)); };
   if (path.endsWith('/issues/') && method === 'POST') { const created = { ...issue, ...body, id: 'issue-1', updated_at: `v${++version}` }; issue = created; send(201, created); return; }
   if (path.includes('/issues/issue-1/') && method === 'PATCH') {
    patches++;
    // 外部并发修改：在本次写入落地前，另有写者改了 state。
    if (externalOnPatch) issue = { ...issue, state: 'doing', updated_at: `v${++version}` };
    const merged = { ...issue, ...body, updated_at: `v${++version}` };
    if (!ignorePatch) issue = merged;
    if (failReadAfterPatch) failRead = true;
    send(200, merged); return;
   }
   if (path.includes('/issues/issue-1/') && method === 'GET') { if (failRead) { send(500, {}); return; } send(200, issue); return; }
   send(404, {});
  });
 });
 server.listen(0, '127.0.0.1'); await once(server, 'listening');
 native = new PlaneNativeClient(new PlaneHttpClient({ baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, workspace: 'lab', apiKey: 'secret' }), join(root, 'journal'));
 mirror = new MemoryMirror();
 verifier = new PlaneWriteVerifier(native, mirror);
});
afterEach(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); });

test('a write that reads back identical is confirmed and is the only path that updates the mirror', async () => {
 const result = await verifier.applyProtectedWrite(request());
 expect(result.outcome).toBe('confirmed');
 expect(result).toMatchObject({ reason: null, dispatched: true, replay: false, mirror_updated: true, fields: ['name'], object_id: 'issue-1' });
 expect(result.diff).toEqual([]);
 expect(result.baseline).toMatchObject({ object_id: 'issue-1', revision: 'v0' });
 expect(Date.parse(result.observed_at)).not.toBeNaN();
 expect(patches).toBe(1);
 expect(mirror.records).toHaveLength(1);
 expect(mirror.last).toMatchObject({ request_key: 'request-1', kind: 'issue_update', object_id: 'issue-1' });
 expect(mirror.last?.values.name).toBe('new name');
 expect(mirror.last?.remote_revision).toBe(`v${version}`);
});

test('a 200 that keeps the old value is unconfirmed, lists the field and leaves the mirror untouched', async () => {
 ignorePatch = true;
 const result = await verifier.applyProtectedWrite(request());
 expect(result.outcome).toBe('unconfirmed');
 expect(result.reason).toBe('plane_read_back_mismatch');
 expect(result.dispatched).toBe(true);
 expect(result.mirror_updated).toBe(false);
 expect(result.diff.map(entry => [entry.field, entry.source])).toEqual([['name', 'write']]);
 expect(result.diff[0]!.observed_digest).not.toBe(result.diff[0]!.expected_digest);
 expect(mirror.records).toEqual([]);
 expect((await native.getIssue('plane-project', 'issue-1')).status).toBe('confirmed');
});

test('an unknown field is rejected locally with zero requests sent', async () => {
 const result = await verifier.applyProtectedWrite(request({ expected_fields: { name: 'new name', harness_nonexistent_field: 'x' } }));
 expect(result).toMatchObject({ outcome: 'rejected', reason: 'plane_unknown_field', fields: ['harness_nonexistent_field'], dispatched: false, http_status: null, diff: [], mirror_updated: false });
 expect(requests).toEqual([]);
 expect(mirror.records).toEqual([]);
});

test('a field Plane accepts but never honours is rejected before dispatch', async () => {
 const result = await verifier.applyProtectedWrite(request({ kind: 'issue_update', expected_fields: { name: 'new name', cycle_id: 'cycle-1' } }));
 expect(result).toMatchObject({ outcome: 'rejected', reason: 'plane_field_unavailable', fields: ['cycle_id'], dispatched: false });
 expect(requests).toEqual([]);
});

test('replaying the same request_key returns the first result without a second request', async () => {
 const first = await verifier.applyProtectedWrite(request());
 const before = requests.length;
 const replay = await verifier.applyProtectedWrite(request());
 expect(replay.replay).toBe(true);
 expect(replay.outcome).toBe(first.outcome);
 expect(replay.observed_at).toBe(first.observed_at);
 expect(replay.mirror_updated).toBe(true);
 expect(requests.length).toBe(before);
 expect(patches).toBe(1);
 expect(mirror.records).toHaveLength(1);
});

test('concurrent calls with the same request_key still dispatch exactly once', async () => {
 const [left, right] = await Promise.all([verifier.applyProtectedWrite(request()), verifier.applyProtectedWrite(request())]);
 expect(patches).toBe(1);
 expect([left.outcome, right.outcome]).toEqual(['confirmed', 'confirmed']);
 expect([left.replay, right.replay].filter(Boolean)).toHaveLength(1);
 expect(mirror.records).toHaveLength(1);
});

test('reusing a request_key with a different payload is rejected instead of overwriting the first result', async () => {
 const first = await verifier.applyProtectedWrite(request());
 const conflict = await verifier.applyProtectedWrite(request({ expected_fields: { name: 'other name' } }));
 expect(conflict).toMatchObject({ outcome: 'rejected', reason: 'plane_request_key_payload_conflict', dispatched: false });
 expect(patches).toBe(1);
 expect((await verifier.applyProtectedWrite(request())).observed_at).toBe(first.observed_at);
});

test('an external edit landing between the baseline read and the write is unconfirmed and marked external_edit', async () => {
 externalOnPatch = true;
 const result = await verifier.applyProtectedWrite(request());
 expect(result.outcome).toBe('unconfirmed');
 if (result.outcome !== 'unconfirmed') throw new Error('unreachable');
 expect(result.reason).toBe('plane_external_edit_during_write');
 expect(result.external_edit).toBe(true);
 expect(result.external_fields).toEqual(['state']);
 expect(result.diff.map(entry => [entry.field, entry.source])).toEqual([['state', 'external']]);
 expect(result.baseline?.fields.state).toBeDefined();
 expect(mirror.records).toEqual([]);
});

test('an unreadable read-back cannot be claimed as confirmed and does not touch the mirror', async () => {
 failReadAfterPatch = true;
 const result = await verifier.applyProtectedWrite(request());
 expect(result).toMatchObject({ outcome: 'unconfirmed', reason: 'plane_read_back_unavailable', dispatched: true, mirror_updated: false, diff: [] });
 expect(mirror.records).toEqual([]);
});

test('a create has no baseline and is confirmed by read-back alone', async () => {
 const result = await verifier.applyProtectedWrite({ request_key: 'create-1', kind: 'issue', project_id: 'plane-project', issue_id: null, source_revision: 1, expected_fields: { name: 'harness issue', description_html: '<p>new</p>' } });
 expect(result).toMatchObject({ outcome: 'confirmed', baseline: null, dispatched: true, mirror_updated: true, object_id: 'issue-1' });
 expect(mirror.last?.values.name).toBe('harness issue');
});

test('a confirmed remote write with a failing mirror is reported as confirmed but mirror_updated=false', async () => {
 mirror.fail = true;
 const result = await verifier.applyProtectedWrite(request());
 expect(result).toMatchObject({ outcome: 'confirmed', mirror_updated: false, reason: 'plane_mirror_write_failed' });
 expect(mirror.records).toEqual([]);
});