import { createHash } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { beginTransfer, completeTransfer, createAssetIntent, verifyTransfer } from '../../../../packages/db/src/assets.js';
import { buildHarnessApp } from '../app.js';
import { createHarnessFixture } from '../testing.js';
import { DownloadTickets, registerAssetSurfaces } from './surface.js';
import Fastify, { type FastifyInstance } from 'fastify';

/**
 * WBS-6.4 asset surface, real PG + inject: project listing and pagination, version history, one-time
 * download tickets, and the rule that unverified bytes are a 409 rather than a path.
 */
const a = { tenant: 'tenant', actor: 'user', correlation: 'asset-surface' };
const headers = { authorization: 'Bearer internal' };
const sha = (bytes: Uint8Array | string): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const body = (response: { body: string }) => JSON.parse(response.body) as Record<string, unknown>;

let f: Awaited<ReturnType<typeof createHarnessFixture>>, app: ReturnType<typeof buildHarnessApp>, aging: FastifyInstance;
let bytesV1: Buffer, bytesV2: Buffer, pendingBytes: Buffer;
let transferV1 = '', transferV2 = '', transferPending = '';

/** Uploads one version end to end and returns its transfer id; `verified=false` stops after completion. */
async function upload(intentId: string, bytes: Buffer, options: { assetId?: string; supersedes?: string; verified?: boolean; workitemId?: string } = {}): Promise<string> {
  await createAssetIntent(f.db, a, {
    id: intentId, projectId: f.projectId, workitemId: options.workitemId ?? 'work-7', name: `${intentId}.bin`,
    declaredBytes: bytes.byteLength, declaredSha256: sha(bytes), assetId: options.assetId ?? null, contentType: 'application/octet-stream',
  });
  const transfer = await beginTransfer(f.db, a, { intentId, supersedes: options.supersedes ?? null });
  const key = String((transfer.object_ref as { key: string }).key);
  await completeTransfer(f.db, a, { transferId: String(transfer.id), byteLength: bytes.byteLength, sha256: sha(bytes), objectVersion: sha(bytes) });
  // The fixture object store holds the bytes so the download surface can stream the verified content.
  await f.service.objects.put(key, bytes);
  if (options.verified !== false) {
    const result = await verifyTransfer(f.db, { measure: async () => ({ digest: sha(bytes), byte_length: bytes.byteLength }) }, a, String(transfer.id));
    expect(result.state).toBe('verified');
  }
  return String(transfer.id);
}

beforeAll(async () => {
  f = await createHarnessFixture();
  app = buildHarnessApp(f.service, { internal: { kind: 'api', tenant: a.tenant, id: 'api' } });
  bytesV1 = Buffer.from('release artifact v1');
  bytesV2 = Buffer.from('release artifact v2 with a fix');
  pendingBytes = Buffer.from('never verified');
  transferV1 = await upload('asset-intent-1', bytesV1);
  transferV2 = await upload('asset-intent-1-v2', bytesV2, { assetId: 'asset-intent-1', supersedes: transferV1 });
  transferPending = await upload('asset-intent-pending', pendingBytes, { verified: false });
  // A separate app with a zero-length ticket TTL exercises the 410 path.
  aging = Fastify({ logger: false });
  registerAssetSurfaces(aging, f.db, () => ({ tenant: a.tenant, actor: a.actor, correlation: a.correlation }),
    { tickets: new DownloadTickets(0), readObject: async () => new Uint8Array() });
  await aging.ready();
});
afterAll(async () => { await aging.close(); await app.close(); await f.close(); });

const get = (url: string, instance: FastifyInstance = app) => instance.inject({ method: 'GET', url, headers });

