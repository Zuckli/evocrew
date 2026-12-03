import { afterAll, beforeAll, expect, test } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalObjectStore } from '../../../../packages/adapters/src/objects.js';
import { audit } from '../core.js';
import { createHarnessFixture } from '../testing.js';
import { HarnessService } from '../gateway.js';
import { AssetUploadService, registerAssetRoutes } from './upload.js';
const sha = (bytes: Uint8Array | string): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/**
 * WBS-3.5/3.6 end-to-end: intent -> chunked upload -> complete (uploaded_unverified) -> verify (verified),
 * plus rejection paths. Uses the real PG schema and a real on-disk object store.
 */
let root = '', fixture: Awaited<ReturnType<typeof createHarnessFixture>>, store: LocalObjectStore, service: AssetUploadService;
let app: FastifyInstance, limited: FastifyInstance, harness: HarnessService;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-assets-'));
  fixture = await createHarnessFixture();
  store = new LocalObjectStore(join(root, 'objects'));
  service = new AssetUploadService(fixture.db, store);
  // The signed-in harness service shares the schema but writes bytes through the real object store.
  harness = new HarnessService({ db: fixture.db, pm: fixture.pm, tools: fixture.tools, objects: store });
  const principal = (request: { headers: Record<string, unknown> }) => ({
    tenant: String(request.headers['x-tenant'] ?? 'tenant'), actor: String(request.headers['x-actor'] ?? 'user'), correlation: 'assets-test',
  });
  app = Fastify({ logger: false }); registerAssetRoutes(app, service, principal); await app.ready();
  limited = Fastify({ logger: false });
  registerAssetRoutes(limited, new AssetUploadService(fixture.db, store, { maxPartBytes: 16, maxAssetBytes: 64 }), principal);
  await limited.ready();
});
afterAll(async () => {
  await app.close(); await limited.close();
  await fixture.close();
  await rm(root, { recursive: true, force: true });
});
interface Intent { intent_id: string; state: string; declared_bytes: number }
async function intent(target: FastifyInstance, intentId: string, body: string, overrides: Record<string, unknown> = {}): Promise<Intent> {
  const response = await target.inject({ method: 'POST', url: '/internal/assets/intents', payload: { intent_id: intentId, project_id: fixture.projectId, name: 'artifact.bin', declared_bytes: Buffer.byteLength(body), declared_sha256: sha(body), content_type: 'application/octet-stream', ...overrides } });
  expect(response.statusCode, response.body).toBe(201);
  return response.json() as Intent;
}
async function begin(target: FastifyInstance, intentId: string) {
  const response = await target.inject({ method: 'POST', url: `/internal/assets/intents/${intentId}/transfer`, payload: {} });
  expect(response.statusCode, response.body).toBe(201);
  return response.json() as { transfer_id: string; object_ref: { key: string }; version: number };
}
const chunk = (target: FastifyInstance, intentId: string, index: string | number, body: Buffer) =>
  target.inject({ method: 'PUT', url: `/internal/assets/${intentId}/chunks/${index}`, headers: { 'content-type': 'application/octet-stream' }, payload: body });

