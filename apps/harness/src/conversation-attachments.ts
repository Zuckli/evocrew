import { createHash } from 'node:crypto';
import { DomainError, requireRule } from '@harness/domain';
import { id, type Audit, type Database, type DbRow, type PoolClient } from '@harness/db';
import type { Actor } from '@harness/contracts';
import {
  beginTransfer,
  completeTransfer,
  createAssetIntent,
  readAssetTransfer,
  transferForIntent,
  verifyTransfer,
} from '../../../packages/db/src/assets.js';
import { awaitCommandSettled } from './leader/command.js';
import type { VerifiedObjectRef } from './assets/surface.js';
import type { HarnessService } from './gateway.js';

/**
 * Conversation attachments: the 2-step direct upload used by the Superagent/Leader conversation.
 *
 * Lifecycle (`conversation_attachments.state`):
 *   uploading  -> the intent row exists (declared name/bytes/digest) but no verified bytes are stored yet
 *   staged     -> the binary PUT landed in the object store and SHA-256/size match the declaration
 *   materialized -> the bytes were copied into a project VFS `inputs/` and registered as a verified asset
 *   expired    -> the orphaned staging row was swept (never materialized into a project)
 *
 * Bytes never travel through the API process: the browser PUTs straight to
 * `/v1/conversations/:id/attachments/:attachmentId/content`, which hashes the body before it is stored.
 */
export const MAX_CONVERSATION_ATTACHMENT_BYTES = 64 * 1024 * 1024;
export const MAX_CONVERSATION_ATTACHMENTS_PER_MESSAGE = 10;

const SHA256_DIGEST = /^sha256:[a-f0-9]{64}$/i;

export interface ConversationAttachmentRecord {
  id: string;
  tenant_id: string;
  conversation_id: string;
  message_id: string | null;
  decision_id: string | null;
  project_id: string | null;
  name: string;
  content_type: string | null;
  byte_length: number | null;
  digest: string | null;
  object_ref: VerifiedObjectRef | null;
  state: 'uploading' | 'staged' | 'materialized' | 'expired';
  uploaded_by: string;
  created_at: string;
  materialized_at: string | null;
}

type Queryable = Pick<Database, 'query'>;
type AttachmentActor = { tenant: string; id: string };

const auditOf = (actor: AttachmentActor): Audit => ({ tenant: actor.tenant, actor: actor.id, correlation: id() });
const iso = (value: unknown): string => new Date(String(value)).toISOString();
const nullableText = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

function objectRefOf(value: unknown): VerifiedObjectRef | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.key !== 'string' || raw.key.length === 0) return null;
  return {
    key: raw.key,
    digest: String(raw.digest ?? ''),
    byte_length: Number(raw.byte_length ?? 0),
    object_version: String(raw.object_version ?? raw.digest ?? ''),
  };
}

const recordOf = (row: DbRow): ConversationAttachmentRecord => ({
  id: String(row.id),
  tenant_id: String(row.tenant_id),
  conversation_id: String(row.conversation_id),
  message_id: nullableText(row.message_id),
  decision_id: nullableText(row.decision_id),
  project_id: nullableText(row.project_id),
  name: String(row.name),
  content_type: nullableText(row.content_type),
  byte_length: row.byte_length === null || row.byte_length === undefined ? null : Number(row.byte_length),
  digest: nullableText(row.digest),
  object_ref: objectRefOf(row.object_ref),
  state: String(row.state) as ConversationAttachmentRecord['state'],
  uploaded_by: String(row.uploaded_by),
  created_at: iso(row.created_at),
  materialized_at: row.materialized_at === null || row.materialized_at === undefined ? null : iso(row.materialized_at),
});

/** The conversation is only visible to its creator; a foreign conversation answers `conversation_not_found`. */
async function requireOwnedConversation(q: Queryable, tenant: string, conversationId: string, actorId: string): Promise<void> {
  const row = (await q.query('SELECT created_by FROM conversations WHERE tenant_id=$1 AND id=$2', [tenant, conversationId])).rows[0];
  if (!row || String(row.created_by) !== actorId) throw new DomainError('conversation_not_found');
}

