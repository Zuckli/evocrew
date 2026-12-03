import { afterEach, beforeEach, expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import { beginTransfer, completeTransfer, createAssetIntent, verifyTransfer } from '../../../packages/db/src/assets.js';
import { buildHarnessApp } from '../../harness/src/app.js';
import { createHarnessFixture } from '../../harness/src/testing.js';
import { recordAttemptExperience } from '../../harness/src/memory/observed.js';
import { buildApiApp } from './app.js';
import { StaticTokenAuthenticator } from './auth.js';
import { HarnessHttpError, type HarnessClient } from './client.js';

/**
 * WBS-6.4 public surfaces (`/v1`) against the real harness and schema: the proxy must forward scope,
 * keep the harness's 404-only ACL and expose the one-time download ticket as `/v1/downloads/<token>`.
 */
let f: Awaited<ReturnType<typeof createHarnessFixture>>, internal: ReturnType<typeof buildHarnessApp>, api: ReturnType<typeof buildApiApp>;
const authHeaders = { authorization: 'Bearer user', 'idempotency-key': 'op-1' };
const sha = (bytes: Uint8Array | string): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const harnessClient = (): HarnessClient => ({
  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown) {
    const response = await internal.inject({ method, url: path, headers: { authorization: 'Bearer internal', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
    const data = response.json() as Record<string, unknown>;
    if (response.statusCode >= 400) throw new HarnessHttpError(response.statusCode, data);
    return data as T;
  },
  async raw(method: 'GET' | 'POST', path: string) {
    const response = await internal.inject({ method, url: path, headers: { authorization: 'Bearer internal' } });
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(response.headers)) if (typeof value === 'string') headers[key] = value;
    return { status: response.statusCode, headers, body: Buffer.from(response.rawPayload) };
  },
});
let bytesV1 = Buffer.alloc(0), pendingBytes = Buffer.alloc(0), memoryId = '';

beforeEach(async () => {
  f = await createHarnessFixture();
  internal = buildHarnessApp(f.service, { internal: { kind: 'api', tenant: f.actor.tenant, id: 'api' } });
  api = buildApiApp({
    harness: { tenant: harnessClient() },
    auth: new StaticTokenAuthenticator({ user: f.actor, other: { ...f.actor, id: 'other', projects: [], canApprove: false } }),
    webhooks: {},
  });
  // One verified asset version, one unverified version, and one experience version for the tenant.
  bytesV1 = Buffer.from('public surface artifact');
  pendingBytes = Buffer.from('pending bytes');
  for (const [intentId, bytes, verified] of [['asset-a', bytesV1, true], ['asset-b', pendingBytes, false]] as const) {
    const audit = { tenant: f.actor.tenant, actor: f.actor.id, correlation: 'api-surface' };
    await createAssetIntent(f.db, audit, { id: intentId, projectId: f.projectId, workitemId: 'work', name: `${intentId}.bin`, declaredBytes: bytes.byteLength, declaredSha256: sha(bytes) });
    const transfer = await beginTransfer(f.db, audit, { intentId });
    await f.service.objects.put(String((transfer.object_ref as { key: string }).key), bytes);
    await completeTransfer(f.db, audit, { transferId: String(transfer.id), byteLength: bytes.byteLength, sha256: sha(bytes), objectVersion: sha(bytes) });
    if (verified) await verifyTransfer(f.db, { measure: async () => ({ digest: sha(bytes), byte_length: bytes.byteLength }) }, audit, String(transfer.id));
  }
  const audit = { tenant: f.actor.tenant, actor: f.actor.id, correlation: 'api-surface' };
  const bindingId = 'binding-api';
  await f.db.query("INSERT INTO bindings(tenant_id,id,generation,member_id,project_id,workitem_id,work_revision,role,state,actor_id,correlation_id) VALUES($1,$2,1,$3,$4,'work',1,'member','active','u','r')",
    [audit.tenant, bindingId, f.team.memberId, f.projectId]);
  await f.db.query("INSERT INTO attempts(tenant_id,id,binding_id,binding_generation,epoch,authority_epoch,assigned_by_leader_epoch,phase,writable,actor_id,correlation_id) VALUES($1,'attempt-api',$2,1,1,'1',0,'succeeded',false,'u','r')",
    [audit.tenant, bindingId]);
  memoryId = (await recordAttemptExperience(f.db, audit, {
    memberId: f.team.memberId, attemptId: 'attempt-api', scope: 'team',
    content: { task: 'deploy', conclusion: 'restart fixes delivery', confidence: 0.8, entries: [{ source: 'runbook', text: 'restart the worker' }, { source: 'secret', text: 'token hint' }] },
  })).memory.id;
});
afterEach(async () => { await api.close(); await internal.close(); await f.close(); });

test('TA-20 public member list and idempotent hire keep the harness refusal codes', async () => {
  const listed = await api.inject({ url: `/v1/teams/${f.team.teamId}/members`, headers: { authorization: 'Bearer user' } });
  expect(listed.statusCode, listed.body).toBe(200);
  const page = listed.json() as { team_id: string; items: Record<string, unknown>[]; next_cursor: string | null };
  expect(page.team_id).toBe(f.team.teamId);
  expect(page.items.map(item => item.id)).toContain(f.team.leaderId);
  expect(page.items.find(item => item.id === f.team.memberId)).toMatchObject({ role: 'member', lifecycle: 'active' });
  expect(page.next_cursor).toBeNull();

  const hire = () => api.inject({ method: 'POST', url: `/v1/teams/${f.team.teamId}/members`, headers: authHeaders, payload: {} });
  const created = await hire();
  expect(created.statusCode, created.body).toBe(201);
  const hired = (created.json() as { member: { id: string }; idempotent_replay: boolean });
  expect(hired.idempotent_replay).toBe(false);
  const replay = await hire();
  expect(replay.statusCode).toBe(200);
  expect((replay.json() as { member: { id: string }; idempotent_replay: boolean })).toMatchObject({ idempotent_replay: true, member: { id: hired.member.id } });
  expect((await api.inject({ method: 'POST', url: `/v1/teams/${f.team.teamId}/members`, headers: { authorization: 'Bearer user' }, payload: {} })).statusCode).toBe(400);
  // The fixed Leader is never retirable, and the refusal is a stable code rather than a message match.
  const retireLeader = await api.inject({ method: 'POST', url: `/v1/members/${f.team.leaderId}/lifecycle`, headers: authHeaders, payload: { action: 'retire', reason: 'cleanup' } });
  expect(retireLeader.statusCode).toBe(409);
  expect(retireLeader.json()).toMatchObject({ error: 'leader_cannot_retire' });
  const suspendHired = await api.inject({ method: 'POST', url: `/v1/members/${hired.member.id}/lifecycle`, headers: authHeaders, payload: { action: 'suspend', reason: 'rotation' } });
  expect(suspendHired.statusCode, suspendHired.body).toBe(200);
  expect((suspendHired.json() as { member: { lifecycle: string; lifecycle_reason: string } }).member).toMatchObject({ lifecycle: 'suspended', lifecycle_reason: 'rotation' });
  // An actor without any project sees nothing, and the answer is a 404 instead of a 403.
  expect((await api.inject({ url: `/v1/teams/${f.team.teamId}/members`, headers: { authorization: 'Bearer other' } })).statusCode).toBe(404);
});

test('TA-21 experience versions and single versions are proxied with their source allow-list', async () => {
  const chain = await api.inject({ url: `/v1/members/${f.team.memberId}/memory?sources=runbook`, headers: { authorization: 'Bearer user' } });
  expect(chain.statusCode, chain.body).toBe(200);
  const items = (chain.json() as { items: Record<string, unknown>[] }).items;
  expect(items.map(item => item.memory_id)).toEqual([memoryId]);
  expect(items[0]).toMatchObject({ state: 'observed', scope: 'team', source_attempt_id: 'attempt-api', is_head: true, entries: [{ source: 'runbook', text: 'restart the worker' }] });
  expect(chain.body).not.toContain('token hint');
  const detail = await api.inject({ url: `/v1/memory/${memoryId}?sources=runbook`, headers: { authorization: 'Bearer user' } });
  expect(detail.statusCode, detail.body).toBe(200);
  // An observed version records its source attempt but has no independent evidence yet.
  expect(detail.json()).toMatchObject({ memory_id: memoryId, root_id: memoryId, team_id: f.team.teamId, source_attempt_id: 'attempt-api', evidence_attempts: [] });
  const filtered = await api.inject({ url: `/v1/memory/${memoryId}`, headers: { authorization: 'Bearer user' } });
  expect((filtered.json() as { entries: unknown[] }).entries).toEqual([]);
  expect((await api.inject({ url: `/v1/memory/${memoryId}`, headers: { authorization: 'Bearer other' } })).statusCode).toBe(404);
  expect((await api.inject({ url: `/v1/members/${f.team.memberId}/memory?limit=0`, headers: { authorization: 'Bearer user' } })).statusCode).toBe(400);
});

test('TA-22 asset list, detail and one-time download tickets over the public prefix', async () => {
  const listed = await api.inject({ url: `/v1/projects/${f.projectId}/assets`, headers: { authorization: 'Bearer user' } });
  expect(listed.statusCode, listed.body).toBe(200);
  const assets = (listed.json() as { items: Record<string, unknown>[] }).items;
  expect(assets.map(item => item.asset_id)).toEqual(['asset-a', 'asset-b']);
  expect(assets[0]).toMatchObject({ state: 'verified', version: 1, verified: true, workitem_id: 'work', sha256: sha(bytesV1), bytes: bytesV1.byteLength });
  const detail = await api.inject({ url: `/v1/projects/${f.projectId}/assets/asset-a`, headers: { authorization: 'Bearer user' } });
  expect((detail.json() as { versions: unknown[] }).versions).toHaveLength(1);

  const refused = await api.inject({ url: `/v1/projects/${f.projectId}/assets/asset-b/download`, headers: { authorization: 'Bearer user' } });
  expect(refused.statusCode).toBe(409);
  expect(refused.json()).toMatchObject({ error: 'asset_not_verified' });

  const issued = await api.inject({ url: `/v1/projects/${f.projectId}/assets/asset-a/download`, headers: { authorization: 'Bearer user' } });
  expect(issued.statusCode, issued.body).toBe(200);
  const ticket = issued.json() as { download_url: string; path?: string; expires_at: string; one_time: boolean; sha256: string };
  expect(ticket.download_url).toMatch(/^\/v1\/downloads\/[0-9a-f-]{36}$/);
  expect(ticket.path).toBeUndefined();
  expect(ticket).toMatchObject({ one_time: true, sha256: sha(bytesV1) });
  const bytes = await api.inject({ url: ticket.download_url, headers: { authorization: 'Bearer user' } });
  expect(bytes.statusCode, bytes.body).toBe(200);
  expect(Buffer.from(bytes.rawPayload)).toEqual(bytesV1);
  expect(bytes.headers['x-asset-sha256']).toBe(sha(bytesV1));
  expect((await api.inject({ url: ticket.download_url, headers: { authorization: 'Bearer user' } })).statusCode).toBe(404);
  expect((await api.inject({ url: `/v1/projects/${f.projectId}/assets`, headers: { authorization: 'Bearer other' } })).statusCode).toBe(404);
});