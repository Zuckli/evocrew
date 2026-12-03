import { createHash } from 'node:crypto';
import type { ObjectStore } from '@harness/adapters';
import type { Audit, Database } from '@harness/db';
import { beginTransfer, completeTransfer, createAssetIntent, verifyTransfer, type AssetByteReader, type AssetObjectRef } from '../../../../packages/db/src/assets.js';

function sanitizeAssetName(name: string): string {
  const cleaned = name.replace(/[\\/\u0000-\u001f]+/g, '_').replace(/\.\.+/g, '_').trim();
  return cleaned.slice(0, 240) || 'deliverable.bin';
}

function deterministicId(prefix: string, seed: string): string {
  return `${prefix}-${createHash('sha256').update(seed).digest('hex').slice(0, 28)}`;
}

/**
 * Publishes an in-memory/VFS deliverable file into the ObjectStore + `asset_intents` + `asset_transfers`
 * and runs cryptographic SHA-256 `verifyTransfer` so it appears immediately as `verified` in Project Asset Center.
 */
export async function registerVerifiedBytesAsProjectAsset(
  db: Database,
  objects: ObjectStore,
  a: Audit,
  input: {
    projectId: string;
    workitemId?: string | null | undefined;
    name: string;
    bytes: Uint8Array;
    intentSeed: string;
    contentType?: string | null | undefined;
  },
): Promise<{ asset_id: string; transfer_id: string; name: string; sha256: string; byte_length: number }> {
  const safeName = sanitizeAssetName(input.name);
  const sha256 = `sha256:${createHash('sha256').update(input.bytes).digest('hex')}`;
  const intentId = deterministicId('deliv', input.intentSeed);
  const assetId = deterministicId('asset', `${input.projectId}:${input.workitemId ?? 'project'}:${safeName}`);

  // Check if an older verified transfer exists for the same logical assetId to chain `supersedes`
  const priorTransfer = (
    await db.query(
      `SELECT t.id FROM asset_intents i JOIN asset_transfers t ON t.tenant_id=i.tenant_id AND t.intent_id=i.id
       WHERE i.tenant_id=$1 AND i.project_id=$2 AND COALESCE(i.asset_id, i.id)=$3
         AND t.state IN ('verified', 'registration_pending', 'registered')
       ORDER BY t.version DESC LIMIT 1`,
      [a.tenant, input.projectId, assetId],
    )
  ).rows[0];

  const intent = await createAssetIntent(db, a, {
    id: intentId,
    projectId: input.projectId,
    workitemId: input.workitemId ?? null,
    name: safeName,
    declaredBytes: input.bytes.byteLength,
    declaredSha256: sha256,
    assetId,
    contentType: input.contentType ?? null,
    expiresAt: Date.now() + 60 * 60 * 1000,
  });

  const transfer = await beginTransfer(db, a, {
    intentId: String(intent.id),
    ...(priorTransfer && String(priorTransfer.id) ? { supersedes: String(priorTransfer.id) } : {}),
  });

  if (String(transfer.state) === 'verified') {
    return {
      asset_id: assetId,
      transfer_id: String(transfer.id),
      name: safeName,
      sha256,
      byte_length: input.bytes.byteLength,
    };
  }

  const objRef = transfer.object_ref as AssetObjectRef;
  const written = await objects.put(objRef.key, input.bytes);
  if (String(transfer.state) === 'uploading') {
    await completeTransfer(db, a, {
      transferId: String(transfer.id),
      byteLength: written.byte_length,
      sha256: written.digest,
      objectVersion: written.object_version,
    });
  }

  const reader: AssetByteReader =
    'measure' in objects && typeof (objects as unknown as AssetByteReader).measure === 'function'
      ? (objects as unknown as AssetByteReader)
      : {
          async measure(key: string) {
            const fetched = await objects.get({ key, digest: written.digest, byte_length: written.byte_length, object_version: written.object_version });
            return {
              digest: `sha256:${createHash('sha256').update(fetched).digest('hex')}`,
              byte_length: fetched.byteLength,
            };
          },
        };

  await verifyTransfer(db, reader, a, String(transfer.id), { validationLevel: 'V1' });
  return {
    asset_id: assetId,
    transfer_id: String(transfer.id),
    name: safeName,
    sha256: written.digest,
    byte_length: written.byte_length,
  };
}