const attachmentKey = (tenant: string, conversationId: string, attachmentId: string): string =>
  `${tenant}/conversations/${conversationId}/attachments/${attachmentId}`;

const digestOf = (bytes: Uint8Array): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/**
 * Creates the upload intent. Nothing is stored yet: the row stays `uploading` until the binary PUT is
 * verified against the declared size and digest, so a failed PUT can never look like a usable attachment.
 */
export async function createConversationAttachmentIntent(
  db: Database,
  actor: AttachmentActor,
  conversationId: string,
  input: { name: string; content_type?: string | null; byte_length: number; digest: string },
): Promise<{ attachment: ConversationAttachmentRecord; upload_url: string }> {
  await requireOwnedConversation(db, actor.tenant, conversationId, actor.id);
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  requireRule(name.length > 0 && name.length <= 500, 'attachment_name_invalid');
  requireRule(
    Number.isSafeInteger(input.byte_length) && input.byte_length >= 0 && input.byte_length <= MAX_CONVERSATION_ATTACHMENT_BYTES,
    'attachment_size_invalid',
  );
  requireRule(typeof input.digest === 'string' && SHA256_DIGEST.test(input.digest), 'attachment_digest_invalid');

  const attachmentId = id();
  const inserted = (
    await db.query(
      `INSERT INTO conversation_attachments(tenant_id,id,conversation_id,name,content_type,byte_length,digest,state,uploaded_by,object_ref)
       VALUES($1,$2,$3,$4,$5,$6,$7,'uploading',$8,NULL) RETURNING *`,
      [actor.tenant, attachmentId, conversationId, name, input.content_type ?? null, input.byte_length, input.digest.toLowerCase(), actor.id],
    )
  ).rows[0]!;
  return {
    attachment: recordOf(inserted),
    upload_url: `/v1/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}/content`,
  };
}

/**
 * Stores the uploaded bytes and moves the row to `staged` only when the size and SHA-256 both match the
 * declaration. Re-uploading identical bytes is idempotent; different bytes are a conflict.
 */
export async function uploadConversationAttachmentBytes(
  db: Database,
  objects: { put(key: string, bytes: Uint8Array): Promise<VerifiedObjectRef> },
  actor: AttachmentActor,
  conversationId: string,
  attachmentId: string,
  bytes: Uint8Array,
): Promise<{ attachment: ConversationAttachmentRecord }> {
  await requireOwnedConversation(db, actor.tenant, conversationId, actor.id);
  const row = (
    await db.query('SELECT * FROM conversation_attachments WHERE tenant_id=$1 AND conversation_id=$2 AND id=$3', [
      actor.tenant,
      conversationId,
      attachmentId,
    ])
  ).rows[0];
  if (!row) throw new DomainError('attachment_not_found');

  const state = String(row.state);
  if (state === 'staged') {
    requireRule(String(row.digest ?? '').toLowerCase() === digestOf(bytes), 'attachment_digest_mismatch');
    return { attachment: recordOf(row) };
  }
  requireRule(state === 'uploading', 'attachment_not_found');
  requireRule(bytes.byteLength === Number(row.byte_length), 'attachment_size_mismatch');
  requireRule(String(row.digest).toLowerCase() === digestOf(bytes), 'attachment_digest_mismatch');

  const ref = await objects.put(attachmentKey(actor.tenant, conversationId, attachmentId), bytes);
  const updated = (
    await db.query(
      `UPDATE conversation_attachments
       SET state='staged', object_ref=$4::jsonb, byte_length=$5, digest=$6
       WHERE tenant_id=$1 AND conversation_id=$2 AND id=$3 AND state='uploading' RETURNING *`,
      [actor.tenant, conversationId, attachmentId, JSON.stringify(ref), bytes.byteLength, digestOf(bytes)],
    )
  ).rows[0];
  requireRule(updated, 'attachment_not_found');
  return { attachment: recordOf(updated!) };
}

