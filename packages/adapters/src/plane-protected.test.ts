import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { pmReceiptSchema } from '@harness/contracts';
import { PlaneHttpClient } from './plane-http.js';
import { PlaneNativeClient } from './plane-native.js';
import { RejectUnknownFields, detectExternalEdit, planeFieldDigests, writeWithReadBack, type PlaneProtectedWriteRequest } from './plane-protected.js';

let root: string, server: Server, native: PlaneNativeClient;
let requests: string[], patches: number, version: number;
let ignorePatch: boolean, ignoreCreate: boolean, failRead: boolean, failReadAfterPatch: boolean;
let issue: Record<string, unknown>, comments: Record<string, unknown>[];

const request = (overrides: Partial<PlaneProtectedWriteRequest>): PlaneProtectedWriteRequest => ({
 request_key: 'request-1', kind: 'issue_update', project_id: 'plane-project', issue_id: 'issue-1', source_revision: 7, expected_fields: { name: 'new name' }, expected_revision: 'v0', ...overrides,
});

beforeEach(async () => {
 root = await mkdtemp(join(tmpdir(), 'plane-protected-'));
 requests = []; patches = 0; version = 0; ignorePatch = false; ignoreCreate = false; failRead = false; failReadAfterPatch = false;
 issue = { id: 'issue-1', name: 'old name', description_html: '<p>old</p>', state: 'todo', priority: 'none', parent: null, archived_at: null, updated_at: 'v0' };
 comments = [];
 server = createServer((req, res) => {
  let raw = ''; req.on('data', chunk => { raw += chunk; });
  req.on('end', () => {
   const body = raw ? JSON.parse(raw) as Record<string, unknown> : {}, path = req.url ?? '', method = req.method ?? '';
   requests.push(`${method} ${path}`); res.setHeader('Content-Type', 'application/json');
   const send = (status: number, value: unknown) => { res.statusCode = status; res.end(JSON.stringify(value)); };
   if (path.endsWith('/projects/') && method === 'POST') { send(201, { id: 'plane-project', ...body }); return; }
   if (path.endsWith('/projects/plane-project/') && method === 'GET') { send(200, { id: 'plane-project', name: 'project name' }); return; }
   if (path.endsWith('/issues/') && method === 'POST') { const created = { ...issue, ...body, id: 'issue-1', updated_at: `v${++version}` }; if (!ignoreCreate) issue = created; send(201, created); return; }
   if (path.includes('/issues/issue-1/') && method === 'PATCH') { patches++; const merged = { ...issue, ...body, updated_at: `v${++version}` }; if (!ignorePatch) issue = merged; if (failReadAfterPatch) failRead = true; send(200, merged); return; }
   if (path.includes('/comments/') && method === 'POST') { const comment = { id: `comment-${comments.length + 1}`, ...body }; comments.push(comment); send(201, comment); return; }
   if (path.includes('/comments/') && method === 'GET') { send(200, { results: comments, next_page_results: false }); return; }
   if (path.includes('/issues/issue-1/') && method === 'GET') { if (failRead) { send(500, {}); return; } send(200, issue); return; }
   send(404, {});
  });
 });
 server.listen(0, '127.0.0.1'); await once(server, 'listening');
 native = new PlaneNativeClient(new PlaneHttpClient({ baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, workspace: 'lab', apiKey: 'secret' }), join(root, 'journal'));
});
afterEach(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); });

const baseline = async () => {
 const read = await native.getIssue('plane-project', 'issue-1');
 if (read.status !== 'confirmed') throw new Error('baseline_read_failed');
 return planeFieldDigests('issue', read.value);
};

test('a write whose fields read back identical is confirmed with a contract-valid receipt', async () => {
 const result = await writeWithReadBack(native, request({}));
 expect(result.status).toBe('confirmed');
 if (result.status !== 'confirmed') throw new Error('unreachable');
 expect(result.read_back).toMatchObject({ mode: 'read_back', matched_fields: ['name'], mismatched_fields: [], conditional_write: { mode: 'none', verified: true } });
 expect(result.receipt).toMatchObject({ receipt_id: 'issue-1', request_key: 'request-1', source_revision: 7, outcome: 'confirmed' });
 expect(pmReceiptSchema.parse(result.receipt)).toEqual(result.receipt);
 expect(requests.filter(entry => entry.startsWith('PATCH'))).toHaveLength(1);
});

test('a 200 that silently ignores the field is unconfirmed and names the differing fields', async () => {
 ignorePatch = true;
 const result = await writeWithReadBack(native, request({ mismatch_reason: 'plane_issue_changed_after_update' }));
 expect(result.status).toBe('conflict');
 if (result.status !== 'conflict') throw new Error('unreachable');
 expect(result.reason).toBe('plane_issue_changed_after_update');
 expect(result.read_back.mismatched_fields).toEqual(['name']);
 expect(result.differences.map(difference => difference.field)).toEqual(['name']);
 expect(result.differences[0]!.observed_digest).not.toBe(result.differences[0]!.expected_digest);
 expect(result.receipt).toMatchObject({ outcome: 'rejected', receipt_id: 'issue-1' });
 expect(pmReceiptSchema.parse(result.receipt)).toEqual(result.receipt);
});

test('an unknown field is rejected locally before any HTTP request', async () => {
 const result = await writeWithReadBack(native, request({ expected_fields: { name: 'new name', harness_nonexistent_field: 'x' } }));
 expect(result).toMatchObject({ status: 'rejected', reason: 'plane_unknown_field', fields: ['harness_nonexistent_field'], http_status: null });
 expect(requests).toEqual([]);
 expect(patches).toBe(0);
});