test('A-20 project asset list reports verified state, version and source workitem, with keyset paging', async () => {
  const listed = await get(`/internal/projects/${f.projectId}/assets?projects=${f.projectId}`);
  expect(listed.statusCode, listed.body).toBe(200);
  const items = body(listed).items as Record<string, unknown>[];
  expect(items.map(item => item.asset_id)).toEqual(['asset-intent-1', 'asset-intent-pending']);
  const head = items[0]!;
  expect(head).toMatchObject({
    asset_id: 'asset-intent-1', project_id: f.projectId, name: 'asset-intent-1-v2.bin', bytes: bytesV2.byteLength,
    sha256: sha(bytesV2), state: 'verified', verified: true, version: 2, workitem_id: 'work-7',
  });
  expect(head.verified_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(items[1]).toMatchObject({ asset_id: 'asset-intent-pending', state: 'uploaded_unverified', verified: false, verified_at: null, version: 1 });
  // The superseded version is not the list row: latest verified content wins.
  const first = await get(`/internal/projects/${f.projectId}/assets?limit=1&projects=${f.projectId}`);
  expect((body(first).items as Record<string, unknown>[]).map(item => item.asset_id)).toEqual(['asset-intent-1']);
  const cursor = body(first).next_cursor as string;
  expect(cursor).toBeTruthy();
  const second = await get(`/internal/projects/${f.projectId}/assets?limit=1&cursor=${encodeURIComponent(cursor)}&projects=${f.projectId}`);
  expect((body(second).items as Record<string, unknown>[]).map(item => item.asset_id)).toEqual(['asset-intent-pending']);
  expect(body(second).next_cursor).toBeNull();
  expect((await get(`/internal/projects/${f.projectId}/assets?cursor=nope&projects=${f.projectId}`)).statusCode).toBe(400);
  const outOfScope = await get(`/internal/projects/${f.projectId}/assets?projects=another-project`);
  expect(outOfScope.statusCode).toBe(404);
  expect(body(outOfScope)).toMatchObject({ error: 'project_not_found' });
  // An unknown project is a 404 even with unrestricted scope, so an empty page never reveals it.
  const unknown = await get('/internal/projects/no-assets-here/assets?projects=*');
  expect(unknown.statusCode).toBe(404);
  expect(body(unknown)).toMatchObject({ error: 'project_not_found' });
});

test('A-21 asset detail returns the whole version chain and hides unknown or out-of-scope assets', async () => {
  const detail = await get(`/internal/projects/${f.projectId}/assets/asset-intent-1?projects=*`);
  expect(detail.statusCode, detail.body).toBe(200);
  const versions = body(detail).versions as Record<string, unknown>[];
  expect(versions.map(item => item.version)).toEqual([1, 2]);
  expect(versions.map(item => item.transfer_id)).toEqual([transferV1, transferV2]);
  expect(versions[1]).toMatchObject({ supersedes: transferV1, state: 'verified', verified: true, sha256: sha(bytesV2), bytes: bytesV2.byteLength });
  expect(versions[1]!.verified_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(body(detail)).toMatchObject({ asset_id: 'asset-intent-1', version: 2, state: 'verified' });
  const pending = await get(`/internal/projects/${f.projectId}/assets/asset-intent-pending?projects=*`);
  expect((body(pending).versions as Record<string, unknown>[])[0]).toMatchObject({ version: 1, state: 'uploaded_unverified', verified: false, verified_at: null });
  expect((await get(`/internal/projects/${f.projectId}/assets/asset-intent-1?projects=other`)).statusCode).toBe(404);
  expect((await get(`/internal/projects/other-project/assets/asset-intent-1?projects=*`)).statusCode).toBe(404);
  expect((await get('/internal/projects/project/assets/no-such-asset?projects=*')).statusCode).toBe(404);
});

test('A-22 download mints a one-time path for verified bytes and refuses unverified versions with 409', async () => {
  const issued = await get(`/internal/projects/${f.projectId}/assets/asset-intent-1/download?projects=*`);
  expect(issued.statusCode, issued.body).toBe(200);
  const ticket = body(issued);
  expect(ticket).toMatchObject({ asset_id: 'asset-intent-1', version: 2, sha256: sha(bytesV2), bytes: bytesV2.byteLength, one_time: true });
  expect(ticket.path).toMatch(/^\/internal\/downloads\/[0-9a-f-]{36}$/);
  expect(ticket.expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  const path = ticket.path as string;
  const first = await get(path);
  expect(first.statusCode, first.body).toBe(200);
  expect(first.headers['x-asset-sha256']).toBe(sha(bytesV2));
  expect(Buffer.from(first.rawPayload)).toEqual(bytesV2);
  // The ticket is consumed by the first read, so a replay is indistinguishable from a bad token.
  expect((await get(path)).statusCode).toBe(404);
  const older = await get(`/internal/projects/${f.projectId}/assets/asset-intent-1/download?version=1&projects=*`);
  expect(body(older)).toMatchObject({ version: 1, sha256: sha(bytesV1) });
  // Unverified content is never handed out, and neither is a version that does not exist.
  const unverified = await get(`/internal/projects/${f.projectId}/assets/asset-intent-pending/download?projects=*`);
  expect(unverified.statusCode).toBe(409);
  expect(body(unverified)).toMatchObject({ error: 'asset_not_verified' });
  const missingVersion = await get(`/internal/projects/${f.projectId}/assets/asset-intent-1/download?version=9&projects=*`);
  expect(missingVersion.statusCode).toBe(404);
  expect(body(missingVersion)).toMatchObject({ error: 'asset_version_not_found' });
  const badVersion = await get(`/internal/projects/${f.projectId}/assets/asset-intent-1/download?version=0&projects=*`);
  expect(badVersion.statusCode).toBe(400);
  expect((await get('/internal/downloads/not-a-token')).statusCode).toBe(400);
  expect((await get('/internal/downloads/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
});

test('A-23 expired tickets and foreign tenants are refused without leaking existence', async () => {
  const issued = await aging.inject({ method: 'GET', url: `/internal/projects/${f.projectId}/assets/asset-intent-1/download?projects=*`, headers });
  expect(issued.statusCode, issued.body).toBe(200);
  const expired = await aging.inject({ method: 'GET', url: body(issued).path as string, headers });
  expect(expired.statusCode).toBe(410);
  expect(body(expired)).toMatchObject({ error: 'download_expired' });
  const foreign = buildHarnessApp(f.service, { internal: { kind: 'api', tenant: 'other-tenant', id: 'api' } });
  for (const url of [
    `/internal/projects/${f.projectId}/assets?projects=*`,
    `/internal/projects/${f.projectId}/assets/asset-intent-1?projects=*`,
    `/internal/projects/${f.projectId}/assets/asset-intent-1/download?projects=*`,
  ]) {
    const reply = await foreign.inject({ method: 'GET', url, headers });
    expect(reply.statusCode, url).toBe(404);
  }
  await foreign.close();
});