test('WBS-3.5/3.6 chunked intent upload verifies end to end and is idempotent per intent', async () => {
  const intentId = randomUUID(), body = Buffer.from('chunked direct upload payload');
  const created = await intent(app, intentId, body.toString());
  expect(created.state).toBe('pending');
  expect((await intent(app, intentId, body.toString())).intent_id).toBe(created.intent_id);
  const transfer = await begin(app, intentId);
  expect(transfer.object_ref.key).toMatch(new RegExp(`^assets/tenant/project/${intentId}/v1$`));
  const parts = [body.subarray(0, 10), body.subarray(10, 20), body.subarray(20)];
  for (const [index, part] of parts.entries()) {
    const response = await chunk(app, intentId, index, part);
    expect(response.statusCode, response.body).toBe(202);
    expect(response.json()).toEqual({ index, byte_length: part.length });
  }
  const completed = await app.inject({ method: 'POST', url: `/internal/assets/${intentId}/complete`, payload: {} });
  expect(completed.statusCode, completed.body).toBe(201);
  expect(completed.json()).toMatchObject({ transfer_id: transfer.transfer_id, state: 'uploaded_unverified', byte_length: body.length, digest: sha(body) });
  const verified = await app.inject({ method: 'POST', url: `/internal/assets/transfers/${transfer.transfer_id}/verify` });
  expect(verified.statusCode, verified.body).toBe(200);
  expect(verified.json()).toMatchObject({ state: 'verified', intent_state: 'verified', reason: null });
  const persisted = (await fixture.db.query('SELECT * FROM asset_transfers WHERE tenant_id=$1 AND id=$2', ['tenant', transfer.transfer_id])).rows[0]!;
  expect(persisted.verified_at).not.toBeNull();
  expect(String(persisted.digest)).toBe(sha(body));
  expect(persisted.object_ref).toEqual({ key: transfer.object_ref.key, digest: sha(body), byte_length: body.length, object_version: sha(body) });
  expect(Buffer.from(await store.get(persisted.object_ref as { key: string; digest: string; byte_length: number; object_version: string })).toString()).toBe(body.toString());
  // Replay: intent creation and verification are reads, not new upload slots.
  expect((await fixture.db.query('SELECT id FROM asset_intents WHERE id=$1', [intentId])).rowCount).toBe(1);
  expect((await app.inject({ method: 'POST', url: `/internal/assets/transfers/${transfer.transfer_id}/verify` })).statusCode).toBe(200);
});

test('WBS-3.6 length mismatch and digest mismatch reject the intent with a reason', async () => {
  const shortId = randomUUID();
  await intent(app, shortId, '0123456789abcdef');
  const shortTransfer = await begin(app, shortId);
  expect((await chunk(app, shortId, 0, Buffer.from('short'))).statusCode).toBe(202);
  expect((await app.inject({ method: 'POST', url: `/internal/assets/${shortId}/complete`, payload: {} })).statusCode).toBe(201);
  const shortVerified = await app.inject({ method: 'POST', url: `/internal/assets/transfers/${shortTransfer.transfer_id}/verify` });
  expect(shortVerified.statusCode).toBe(409);
  expect(shortVerified.json()).toMatchObject({ state: 'quarantined', intent_state: 'rejected', reason: 'length_mismatch' });

  const sameLength = Buffer.from('fedcba9876543210');
  const digestId = randomUUID();
  await intent(app, digestId, '0123456789abcdef');
  const digestTransfer = await begin(app, digestId);
  await chunk(app, digestId, 0, sameLength);
  await app.inject({ method: 'POST', url: `/internal/assets/${digestId}/complete`, payload: {} });
  const digestVerified = await app.inject({ method: 'POST', url: `/internal/assets/transfers/${digestTransfer.transfer_id}/verify` });
  expect(digestVerified.statusCode).toBe(409);
  expect(digestVerified.json()).toMatchObject({ state: 'quarantined', intent_state: 'rejected', reason: 'digest_mismatch' });
  expect((await fixture.db.query("SELECT id FROM asset_transfers WHERE tenant_id='tenant' AND intent_id=ANY($1) AND state='verified'", [[shortId, digestId]])).rowCount).toBe(0);
});