test('a field Plane accepts but never honours degrades to capability_unavailable without a request', async () => {
 expect(new RejectUnknownFields('project').inspect({ name: 'p', identifier: 'PK', archived_at: '2026-01-01' })).toMatchObject({ ok: false, status: 'capability_unavailable', reason: 'plane_field_unavailable', fields: ['archived_at'] });
 const result = await writeWithReadBack(native, request({ kind: 'project', project_id: null, issue_id: null, expected_fields: { name: 'harness project', identifier: 'HP', archived_at: '2026-01-01' } }));
 expect(result.status).toBe('capability_unavailable');
 if (result.status !== 'capability_unavailable') throw new Error('unreachable');
 expect(result.fields).toEqual(['archived_at']);
 expect(requests).toEqual([]);
});

test('an external concurrent edit is detected with the changed field names', async () => {
 const expected = await baseline();
 const unchanged = await detectExternalEdit(native, { project_id: 'plane-project', issue_id: 'issue-1' }, expected);
 expect(unchanged).toMatchObject({ status: 'observed', changed: false, fields: [] });
 issue = { ...issue, name: 'human edit', state: 'doing', updated_at: 'external-v99' };
 const changed = await detectExternalEdit(native, { project_id: 'plane-project', issue_id: 'issue-1' }, expected);
 expect(changed).toMatchObject({ status: 'observed', changed: true });
 if (changed.status !== 'observed') throw new Error('unreachable');
 expect(changed.fields).toEqual(['name', 'state']);
 expect(changed.fields).not.toContain('updated_at');
 expect(changed.observed_fields.fields.name).not.toBe(expected.fields.name);
 expect(changed.snapshot.updated_at).toBe('external-v99');
});

test('a comment is confirmed by prefix read-back even though Plane echoes the request marker suffix', async () => {
 const result = await writeWithReadBack(native, request({ kind: 'comment', expected_fields: { comment_html: '<p>harness result</p>' } }));
 expect(result.status).toBe('confirmed');
 if (result.status !== 'confirmed') throw new Error('unreachable');
 expect(result.read_back.matched_fields).toEqual(['comment_html']);
 expect(String(comments[0]!.comment_html)).toContain('harness-request-');
});

test('an unreadable write cannot be claimed as confirmed', async () => {
 failReadAfterPatch = true;
 const result = await writeWithReadBack(native, request({}));
 expect(result).toMatchObject({ status: 'outcome_unknown', reason: 'plane_read_back_unavailable', http_status: 500 });
});

test('Plane lxml + nh3 lossless HTML canonicalization (div wrapper, void tags, text entities) is confirmed on read-back while escaped tags still stay distinct', async () => {
 // Simulate Plane IssueSerializer (`lxml.html.fromstring` + `nh3.clean`): wraps multi-root HTML in `<div>...</div>`, converts `<hr/>`/`<br/>` to `<hr>`/`<br>`, and decodes `&quot;`/`&#39;` in text nodes.
 const originalHtml = '<p>Line 1<br/>&quot;quoted&quot; &#39;single&#39; -&gt; ok</p><ul><li>item 1</li></ul><hr/><p><em>Harness WorkItem: w1</em></p>';
 const planeNormalized = '<div><p>Line 1<br>"quoted" \'single\' -> ok</p><ul><li>item 1</li></ul><hr><p><em>Harness WorkItem: w1</em></p></div>';
 server.removeAllListeners('request');
 server.on('request', (req, res) => {
  let raw = '';
  req.on('data', chunk => { raw += chunk; });
  req.on('end', () => {
   const body = raw ? JSON.parse(raw) as Record<string, unknown> : {}, path = req.url ?? '', method = req.method ?? '';
   res.setHeader('Content-Type', 'application/json');
   if (path.endsWith('/issues/') && method === 'POST') {
    issue = { id: 'issue-html-1', name: body.name, description_html: planeNormalized, state: 'todo', updated_at: 'v1' };
    res.statusCode = 201;
    res.end(JSON.stringify(issue));
    return;
   }
   if (path.includes('/comments/') && method === 'POST') {
    const rawComment = String(body.comment_html ?? '');
    const cleanedComment = `<div>${rawComment.replaceAll('&quot;', '"').replaceAll('&#39;', "'")}</div>`;
    const c = { id: 'comment-html-1', comment_html: cleanedComment };
    comments = [c];
    res.statusCode = 201;
    res.end(JSON.stringify(c));
    return;
   }
   if (path.includes('/comments/') && method === 'GET') {
    res.statusCode = 200;
    res.end(JSON.stringify({ results: comments, next_page_results: false }));
    return;
   }
   if (path.includes('/issues/issue-html-1/') && method === 'GET') {
    res.statusCode = 200;
    res.end(JSON.stringify(issue));
    return;
   }
   res.statusCode = 404;
   res.end('{}');
  });
 });

 const createRes = await writeWithReadBack(native, {
  request_key: 'create-html-1',
  kind: 'issue',
  project_id: 'plane-project',
  source_revision: 1,
  expected_fields: { name: 'W1 事实基线', description_html: originalHtml },
  mismatch_reason: 'plane_issue_changed_after_create',
 });
 expect(createRes.status).toBe('confirmed');

 const commentRes = await writeWithReadBack(native, {
  request_key: 'comment-html-1',
  kind: 'comment',
  project_id: 'plane-project',
  issue_id: 'issue-html-1',
  source_revision: 2,
  expected_fields: { comment_html: '<p>Evidence: [&quot;deliverable:01.md&quot;]</p>' },
 });
 expect(commentRes.status).toBe('confirmed');
});