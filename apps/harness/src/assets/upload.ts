import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { DomainError, requireRule } from '@harness/domain';
import { id, type Audit, type Database, type DbRow } from '@harness/db';
import {
  assertSafeObjectKey, beginTransfer, completeTransfer, createAssetIntent, readAssetIntent, transferForIntent, verifyTransfer,
  type AssetByteReader, type AssetObjectRef, type AssetVerification,
} from '../../../../packages/db/src/assets.js';
import { MAX_UPLOAD_PART_BYTES, type ByteSource } from '../../../../packages/adapters/src/objects.js';

/**
 * Direct upload entry point (WBS-3.5) and V1 verification trigger (WBS-3.6).
 *
 * Bytes never pass through the API process: the harness streams each request body straight to disk,
 * caps a single request at `maxPartBytes` (64 MB by default) and the total object at the intent's
 * declared size. Object keys are generated from server-side identifiers only.
 */
export interface ChunkStore extends AssetByteReader {
  writeStream(key: string, source: ByteSource, maxBytes?: number): Promise<{ key: string; digest: string; byte_length: number; object_version: string }>;
  stagePart(session: string, index: number, source: ByteSource, maxBytes?: number): Promise<{ index: number; byte_length: number }>;
  stagedParts(session: string): Promise<{ index: number; path: string; byte_length: number }[]>;
  finalizeStaged(session: string, key: string, maxBytes?: number): Promise<{ key: string; digest: string; byte_length: number; object_version: string }>;
  abortStaged(session: string): Promise<void>;
}
export interface AssetUploadOptions { maxPartBytes?: number; maxAssetBytes?: number; intentTtlMs?: number; validationLevel?: string }
export interface IntendedUpload {
  intentId?: string | undefined; projectId: string; workitemId?: string | null | undefined; name: string;
  declaredBytes: number; declaredSha256: string; contentType?: string | null | undefined; assetId?: string | null | undefined;
  expiresInMs?: number | undefined;
}

const objectRefOf = (row: DbRow): AssetObjectRef => {
  const ref = row.object_ref as AssetObjectRef | null;
  requireRule(ref && typeof ref.key === 'string', 'object_ref_missing');
  return ref;
};