/** Removes a staging row that was never materialized; bound/materialized evidence is immutable. */
export async function deleteConversationAttachment(
  db: Database,
  actor: AttachmentActor,
  conversationId: string,
  attachmentId: string,
): Promise<{ deleted: true; attachment_id: string }> {
  await requireOwnedConversation(db, actor.tenant, conversationId, actor.id);
  const deleted = await db.query(
    "DELETE FROM conversation_attachments WHERE tenant_id=$1 AND conversation_id=$2 AND id=$3 AND state IN ('uploading','staged')",
    [actor.tenant, conversationId, attachmentId],
  );
  if (!deleted.rowCount) throw new DomainError('attachment_not_found');
  return { deleted: true, attachment_id: attachmentId };
}

/**
 * Binds this turn's staged attachments to the message that just landed. Runs inside the message
 * transaction so a message and its attachments can never be committed apart.
 */
export async function bindAttachmentsToMessageInTx(
  c: PoolClient,
  actor: AttachmentActor,
  conversationId: string,
  messageId: string,
  attachmentIds: readonly string[],
): Promise<ConversationAttachmentRecord[]> {
  requireRule(attachmentIds.length <= MAX_CONVERSATION_ATTACHMENTS_PER_MESSAGE, 'attachment_count_exceeded');
  const uniqueIds = [...new Set(attachmentIds.map(String))];
  if (uniqueIds.length === 0) return [];
  await requireOwnedConversation(c, actor.tenant, conversationId, actor.id);

  const rows = (
    await c.query(
      'SELECT * FROM conversation_attachments WHERE tenant_id=$1 AND conversation_id=$2 AND id=ANY($3::text[]) ORDER BY created_at ASC FOR UPDATE',
      [actor.tenant, conversationId, uniqueIds],
    )
  ).rows;
  requireRule(rows.length === uniqueIds.length, 'attachment_not_found');
  const byId = new Map(rows.map(row => [String(row.id), row]));
  for (const attachmentId of uniqueIds) {
    const row = byId.get(attachmentId)!;
    requireRule(String(row.state) === 'staged', 'attachment_not_staged');
    requireRule(row.message_id === null || row.message_id === undefined || String(row.message_id) === messageId, 'attachment_already_bound');
  }

  const bound: ConversationAttachmentRecord[] = [];
  for (const attachmentId of uniqueIds) {
    const updated = (
      await c.query(
        `UPDATE conversation_attachments SET message_id=$4
         WHERE tenant_id=$1 AND conversation_id=$2 AND id=$3 AND state='staged' RETURNING *`,
        [actor.tenant, conversationId, attachmentId, messageId],
      )
    ).rows[0];
    requireRule(updated, 'attachment_not_staged');
    bound.push(recordOf(updated!));
  }
  return bound;
}

/**
 * The terminal boundary of this conversation: the later of the last ended handoff and the last accepted
 * decision. Attachments staged after it belong to the still-open request chain and may be imported.
 */
const BOUNDARY_CTE = `WITH boundary AS (
  SELECT GREATEST(
    (SELECT max(ended_at) FROM conversation_handoffs WHERE tenant_id=$1 AND conversation_id=$2 AND state='ended'),
    (SELECT max(updated_at) FROM decisions WHERE tenant_id=$1 AND conversation_id=$2 AND status='accepted')
  ) AS boundary_at
)`;

async function listStagedSinceBoundary(
  db: Database,
  actor: AttachmentActor,
  conversationId: string,
  mode: 'pending' | 'bound',
): Promise<ConversationAttachmentRecord[]> {
  await requireOwnedConversation(db, actor.tenant, conversationId, actor.id);
  const boundFilter = mode === 'bound' ? 'a.message_id IS NOT NULL' : '(a.message_id IS NULL OR m.handoff_id IS NULL)';
  const rows = (
    await db.query(
      `${BOUNDARY_CTE}
       SELECT a.* FROM conversation_attachments a
       CROSS JOIN boundary b
       LEFT JOIN conversation_messages m ON m.tenant_id=a.tenant_id AND m.id=a.message_id
       WHERE a.tenant_id=$1 AND a.conversation_id=$2 AND a.state='staged'
         AND (b.boundary_at IS NULL OR a.created_at > b.boundary_at)
         AND ${boundFilter}
       ORDER BY a.created_at ASC`,
      [actor.tenant, conversationId],
    )
  ).rows;
  return rows.map(recordOf);
}

