import { afterAll, beforeAll, expect, test } from 'vitest';
import { id } from './index.js';
import { destroyTestDatabase, testDatabase } from './testing.js';
import {
  assetObjectKey, assertSafeObjectKey, beginTransfer, completeTransfer, createAssetIntent, readAssetIntent, transferForIntent, verifyTransfer,
  type AssetByteReader,
} from './assets.js';
const db = testDatabase(), a = { tenant: 't', actor: 'uploader', correlation: 'c' };
const DIGEST = `sha256:${'a'.repeat(64)}`, OTHER = `sha256:${'b'.repeat(64)}`;
const bytesOf = (text: string): number => Buffer.byteLength(text);
const reader = (digest: string, byte_length: number): AssetByteReader => ({ measure: async () => ({ digest, byte_length }) });
beforeAll(async () => { await db.migrate(); });
afterAll(async () => { await destroyTestDatabase(db); });

test('WBS-3.5 intent creation is idempotent per intent_id and rejects path-shaped names', async () => {
  const intentId = id();
  const first = await createAssetIntent(db, a, { id: intentId, projectId: 'p1', name: 'report.txt', declaredBytes: 11, declaredSha256: DIGEST });
  const replay = await createAssetIntent(db, a, { id: intentId, projectId: 'p1', name: 'report.txt', declaredBytes: 11, declaredSha256: DIGEST });
  expect(replay.id).toBe(first.id);
  expect(String(first.state)).toBe('pending');
  await expect(createAssetIntent(db, a, { id: intentId, projectId: 'p1', name: 'report.txt', declaredBytes: 12, declaredSha256: DIGEST })).rejects.toThrow('asset_intent_conflict');
  // `../` and separators are rejected before any key is derived from the name.
  for (const name of ['../escape', 'a/b', 'a\\b', '..', 'x\u0000y', '']) {
    await expect(createAssetIntent(db, a, { projectId: 'p1', name, declaredBytes: 1, declaredSha256: DIGEST })).rejects.toThrow('asset_name_invalid');
  }
  await expect(createAssetIntent(db, a, { projectId: 'p1', name: 'ok', declaredBytes: 1, declaredSha256: 'md5:abc' })).rejects.toThrow('asset_declared_digest_invalid');
  await expect(createAssetIntent(db, a, { id: '../x', projectId: 'p1', name: 'ok', declaredBytes: 1, declaredSha256: DIGEST })).rejects.toThrow('asset_intent_id_invalid');
});

test('WBS-3.5 object keys are server-generated and traversal is rejected', async () => {
  const key = assetObjectKey({ tenant: 'Tenant A', projectId: '../p', intentId: id(), version: 1 });
  expect(key).toMatch(/^assets\/tenant-a\/p\/[A-Za-z0-9-]+\/v1$/);
  for (const bad of ['../escape', '/abs/key', 'a//b', 'a/../b', 'a/./b', 'a\\b', '', 'a'.repeat(2001)]) {
    expect(() => assertSafeObjectKey(bad)).toThrow('object_key_invalid');
  }
  const intentId = id();
  await createAssetIntent(db, a, { id: intentId, projectId: 'p2', name: 'k', declaredBytes: 1, declaredSha256: DIGEST });
  const transfer = await beginTransfer(db, a, { intentId });
  expect(String((transfer.object_ref as { key: string }).key)).toBe(assetObjectKey({ tenant: 't', projectId: 'p2', intentId, version: 1 }));
  // Replay converges on the same transfer row instead of allocating a second upload slot.
  expect((await beginTransfer(db, a, { intentId })).id).toBe(transfer.id);
  expect((await readAssetIntent(db, 't', intentId))?.state).toBe('uploading');
});

test('WBS-3.6 length then digest mismatch rejects the intent and quarantines the transfer', async () => {
  const shortId = id();
  await createAssetIntent(db, a, { id: shortId, projectId: 'p3', name: 'short.bin', declaredBytes: 10, declaredSha256: DIGEST });
  const short = await beginTransfer(db, a, { intentId: shortId });
  await completeTransfer(db, a, { transferId: String(short.id), byteLength: 4, sha256: OTHER, objectVersion: OTHER });
  const length = await verifyTransfer(db, reader(OTHER, 4), a, String(short.id));
  expect(length.state).toBe('rejected');
  expect(length.reason).toBe('length_mismatch');
  expect(String(length.transfer.state)).toBe('quarantined');
  expect(String(length.intent.state)).toBe('rejected');

  const digestId = id();
  await createAssetIntent(db, a, { id: digestId, projectId: 'p3', name: 'same-length.bin', declaredBytes: 10, declaredSha256: DIGEST });
  const digestTransfer = await beginTransfer(db, a, { intentId: digestId });
  await completeTransfer(db, a, { transferId: String(digestTransfer.id), byteLength: 10, sha256: OTHER, objectVersion: OTHER });
  const digest = await verifyTransfer(db, reader(OTHER, 10), a, String(digestTransfer.id));
  expect(digest.reason).toBe('digest_mismatch');
  expect(String(digest.transfer.state)).toBe('quarantined');
  expect((await db.query("SELECT id FROM asset_transfers WHERE tenant_id='t' AND state='verified'")).rowCount).toBe(0);
});

