import { DomainError, requireRule } from '@harness/domain';
import { id, lockScope, type Audit, type Database, type DbRow, type PoolClient } from './index.js';

/**
 * WBS-3.5/3.6 asset ports.
 *
 * Intent -> transfer -> verification:
 *   asset_intents.state: pending -> uploading -> verified | rejected | expired
 *   asset_transfers.state: uploading -> uploaded_unverified -> verified | quarantined
 * The object key is always generated here from server-known identifiers; clients never supply a path.
 */
export type AssetIntentState = 'pending' | 'uploading' | 'verified' | 'rejected' | 'expired';
export type AssetRejectReason = 'length_mismatch' | 'digest_mismatch';
export interface AssetObjectRef { key: string; digest?: string; byte_length?: number; object_version?: string }
export const ASSET_SHA256 = /^sha256:[0-9a-f]{64}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Streaming byte reader; `measure` hashes bytes without trusting object metadata or ETags. */
export interface AssetByteReader { measure(key: string): Promise<{ digest: string; byte_length: number }> }

export interface AssetIntentInput {
  id?: string | undefined; projectId: string; workitemId?: string | null | undefined; attemptedBy?: string | undefined;
  name: string; declaredBytes: number; declaredSha256: string;
  assetId?: string | null | undefined; contentType?: string | null | undefined;
  expiresAt?: Date | string | number | undefined;
}
export interface AssetCompletion { transferId: string; byteLength: number; sha256: string; objectVersion: string }
export interface AssetVerification { state: 'verified' | 'rejected'; reason: AssetRejectReason | null; transfer: DbRow; intent: DbRow }

const now = (): number => Date.now();
const text = (value: unknown): string => String(value);
const objectRefOf = (row: DbRow): AssetObjectRef => {
  const ref = row.object_ref as AssetObjectRef | null;
  requireRule(ref && typeof ref.key === 'string' && ref.key.length > 0, 'object_ref_missing');
  return ref;
};

/** Rejects traversal, absolute paths, empty/`.`/`..` segments and non-portable segment characters. */
export function assertSafeObjectKey(key: string): string {
  requireRule(typeof key === 'string' && key.length > 0 && key.length <= 2000, 'object_key_invalid');
  requireRule(!key.includes('\u0000') && !key.includes('\\') && !key.startsWith('/') && !key.includes('//'), 'object_key_invalid');
  const segments = key.split('/');
  requireRule(segments.length <= 32, 'object_key_invalid');
  for (const segment of segments) {
    requireRule(segment !== '' && segment !== '.' && segment !== '..' && !segment.includes('..'), 'object_key_invalid');
    requireRule(SAFE_SEGMENT.test(segment) && segment.length <= 200, 'object_key_invalid');
  }
  return key;
}