test('WBS-3.5 traversal, bad part indices, per-request and total limits are refused', async () => {
  const intentId = randomUUID();
  const traversing = await app.inject({ method: 'POST', url: '/internal/assets/intents', payload: { intent_id: intentId, project_id: fixture.projectId, name: '../escape.bin', declared_bytes: 4, declared_sha256: sha('body') } });
  expect(traversing.statusCode).toBe(400);
  expect(traversing.json().error).toBe('asset_name_invalid');
  await intent(limited, intentId, 'body');
  expect((await begin(limited, intentId)).object_ref.key).not.toContain('..');
  for (const index of ['abc', '-1', '10000', '1e3']) expect((await chunk(limited, intentId, index, Buffer.from('x'))).statusCode).toBe(400);
  // Per-request ceiling (64 MB by default, 16 bytes here).
  expect((await chunk(limited, intentId, 0, Buffer.alloc(17, 1))).statusCode).toBe(413);
  // Single-shot uploads must fit one request; oversized declarations fail at intent creation.
  const tooBig = await limited.inject({ method: 'POST', url: '/internal/assets/intents', payload: { intent_id: randomUUID(), project_id: fixture.projectId, name: 'big.bin', declared_bytes: 65, declared_sha256: sha('') } });
  expect(tooBig.statusCode).toBe(413);
  expect(tooBig.json().error).toBe('asset_size_limit_exceeded');
  // Staging sessions are not paths.
  const once = async function* (): AsyncIterable<Uint8Array> { yield Buffer.from('x'); };
  await expect(store.stagePart('../escape', 0, once())).rejects.toThrow('object_staging_session_invalid');
  await expect(store.stagePart(intentId, -1, once())).rejects.toThrow('object_part_index_invalid');
});

test('WBS-3.5/3.6 RegisterAsset only accepts a verified transfer', async () => {
  const intentId = randomUUID(), body = Buffer.from('verified artifact bytes');
  await intent(app, intentId, body.toString());
  const transfer = await begin(app, intentId);
  await chunk(app, intentId, 0, body);
  await app.inject({ method: 'POST', url: `/internal/assets/${intentId}/complete`, payload: {} });
  const register = (key: string) => ({ kind: 'RegisterAsset' as const, payload: { asset_id: 'artifact', name: 'Artifact', version: 'v1', validation: 'V1', verified: true, object_ref: key } });
  // Unverified bytes never reach the PM: the existing verification guard still holds.
  await expect(harness.submit(fixture.actor, fixture.projectId, register(transfer.object_ref.key), randomUUID())).rejects.toThrow('asset_verification_required');
  expect((await app.inject({ method: 'POST', url: `/internal/assets/transfers/${transfer.transfer_id}/verify` })).statusCode).toBe(200);
  const command = await harness.submit(fixture.actor, fixture.projectId, register(transfer.object_ref.key), randomUUID());
  expect(command.payload).toMatchObject({ digest: sha(body), byte_length: body.length, object_version: sha(body), asset_transfer_id: transfer.transfer_id });
  expect((await fixture.db.query('SELECT state FROM asset_transfers WHERE tenant_id=$1 AND id=$2', ['tenant', transfer.transfer_id])).rows[0]?.state).toBe('registration_pending');
});

test('WBS-3.5 single 8 MiB request stays within the 64 MB ceiling and reports throughput', async () => {
  const seed = createHash('sha256').update('seed').digest();
  const bytes = Buffer.alloc(8 * 1024 * 1024);
  for (let offset = 0; offset < bytes.length; offset += seed.length) bytes.set(seed.subarray(0, Math.min(seed.length, bytes.length - offset)), offset);
  const declared = await app.inject({ method: 'POST', url: '/internal/assets/intents', payload: { intent_id: randomUUID(), project_id: fixture.projectId, name: 'large.bin', declared_bytes: bytes.length, declared_sha256: sha(bytes) } });
  expect(declared.statusCode, declared.body).toBe(201);
  const bigId = declared.json().intent_id as string;
  await begin(app, bigId);
  const started = performance.now();
  const response = await app.inject({ method: 'PUT', url: `/internal/assets/${bigId}`, headers: { 'content-type': 'application/octet-stream' }, payload: bytes });
  const elapsedMs = performance.now() - started;
  expect(response.statusCode, response.body.slice(0, 200)).toBe(201);
  expect(response.json()).toMatchObject({ state: 'uploaded_unverified', byte_length: bytes.length, digest: sha(bytes) });
  const throughput = bytes.length / 1024 / 1024 / (elapsedMs / 1000);
  console.log(`asset single-request throughput: ${throughput.toFixed(1)} MiB/s (${elapsedMs.toFixed(1)} ms for 8 MiB)`);
  expect(throughput).toBeGreaterThan(1);
});