/** Uploads staged in this request window that a new/attached project may import (bound or still unbound). */
export async function listPendingConversationAttachments(
  db: Database,
  actor: AttachmentActor,
  conversationId: string,
): Promise<ConversationAttachmentRecord[]> {
  return listStagedSinceBoundary(db, actor, conversationId, 'pending');
}

/** Only the attachments already bound to a Superagent message of this window, for the decision card. */
export async function listDecisionWindowAttachments(
  db: Database,
  actor: AttachmentActor,
  conversationId: string,
): Promise<ConversationAttachmentRecord[]> {
  return listStagedSinceBoundary(db, actor, conversationId, 'bound');
}

function safeInputFileName(name: string): string {
  // Mirrors the VFS `sanitizeFileName`, so the `inputs/<name>` we report is the file that was written.
  const base = name.trim().replace(/[\\/]+/g, '_').replace(/^\.+/, '');
  const cleaned = base.replace(/[^\p{L}\p{N}._ -]+/gu, '_').trim();
  return cleaned.slice(0, 120) || 'attachment.bin';
}

function uniqueInputNames(names: readonly string[]): string[] {
  const used = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    let candidate = safeInputFileName(raw);
    if (used.has(candidate)) {
      const dot = candidate.lastIndexOf('.');
      const stem = dot > 0 ? candidate.slice(0, dot) : candidate;
      const ext = dot > 0 ? candidate.slice(dot) : '';
      let index = 2;
      while (used.has(`${stem}-${index}${ext}`)) index++;
      candidate = `${stem}-${index}${ext}`;
    }
    used.add(candidate);
    out.push(candidate);
  }
  return out;
}

const assetIntentIdOf = (attachmentId: string): string =>
  `catt-${attachmentId}`.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 80) || `catt-${id()}`;

interface MaterializedAttachment {
  attachment_id: string;
  name: string;
  vfs_path: string;
  asset_id: string;
}

/**
 * Copies staged conversation attachments into the project VFS `inputs/` and registers each one as a
 * verified project asset (the same `RegisterAsset` path a member upload takes), then marks the staging
 * rows `materialized` so they can never be imported into a second project.
 */