/** Deterministic, non-attacker-controlled path segment. */
export function assetKeySegment(value: string): string {
  const cleaned = text(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return cleaned.length > 0 ? cleaned : 'x';
}

/** Server-generated object key: assets/<tenant>/<project>/<intent>/v<version>. */
export function assetObjectKey(input: { tenant: string; projectId: string; intentId: string; version: number }): string {
  const intentId = assetIntentId(input.intentId);
  requireRule(Number.isSafeInteger(input.version) && input.version >= 1, 'asset_version_invalid');
  return assertSafeObjectKey(`assets/${assetKeySegment(input.tenant)}/${assetKeySegment(input.projectId)}/${intentId}/v${input.version}`);
}

/** Intent ids appear in keys and URLs, so they are bounded identifiers rather than arbitrary text. */
export function assetIntentId(value: string): string {
  requireRule(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(value), 'asset_intent_id_invalid');
  return value;
}

function assertDeclaredName(name: string): string {
  // The name is metadata; the key never embeds it. Anything path-shaped is rejected outright.
  requireRule(typeof name === 'string' && name.length >= 1 && name.length <= 500, 'asset_name_invalid');
  requireRule(!/[\u0000-\u001f]/.test(name) && !name.includes('..') && !name.includes('/') && !name.includes('\\'), 'asset_name_invalid');
  return name;
}

function assertDeclared(input: { declaredBytes: number; declaredSha256: string }): void {
  requireRule(Number.isSafeInteger(input.declaredBytes) && input.declaredBytes >= 0, 'asset_declared_bytes_invalid');
  requireRule(typeof input.declaredSha256 === 'string' && ASSET_SHA256.test(input.declaredSha256), 'asset_declared_digest_invalid');
}

export async function createAssetIntent(db: Database, a: Audit, input: AssetIntentInput): Promise<DbRow> {
  const intentId = input.id === undefined ? id() : assetIntentId(input.id);
  const name = assertDeclaredName(input.name);
  assertDeclared(input);
  requireRule(typeof input.projectId === 'string' && input.projectId.length > 0 && input.projectId.length <= 200, 'asset_project_invalid');
  const expiresAt = new Date(input.expiresAt ?? now() + 15 * 60 * 1000);
  requireRule(!Number.isNaN(expiresAt.getTime()) && expiresAt.getTime() > now(), 'asset_intent_expiry_invalid');
  return db.transaction(async c => {
    await lockScope(c, a.tenant, `asset-intent:${intentId}`);
    const inserted = await c.query(
      `INSERT INTO asset_intents(tenant_id,id,project_id,workitem_id,attempted_by,declared_name,declared_bytes,declared_sha256,asset_id,content_type,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(tenant_id,id) DO NOTHING RETURNING *`,
      [a.tenant, intentId, input.projectId, input.workitemId ?? null, input.attemptedBy ?? a.actor, name, input.declaredBytes, input.declaredSha256, input.assetId ?? null, input.contentType ?? null, expiresAt],
    );
    if (inserted.rows[0]) return inserted.rows[0];
    // Idempotent replay: the original record wins, but only for the identical declaration.
    const prior = (await c.query('SELECT * FROM asset_intents WHERE tenant_id=$1 AND id=$2', [a.tenant, intentId])).rows[0];
    if (!prior) throw new DomainError('asset_intent_not_found');
    const same = text(prior.project_id) === input.projectId
      && text(prior.declared_name) === name
      && Number(prior.declared_bytes) === input.declaredBytes
      && text(prior.declared_sha256) === input.declaredSha256
      && String(prior.workitem_id ?? '') === String(input.workitemId ?? '')
      && String(prior.content_type ?? '') === String(input.contentType ?? '');
    requireRule(same, 'asset_intent_conflict');
    return prior;
  });
}

export async function beginTransfer(db: Database, a: Audit, input: { intentId: string; supersedes?: string | null | undefined }): Promise<DbRow> {
  const intentId = assetIntentId(input.intentId);
  // Expiry is committed before failing, so the terminal state survives the rejection.
  const run = async (c: PoolClient): Promise<DbRow | null> => {
    await lockScope(c, a.tenant, `asset-intent:${intentId}`);
    const intent = (await c.query('SELECT * FROM asset_intents WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [a.tenant, intentId])).rows[0];
    if (!intent) throw new DomainError('asset_intent_not_found');
    if (new Date(text(intent.expires_at)).getTime() <= now()) {
      await c.query("UPDATE asset_intents SET state='expired' WHERE tenant_id=$1 AND id=$2 AND state IN ('pending','uploading')", [a.tenant, intentId]);
      return null;
    }
    let version = 1;
    let supersedes: string | null = null;
    if (input.supersedes) {
      const prior = (await c.query('SELECT * FROM asset_transfers WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [a.tenant, input.supersedes])).rows[0];
      if (!prior) throw new DomainError('asset_transfer_not_found');
      requireRule(text(prior.project_id) === text(intent.project_id), 'asset_transfer_project_mismatch');
      // Only verified content can be superseded; re-uploading bytes under an existing version is forbidden.
      requireRule(['verified', 'registration_pending', 'registered'].includes(text(prior.state)), 'asset_version_supersede_unverified');
      requireRule(Number(prior.version) < Number.MAX_SAFE_INTEGER, 'asset_version_invalid');
      version = Number(prior.version) + 1;
      supersedes = text(prior.id);
    }
    const existing = (await c.query('SELECT * FROM asset_transfers WHERE tenant_id=$1 AND intent_id=$2', [a.tenant, intentId])).rows[0];
    if (existing) {
      requireRule(Number(existing.version) === version && String(existing.supersedes ?? '') === String(supersedes ?? ''), 'asset_transfer_conflict');
      return existing;
    }
    const key = assetObjectKey({ tenant: a.tenant, projectId: text(intent.project_id), intentId, version });
    const transferId = id();
    const data = { declared_name: text(intent.declared_name), validation_level: 'V1', source: 'direct_upload' };
    const inserted = await c.query(
      `INSERT INTO asset_transfers(tenant_id,id,project_id,intent_id,object_ref,state,expected_sha256,expected_bytes,content_type,created_by,version,supersedes,data,actor_id,correlation_id)
       VALUES($1,$2,$3,$4,$5::jsonb,'uploading',$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14) RETURNING *`,
      [a.tenant, transferId, text(intent.project_id), intentId, JSON.stringify({ key }), text(intent.declared_sha256), Number(intent.declared_bytes), intent.content_type ?? null, a.actor, version, supersedes, JSON.stringify(data), a.actor, a.correlation],
    );
    await c.query("UPDATE asset_intents SET state='uploading' WHERE tenant_id=$1 AND id=$2 AND state='pending'", [a.tenant, intentId]);
    return inserted.rows[0]!;
  };
  const transfer = await db.transaction(run);
  if (!transfer) throw new DomainError('asset_intent_expired');
  return transfer;
}

/** Records what was written; still unverified. The verifier re-reads the bytes and never trusts this claim. */
export async function completeTransfer(db: Database, a: Audit, input: AssetCompletion): Promise<DbRow> {
  requireRule(typeof input.sha256 === 'string' && ASSET_SHA256.test(input.sha256), 'asset_completion_digest_invalid');
  requireRule(Number.isSafeInteger(input.byteLength) && input.byteLength >= 0, 'asset_completion_length_invalid');
  requireRule(typeof input.objectVersion === 'string' && input.objectVersion.length > 0 && input.objectVersion.length <= 300, 'asset_object_version_invalid');
  return db.transaction(async c => {
    const transfer = (await c.query('SELECT * FROM asset_transfers WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [a.tenant, input.transferId])).rows[0];
    if (!transfer) throw new DomainError('asset_transfer_not_found');
    // Completing twice is a conflict: only the first committer owns the upload slot.
    if (text(transfer.state) !== 'uploading') throw new DomainError('asset_transfer_already_completed');
    const key = assertSafeObjectKey(objectRefOf(transfer).key);
    const ref: AssetObjectRef = { key, digest: input.sha256, byte_length: input.byteLength, object_version: input.objectVersion };
    const updated = await c.query(
      `UPDATE asset_transfers SET object_ref=$3::jsonb,digest=$4,byte_length=$5,state='uploaded_unverified',revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND state='uploading' RETURNING *`,
      [a.tenant, input.transferId, JSON.stringify(ref), input.sha256, input.byteLength],
    );
    requireRule(updated.rowCount === 1, 'asset_transfer_state_invalid');
    return updated.rows[0]!;
  });
}

/**
 * V1 verification: measured length and SHA-256 must both equal the intent declaration.
 * Length is checked first so a truncated body reads as length_mismatch rather than digest_mismatch.
 */
export async function verifyTransfer(db: Database, reader: AssetByteReader, a: Audit, transferId: string, options: { validationLevel?: string } = {}): Promise<AssetVerification> {
  const transfer = (await db.query('SELECT * FROM asset_transfers WHERE tenant_id=$1 AND id=$2', [a.tenant, transferId])).rows[0];
  if (!transfer) throw new DomainError('asset_transfer_not_found');
  const state = text(transfer.state);
  requireRule(state === 'uploaded_unverified' || state === 'verified', 'asset_transfer_state_invalid');
  const intent = (await db.query('SELECT * FROM asset_intents WHERE tenant_id=$1 AND id=$2', [a.tenant, text(transfer.intent_id)])).rows[0];
  if (!intent) throw new DomainError('asset_intent_not_found');
  if (state === 'verified') return { state: 'verified', reason: null, transfer, intent };
  const key = assertSafeObjectKey(objectRefOf(transfer).key);
  // Hashing runs outside the row lock: large objects must not hold a transaction open.
  const measured = await reader.measure(key);
  return db.transaction(async c => {
    const locked = (await c.query('SELECT * FROM asset_transfers WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [a.tenant, transferId])).rows[0];
    if (!locked) throw new DomainError('asset_transfer_not_found');
    const lockedIntent = (await c.query('SELECT * FROM asset_intents WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [a.tenant, text(locked.intent_id)])).rows[0];
    requireRule(lockedIntent, 'asset_intent_not_found');
    if (text(locked.state) === 'verified') return { state: 'verified', reason: null, transfer: locked, intent: lockedIntent };
    if (text(locked.state) !== 'uploaded_unverified') throw new DomainError('asset_transfer_state_invalid');
    const expectedBytes = Number(locked.expected_bytes ?? lockedIntent.declared_bytes);
    const expectedDigest = text(locked.expected_sha256 ?? lockedIntent.declared_sha256);
    const reason: AssetRejectReason | null = measured.byte_length !== expectedBytes ? 'length_mismatch'
      : measured.digest !== expectedDigest ? 'digest_mismatch' : null;
    if (reason) {
      // Mismatched bytes never become verified: the transfer is quarantined and the intent is rejected.
      const rejected = (await c.query(
        `UPDATE asset_transfers SET state='quarantined',reject_reason=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND state='uploaded_unverified' RETURNING *`,
        [a.tenant, transferId, reason],
      )).rows[0];
      const rejectedIntent = (await c.query(
        `UPDATE asset_intents SET state='rejected',reject_reason=$3 WHERE tenant_id=$1 AND id=$2 AND state<>'expired' RETURNING *`,
        [a.tenant, text(locked.intent_id), reason],
      )).rows[0]!;
      return { state: 'rejected', reason, transfer: rejected!, intent: rejectedIntent };
    }
    const ref: AssetObjectRef = { key, digest: measured.digest, byte_length: measured.byte_length, object_version: measured.digest };
    const verified = (await c.query(
      `UPDATE asset_transfers SET state='verified',verified_at=clock_timestamp(),digest=$3,byte_length=$4,object_ref=$5::jsonb,
         data=data||$6::jsonb,revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND state='uploaded_unverified' RETURNING *`,
      [a.tenant, transferId, measured.digest, measured.byte_length, JSON.stringify(ref), JSON.stringify({ validation_level: options.validationLevel ?? 'V1', verified_by: a.actor })],
    )).rows[0];
    if (!verified) throw new DomainError('asset_transfer_state_invalid');
    const verifiedIntent = (await c.query(
      `UPDATE asset_intents SET state='verified',reject_reason=NULL WHERE tenant_id=$1 AND id=$2 AND state<>'expired' RETURNING *`,
      [a.tenant, text(locked.intent_id)],
    )).rows[0]!;
    return { state: 'verified', reason: null, transfer: verified, intent: verifiedIntent };
  });
}

export async function readAssetIntent(db: Database, tenant: string, intentId: string): Promise<DbRow | null> {
  return (await db.query('SELECT * FROM asset_intents WHERE tenant_id=$1 AND id=$2', [tenant, intentId])).rows[0] ?? null;
}
export async function readAssetTransfer(db: Database, tenant: string, transferId: string): Promise<DbRow | null> {
  return (await db.query('SELECT * FROM asset_transfers WHERE tenant_id=$1 AND id=$2', [tenant, transferId])).rows[0] ?? null;
}
export async function transferForIntent(db: Database, tenant: string, intentId: string): Promise<DbRow | null> {
  return (await db.query('SELECT * FROM asset_transfers WHERE tenant_id=$1 AND intent_id=$2', [tenant, intentId])).rows[0] ?? null;
}