export class AssetUploadService {
  readonly maxPartBytes: number;
  readonly maxAssetBytes: number;
  readonly intentTtlMs: number;
  readonly validationLevel: string;
  constructor(readonly db: Database, readonly store: ChunkStore, options: AssetUploadOptions = {}) {
    this.maxPartBytes = options.maxPartBytes ?? MAX_UPLOAD_PART_BYTES;
    this.maxAssetBytes = options.maxAssetBytes ?? 1024 * 1024 * 1024;
    this.intentTtlMs = options.intentTtlMs ?? 15 * 60 * 1000;
    this.validationLevel = options.validationLevel ?? 'V1';
    requireRule(Number.isSafeInteger(this.maxPartBytes) && this.maxPartBytes > 0, 'asset_size_limit_invalid');
    requireRule(Number.isSafeInteger(this.maxAssetBytes) && this.maxAssetBytes > 0, 'asset_size_limit_invalid');
  }
  private streaming(): void {
    requireRule(typeof this.store.stagePart === 'function' && typeof this.store.writeStream === 'function' && typeof this.store.finalizeStaged === 'function', 'asset_streaming_unavailable');
  }
  async createIntent(a: Audit, input: IntendedUpload): Promise<DbRow> {
    requireRule(Number.isSafeInteger(input.declaredBytes) && input.declaredBytes >= 0, 'asset_declared_bytes_invalid');
    requireRule(input.declaredBytes <= this.maxAssetBytes, 'asset_size_limit_exceeded');
    return createAssetIntent(this.db, a, {
      id: input.intentId, projectId: input.projectId, workitemId: input.workitemId ?? null, attemptedBy: a.actor,
      name: input.name, declaredBytes: input.declaredBytes, declaredSha256: input.declaredSha256,
      assetId: input.assetId ?? null, contentType: input.contentType ?? null,
      expiresAt: Date.now() + Math.min(input.expiresInMs ?? this.intentTtlMs, this.intentTtlMs),
    });
  }
  async begin(a: Audit, input: { intentId: string; supersedes?: string | null | undefined }): Promise<DbRow> {
    const intent = await readAssetIntent(this.db, a.tenant, input.intentId);
    if (!intent) throw new DomainError('asset_intent_not_found');
    requireRule(Number(intent.declared_bytes) <= this.maxAssetBytes, 'asset_size_limit_exceeded');
    this.streaming();
    return beginTransfer(this.db, a, input);
  }
  private async uploading(tenant: string, intentId: string): Promise<DbRow> {
    this.streaming();
    const intent = await readAssetIntent(this.db, tenant, intentId);
    if (!intent) throw new DomainError('asset_intent_not_found');
    if (new Date(String(intent.expires_at)).getTime() <= Date.now()) throw new DomainError('asset_intent_expired');
    const transfer = await transferForIntent(this.db, tenant, intentId);
    requireRule(transfer, 'asset_transfer_not_started');
    requireRule(String(transfer.state) === 'uploading', 'asset_transfer_not_uploading');
    return transfer;
  }
  /** Staged chunk: index and session are validated, each request is capped independently. */
  async putChunk(a: Audit, input: { intentId: string; index: number; body: ByteSource }): Promise<{ index: number; byte_length: number }> {
    const transfer = await this.uploading(a.tenant, input.intentId);
    const cap = Math.min(this.maxPartBytes, Number(transfer.expected_bytes));
    return this.store.stagePart(input.intentId, input.index, input.body, cap);
  }
  /** Single-request upload: only allowed when the whole object fits the per-request ceiling. */
  async putWhole(a: Audit, input: { intentId: string; body: ByteSource }): Promise<DbRow> {
    const transfer = await this.uploading(a.tenant, input.intentId);
    const declared = Number(transfer.expected_bytes);
    requireRule(declared <= this.maxPartBytes, 'asset_single_request_too_large');
    const ref = await this.store.writeStream(assertSafeObjectKey(objectRefOf(transfer).key), input.body, Math.min(this.maxPartBytes, declared));
    return completeTransfer(this.db, a, { transferId: String(transfer.id), byteLength: ref.byte_length, sha256: ref.digest, objectVersion: ref.object_version });
  }
  /** Assembles staged parts, then records `uploaded_unverified`; short or corrupt bytes are caught by verify. */
  async complete(a: Audit, input: { intentId: string }): Promise<{ transfer: DbRow; ref: { digest: string; byte_length: number } }> {
    const transfer = await this.uploading(a.tenant, input.intentId);
    const declared = Number(transfer.expected_bytes);
    const staged = await this.store.stagedParts(input.intentId);
    requireRule(staged.length > 0, 'object_parts_missing');
    const total = staged.reduce((sum, part) => sum + part.byte_length, 0);
    requireRule(total <= declared, 'object_size_limit_exceeded');
    const ref = await this.store.finalizeStaged(input.intentId, assertSafeObjectKey(objectRefOf(transfer).key), declared);
    // Concurrent completions race on the transfer row: exactly one moves it out of `uploading`.
    const completed = await completeTransfer(this.db, a, { transferId: String(transfer.id), byteLength: ref.byte_length, sha256: ref.digest, objectVersion: ref.object_version });
    return { transfer: completed, ref: { digest: ref.digest, byte_length: ref.byte_length } };
  }
  async verify(a: Audit, transferId: string): Promise<AssetVerification> {
    this.streaming();
    return verifyTransfer(this.db, this.store, a, transferId, { validationLevel: this.validationLevel });
  }
  async abort(a: Audit, input: { intentId: string }): Promise<void> {
    this.streaming();
    await this.store.abortStaged(input.intentId);
  }
}

export type AssetPrincipalResolver = (request: FastifyRequest) => Audit;
const params = <T>(fields: unknown, schema: z.ZodType<T>): T => schema.parse(fields);
const intentParams = z.object({ intentId: z.string().min(1).max(80) }).strict();
const chunkParams = z.object({ intentId: z.string().min(1).max(80), index: z.string().min(1).max(8) }).strict();
const transferParams = z.object({ transferId: z.string().min(1).max(80) }).strict();
const createIntentBody = z.object({
  project_id: z.string().min(1).max(200), workitem_id: z.string().min(1).max(200).nullish(),
  name: z.string().min(1).max(500), declared_bytes: z.number().int().nonnegative(),
  declared_sha256: z.string().max(200), content_type: z.string().min(1).max(300).nullish(),
  asset_id: z.string().min(1).max(200).nullish(), intent_id: z.string().min(1).max(80).optional(),
  expires_in_ms: z.number().int().positive().optional(),
}).strict();
const beginBody = z.object({ supersedes: z.string().min(1).max(200).nullish() }).strict().optional();
const chunkIndexOf = (raw: string): number => {
  // `../`, `-1`, `1.5`, `1e3` and out-of-range indices are rejected before any filesystem call.
  requireRule(/^\d{1,4}$/.test(raw), 'object_part_index_invalid');
  const index = Number(raw);
  requireRule(Number.isSafeInteger(index) && index >= 0 && index < 10000, 'object_part_index_invalid');
  return index;
};
const statusFor = (error: DomainError): number => /size_limit|too_large/.test(error.code) ? 413
  : /not_found|missing/.test(error.code) ? 404
  : /^invalid_|_invalid$|traversal|_required$|_unavailable$/.test(error.code) ? 400
  : 409;