test('WBS-3.6 verified bytes are immutable and a new version supersedes the previous row', async () => {
  const v1Intent = id();
  await createAssetIntent(db, a, { id: v1Intent, projectId: 'p4', name: 'v1.txt', declaredBytes: bytesOf('hello'), declaredSha256: DIGEST });
  const v1 = await beginTransfer(db, a, { intentId: v1Intent });
  await completeTransfer(db, a, { transferId: String(v1.id), byteLength: bytesOf('hello'), sha256: DIGEST, objectVersion: DIGEST });
  const verified = await verifyTransfer(db, reader(DIGEST, bytesOf('hello')), a, String(v1.id));
  expect(verified.state).toBe('verified');
  expect(verified.transfer.verified_at).not.toBeNull();
  // Re-verification is a read: it must not rewrite the verified row.
  expect((await verifyTransfer(db, reader(OTHER, 999), a, String(v1.id))).state).toBe('verified');
  // Verified rows can change state, never bytes/version.
  await expect(db.query("UPDATE asset_transfers SET digest=$2 WHERE tenant_id='t' AND id=$1", [String(v1.id), OTHER])).rejects.toMatchObject({ code: '23514' });
  await expect(db.query("UPDATE asset_transfers SET version=version+1 WHERE tenant_id='t' AND id=$1", [String(v1.id)])).rejects.toMatchObject({ code: '23514' });
  await expect(db.query("UPDATE asset_transfers SET state='registration_pending' WHERE tenant_id='t' AND id=$1", [String(v1.id)])).resolves.toBeDefined();

  const v2Intent = id();
  await createAssetIntent(db, a, { id: v2Intent, projectId: 'p4', name: 'v2.txt', declaredBytes: bytesOf('hello!'), declaredSha256: OTHER });
  const v2 = await beginTransfer(db, a, { intentId: v2Intent, supersedes: String(v1.id) });
  expect(Number(v2.version)).toBe(2);
  expect(String(v2.supersedes)).toBe(String(v1.id));
  expect(String((v2.object_ref as { key: string }).key)).toMatch(/\/v2$/);
  // An unverified transfer can never be superseded, and (project, object_ref, version) stays unique.
  const v3Intent = id();
  await createAssetIntent(db, a, { id: v3Intent, projectId: 'p4', name: 'v3.txt', declaredBytes: 1, declaredSha256: OTHER });
  const v3 = await beginTransfer(db, a, { intentId: v3Intent });
  await expect(beginTransfer(db, a, { intentId: v2Intent, supersedes: String(v3.id) })).rejects.toThrow('asset_version_supersede_unverified');
  await expect(db.query(
    "INSERT INTO asset_transfers(tenant_id,id,project_id,object_ref,state,version,data,actor_id,correlation_id) VALUES('t',$1,'p4',$2::jsonb,'uploading',2,'{}','u','c')",
    [id(), JSON.stringify(v2.object_ref)],
  )).rejects.toMatchObject({ code: '23505' });
});

test('WBS-3.5 concurrent completion of one intent has exactly one winner', async () => {
  const intentId = id();
  await createAssetIntent(db, a, { id: intentId, projectId: 'p5', name: 'race.bin', declaredBytes: 5, declaredSha256: DIGEST });
  const transfer = await beginTransfer(db, a, { intentId });
  const complete = (objectVersion: string) => completeTransfer(db, a, { transferId: String(transfer.id), byteLength: 5, sha256: DIGEST, objectVersion });
  const results = await Promise.allSettled([complete('one'), complete('two')]);
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  const rejected = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
  expect(String(rejected.reason)).toContain('asset_transfer_already_completed');
  const row = await transferForIntent(db, 't', intentId);
  expect(String(row?.state)).toBe('uploaded_unverified');
  expect(['one', 'two']).toContain(String(row?.object_ref && (row.object_ref as { object_version?: string }).object_version));
});

test('WBS-3.5 expired intents cannot begin a transfer and are terminal', async () => {
  const intentId = id();
  await createAssetIntent(db, a, { id: intentId, projectId: 'p6', name: 'late.bin', declaredBytes: 1, declaredSha256: DIGEST, expiresAt: Date.now() + 20 });
  await new Promise(resolve => setTimeout(resolve, 40));
  await expect(beginTransfer(db, a, { intentId })).rejects.toThrow('asset_intent_expired');
  expect((await readAssetIntent(db, 't', intentId))?.state).toBe('expired');
  await expect(db.query("UPDATE asset_intents SET state='pending' WHERE tenant_id='t' AND id=$1", [intentId])).rejects.toMatchObject({ code: '23514' });
});