export async function materializeConversationAttachmentsToProject(
  service: HarnessService,
  actor: Actor,
  projectId: string,
  attachments: readonly ConversationAttachmentRecord[],
  options: { decisionId?: string | null } = {},
): Promise<{ materialized: MaterializedAttachment[] }> {
  const a = auditOf(actor);
  const fullActor: Actor = { ...actor, projects: ['*'] };
  const candidates = attachments.filter(
    (attachment): attachment is ConversationAttachmentRecord & { object_ref: VerifiedObjectRef } =>
      attachment.tenant_id === a.tenant && attachment.state === 'staged' && Boolean(attachment.object_ref?.key),
  );
  if (candidates.length === 0) return { materialized: [] };

  const fileNames = uniqueInputNames(candidates.map(attachment => attachment.name));
  const files: { attachment: (typeof candidates)[number]; safeName: string; bytes: Uint8Array; ref: VerifiedObjectRef }[] = [];
  for (const [index, attachment] of candidates.entries()) {
    const ref = attachment.object_ref;
    const bytes = await service.objects.get(ref);
    requireRule(
      bytes.byteLength === ref.byte_length && digestOf(bytes) === String(ref.digest).toLowerCase(),
      'attachment_integrity_mismatch',
    );
    files.push({ attachment, safeName: fileNames[index]!, bytes, ref });
  }

  // One new VFS revision carries every imported file, so the Leader sees a single consistent baseline.
  await service.vfs.materializeProjectInputs({
    tenantId: a.tenant,
    projectId,
    attachments: files.map(file => ({ name: file.safeName, bytes: file.bytes })),
  });

  const materialized: MaterializedAttachment[] = [];
  for (const file of files) {
    const assetId = assetIntentIdOf(file.attachment.id);
    const declaredDigest = digestOf(file.bytes);
    const intent = await createAssetIntent(service.db, a, {
      id: assetId,
      projectId,
      name: file.safeName,
      declaredBytes: file.bytes.byteLength,
      declaredSha256: declaredDigest,
      contentType: file.attachment.content_type,
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    requireRule(String(intent.state) !== 'rejected', 'attachment_asset_rejected');
    // A replayed intent may have expired: the bytes are already verified, so refreshing the window is safe.
    if (String(intent.state) === 'expired') {
      await service.db.query("UPDATE asset_intents SET state='pending', expires_at=clock_timestamp()+interval '1 hour' WHERE tenant_id=$1 AND id=$2", [
        a.tenant,
        assetId,
      ]);
    }

    let transfer = (await transferForIntent(service.db, a.tenant, assetId)) ?? (await beginTransfer(service.db, a, { intentId: assetId }));
    const transferId = String(transfer.id);
    const objectKey = objectRefOf(transfer.object_ref)?.key;
    requireRule(typeof objectKey === 'string', 'object_ref_missing');
    if (String(transfer.state) === 'uploading') {
      const stored = await service.objects.put(String(objectKey), file.bytes);
      await completeTransfer(service.db, a, {
        transferId,
        byteLength: stored.byte_length,
        sha256: stored.digest,
        objectVersion: stored.object_version,
      });
      const verified = await verifyTransfer(
        service.db,
        { measure: async () => ({ digest: declaredDigest, byte_length: file.bytes.byteLength }) },
        a,
        transferId,
      );
      requireRule(verified.state === 'verified', 'attachment_asset_verification_failed');
      transfer = (await readAssetTransfer(service.db, a.tenant, transferId)) ?? transfer;
    }
    requireRule(
      ['verified', 'registration_pending', 'registered'].includes(String(transfer.state)),
      'attachment_asset_verification_failed',
    );

    const registerCmd = await service.submit(
      fullActor,
      projectId,
      {
        kind: 'RegisterAsset',
        payload: {
          asset_id: assetId,
          name: file.safeName,
          version: 'v1',
          validation: 'V1',
          verified: true,
          object_ref: String(objectKey),
          asset_transfer_id: transferId,
        },
      },
      `conversation-attachment-asset:${projectId}:${file.attachment.id}`,
    );
    await awaitCommandSettled(service, a.tenant, String(registerCmd.id), 'attachment-materialize').catch(() => {});

    await service.db.query(
      `UPDATE conversation_attachments
       SET state='materialized', project_id=$4, decision_id=COALESCE($5, decision_id),
           materialized_at=clock_timestamp()
       WHERE tenant_id=$1 AND conversation_id=$2 AND id=$3 AND state='staged'`,
      [file.attachment.tenant_id, file.attachment.conversation_id, file.attachment.id, projectId, options.decisionId ?? null],
    );

    materialized.push({
      attachment_id: file.attachment.id,
      name: file.safeName,
      vfs_path: `inputs/${file.safeName}`,
      asset_id: assetId,
    });
  }
  return { materialized };
}

/**
 * Hourly sweep: abandoned uploads and stale staging rows are retired so they can never be imported.
 * Materialized evidence and bound files of the current request window are left alone.
 */
export async function expireStaleConversationAttachments(db: Database): Promise<number> {
  const result = await db.query(
    `UPDATE conversation_attachments SET state='expired'
     WHERE (state='uploading' AND created_at < clock_timestamp() - interval '24 hours')
        OR (state='staged' AND message_id IS NULL AND created_at < clock_timestamp() - interval '24 hours')
        OR (state='staged' AND created_at < clock_timestamp() - interval '7 days')`,
  );
  return result.rowCount ?? 0;
}

export const conversationAttachmentObjectKey = attachmentKey;