const fail = (reply: FastifyReply, error: unknown): FastifyReply | never => {
  if (error instanceof ZodError) return reply.code(400).send({ error: 'invalid_request', issues: error.issues.map(issue => ({ path: issue.path, message: issue.message })) });
  if (error instanceof DomainError) return reply.code(statusFor(error)).send({ error: error.code });
  throw error;
};
const transferView = (row: DbRow) => ({
  transfer_id: String(row.id), intent_id: row.intent_id, project_id: String(row.project_id),
  object_ref: row.object_ref, state: String(row.state), version: Number(row.version ?? 1),
  supersedes: row.supersedes ?? null, expected_bytes: Number(row.expected_bytes ?? 0), expected_sha256: row.expected_sha256 ?? null,
  byte_length: row.byte_length === null || row.byte_length === undefined ? null : Number(row.byte_length),
  digest: row.digest ?? null, verified_at: row.verified_at ?? null, reject_reason: row.reject_reason ?? null,
  validation_level: (row.data as { validation_level?: string } | null)?.validation_level ?? null,
});

/**
 * Registers the internal upload/verification routes. `resolve` maps an authenticated internal caller to
 * an audit context; the routes never accept a tenant/actor from the body.
 */
export function registerAssetRoutes(app: FastifyInstance, service: AssetUploadService, resolve: AssetPrincipalResolver): void {
  app.register(async scope => {
    // Raw passthrough: the body is a stream, so nothing is buffered in API memory.
    scope.addContentTypeParser('application/octet-stream', (_request, payload, done) => { done(null, payload); });
    scope.post('/internal/assets/intents', async (request, reply) => {
      try {
        const body = createIntentBody.parse(request.body);
        const intent = await service.createIntent(resolve(request), {
          intentId: body.intent_id, projectId: body.project_id, workitemId: body.workitem_id ?? null, name: body.name,
          declaredBytes: body.declared_bytes, declaredSha256: body.declared_sha256, contentType: body.content_type ?? null,
          assetId: body.asset_id ?? null, expiresInMs: body.expires_in_ms,
        });
        return reply.code(201).send({ intent_id: String(intent.id), state: String(intent.state), project_id: String(intent.project_id), declared_bytes: Number(intent.declared_bytes), declared_sha256: String(intent.declared_sha256), expires_at: intent.expires_at });
      } catch (error) { return fail(reply, error); }
    });
    scope.post('/internal/assets/intents/:intentId/transfer', async (request, reply) => {
      try {
        const { intentId } = params(request.params, intentParams);
        const body = beginBody.parse(request.body ?? {}) ?? {};
        const transfer = await service.begin(resolve(request), { intentId: String(intentId), supersedes: body.supersedes ?? null });
        return reply.code(201).send({ ...transferView(transfer), upload_url: `/internal/assets/${String(transfer.intent_id)}/chunks`, complete_url: `/internal/assets/${String(transfer.intent_id)}/complete` });
      } catch (error) { return fail(reply, error); }
    });
    scope.put('/internal/assets/:intentId/chunks/:index', async (request, reply) => {
      try {
        const { intentId, index } = params(request.params, chunkParams);
        const part = await service.putChunk(resolve(request), { intentId: String(intentId), index: chunkIndexOf(String(index)), body: request.body as ByteSource });
        return reply.code(202).send(part);
      } catch (error) { return fail(reply, error); }
    });
    scope.post('/internal/assets/:intentId/complete', async (request, reply) => {
      try {
        const { intentId } = params(request.params, intentParams);
        const { transfer } = await service.complete(resolve(request), { intentId: String(intentId) });
        reply.header('location', `/internal/assets/transfers/${String(transfer.id)}`);
        return reply.code(201).send({ transfer_id: String(transfer.id), state: String(transfer.state), byte_length: Number(transfer.byte_length), digest: String(transfer.digest), status_url: `/internal/assets/transfers/${String(transfer.id)}` });
      } catch (error) { return fail(reply, error); }
    });
    scope.put('/internal/assets/:intentId', async (request, reply) => {
      try {
        const { intentId } = params(request.params, intentParams);
        const transfer = await service.putWhole(resolve(request), { intentId: String(intentId), body: request.body as ByteSource });
        return reply.code(201).send({ transfer_id: String(transfer.id), state: String(transfer.state), byte_length: Number(transfer.byte_length), digest: String(transfer.digest), status_url: `/internal/assets/transfers/${String(transfer.id)}` });
      } catch (error) { return fail(reply, error); }
    });
    scope.post('/internal/assets/transfers/:transferId/verify', async (request, reply) => {
      try {
        const { transferId } = params(request.params, transferParams);
        const verified = await service.verify(resolve(request), String(transferId));
        return reply.code(verified.state === 'verified' ? 200 : 409).send({
          transfer_id: String(verified.transfer.id), intent_id: verified.transfer.intent_id, state: String(verified.transfer.state),
          intent_state: String(verified.intent.state), reason: verified.reason,
          verification: { digest: verified.transfer.digest ? String(verified.transfer.digest) : null, byte_length: verified.transfer.byte_length === null ? null : Number(verified.transfer.byte_length), verified_at: verified.transfer.verified_at ?? null },
        });
      } catch (error) { return fail(reply, error); }
    });
  });
}
export const assetAudit = (tenant: string, actor: string): Audit => ({ tenant, actor, correlation: id() });