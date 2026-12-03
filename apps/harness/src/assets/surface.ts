import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z, ZodError } from 'zod';
import { DomainError, requireRule } from '@harness/domain';
import type { Audit, Database, DbRow } from '@harness/db';
import { decodeCursor, encodeCursor, type MemberPrincipalResolver } from '../members/surface.js';

/**
 * WBS-6.4 asset query surface.
 *
 * A logical asset is `COALESCE(intent.asset_id, intent.id)`; every transfer that was begun for one of
 * its intents is a version of it (`asset_transfers.version`, `supersedes`). Lists and details only
 * expose what the verifier wrote (`digest`/`byte_length`/`verified_at`); declared values are shown
 * until then and are never labelled as verified.
 *
 * Download never hands out an object key: it mints a one-time, short-lived ticket that resolves to the
 * verified bytes only. Unverified or rejected versions answer 409 instead of a path, so a caller can
 * never fetch bytes that the verifier has not accepted.
 */
export interface AssetVersionView {
  readonly version: number; readonly transfer_id: string; readonly intent_id: string; readonly name: string;
  readonly bytes: number; readonly sha256: string; readonly state: string; readonly verified: boolean;
  readonly verified_at: string | null; readonly supersedes: string | null; readonly reject_reason: string | null;
  readonly content_type: string | null; readonly workitem_id: string | null; readonly created_at: string;
}
export interface AssetView {
  readonly asset_id: string; readonly project_id: string; readonly name: string; readonly bytes: number;
  readonly sha256: string; readonly state: string; readonly verified: boolean; readonly version: number;
  readonly verified_at: string | null; readonly workitem_id: string | null; readonly transfer_id: string;
  readonly intent_id: string; readonly created_at: string;
}
export interface AssetDetailView extends AssetView { readonly versions: readonly AssetVersionView[] }

const iso = (value: unknown): string => new Date(typeof value === 'number' ? value : String(value)).toISOString();
const num = (value: unknown): number => Number(value ?? 0);

/** Latest version per logical asset; `rn=1` is the row a list shows. */
const LATEST = `WITH latest AS (
  SELECT COALESCE(i.asset_id,i.id) AS asset_id, i.id AS intent_id, i.project_id, i.workitem_id,
    COALESCE(t.content_type,i.content_type) AS content_type, i.declared_name AS name,
    COALESCE(t.byte_length,i.declared_bytes) AS bytes, COALESCE(t.digest,i.declared_sha256) AS sha256,
    t.id AS transfer_id, t.state, t.verified_at, t.version, t.created_at, t.created_at::text AS created_cursor,
    row_number() OVER (PARTITION BY COALESCE(i.asset_id,i.id) ORDER BY t.version DESC,t.created_at DESC) AS rn
  FROM asset_intents i JOIN asset_transfers t ON t.tenant_id=i.tenant_id AND t.intent_id=i.id
  WHERE i.tenant_id=$1 AND i.project_id=$2)`;

const isVerifiedTransferState = (state: unknown): boolean =>
  ['verified', 'registration_pending', 'registered'].includes(String(state));

const view = (row: DbRow): AssetView => ({
  asset_id: String(row.asset_id), project_id: String(row.project_id), name: String(row.name), bytes: num(row.bytes),
  sha256: String(row.sha256), state: String(row.state), verified: isVerifiedTransferState(row.state),
  version: num(row.version), verified_at: row.verified_at ? iso(row.verified_at) : null,
  workitem_id: (row.workitem_id as string | null) ?? null, transfer_id: String(row.transfer_id),
  intent_id: String(row.intent_id), created_at: iso(row.created_at),
});
const versionView = (row: DbRow): AssetVersionView => ({
  version: num(row.version), transfer_id: String(row.transfer_id), intent_id: String(row.intent_id),
  name: String(row.name), bytes: num(row.bytes), sha256: String(row.sha256), state: String(row.state),
  verified: isVerifiedTransferState(row.state), verified_at: row.verified_at ? iso(row.verified_at) : null,
  supersedes: (row.supersedes as string | null) ?? null, reject_reason: (row.reject_reason as string | null) ?? null,
  content_type: (row.content_type as string | null) ?? null, workitem_id: (row.workitem_id as string | null) ?? null,
  created_at: iso(row.created_at),
});

/**
 * Out-of-scope projects are indistinguishable from unknown ones: both are 404 project_not_found.
 * `projects` is the caller's project allow-list (`*`/absent = the whole tenant), and the project must
 * still be projected for this tenant, so a foreign tenant cannot probe by listing an empty page.
 */
async function requireProject(db: Database, tenant: string, projectId: string, projects?: string | null): Promise<void> {
  const allowed = (projects ?? '').split(',').map(value => value.trim()).filter(Boolean);
  if (allowed.length > 0 && !allowed.includes('*') && !allowed.includes(projectId)) throw new DomainError('project_not_found');
  const projected = (await db.query('SELECT 1 FROM project_projections WHERE tenant_id=$1 AND id=$2 LIMIT 1', [tenant, projectId])).rowCount;
  if (!projected) throw new DomainError('project_not_found');
}

export interface AssetQuery { limit?: number; cursor?: string | null }
export interface AssetPage { readonly project_id: string; readonly items: AssetView[]; readonly next_cursor: string | null }

export async function listProjectAssets(db: Database, tenant: string, projectId: string, query: AssetQuery): Promise<AssetPage> {
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 100);
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
  const rows = (await db.query(
    `${LATEST} SELECT * FROM latest WHERE rn=1
       AND ($3::text IS NULL OR (created_at,asset_id)>($3::text::timestamptz,$4::text))
     ORDER BY created_at,asset_id LIMIT ${limit + 1}`,
    [tenant, projectId, cursor?.at ?? null, cursor?.id ?? null],
  )).rows;
  const hasMore = rows.length > limit;
  const last = rows[limit - 1];
  return {
    project_id: projectId, items: rows.slice(0, limit).map(view),
    next_cursor: hasMore && last ? encodeCursor(last.created_cursor, String(last.asset_id)) : null,
  };
}

export async function readProjectAsset(db: Database, tenant: string, projectId: string, assetId: string): Promise<AssetDetailView> {
  const latest = (await db.query(`${LATEST} SELECT * FROM latest WHERE rn=1 AND asset_id=$3`, [tenant, projectId, assetId])).rows[0];
  if (!latest) throw new DomainError('asset_not_found');
  // Version history: the whole supersedes chain that shares this logical asset id.
  const versions = (await db.query(
    `SELECT COALESCE(i.asset_id,i.id) AS asset_id, i.id AS intent_id, i.workitem_id, COALESCE(t.content_type,i.content_type) AS content_type,
       i.declared_name AS name, COALESCE(t.byte_length,i.declared_bytes) AS bytes, COALESCE(t.digest,i.declared_sha256) AS sha256,
       t.id AS transfer_id, t.state, t.verified_at, t.version, t.supersedes, t.reject_reason, t.created_at
     FROM asset_intents i JOIN asset_transfers t ON t.tenant_id=i.tenant_id AND t.intent_id=i.id
     WHERE i.tenant_id=$1 AND i.project_id=$2 AND COALESCE(i.asset_id,i.id)=$3
     ORDER BY t.version,t.created_at,t.id`, [tenant, projectId, assetId],
  )).rows;
  return { ...view(latest), versions: versions.map(versionView) };
}

/** Object identity after verification: every field is known, so a reader can verify the bytes it returns. */
export interface VerifiedObjectRef { readonly key: string; readonly digest: string; readonly byte_length: number; readonly object_version: string }
export interface DownloadTicket {
  readonly token: string; readonly tenant: string; readonly project_id: string; readonly asset_id: string;
  readonly version: number; readonly object: VerifiedObjectRef; readonly expires_at: number; readonly expires_at_iso: string;
}
/**
 * In-process, single-use ticket registry. Tickets are deliberately not persisted: they live as long as
 * one download attempt and are bounded by a TTL, so a leaked path is useless almost immediately.
 */
export class DownloadTickets {
  private readonly tickets = new Map<string, DownloadTicket & { used: boolean }>();
  constructor(readonly ttlMs = 60_000) {}
  issue(ticket: Omit<DownloadTicket, 'token' | 'expires_at' | 'expires_at_iso'>): DownloadTicket {
    this.prune();
    const token = randomUUID();
    const expiresAt = Date.now() + this.ttlMs;
    const issued: DownloadTicket = { ...ticket, token, expires_at: expiresAt, expires_at_iso: new Date(expiresAt).toISOString() };
    this.tickets.set(token, { ...issued, used: false });
    return issued;
  }
  /** Redeeming deletes the ticket, so a second use sees nothing rather than a stale path. */
  redeem(token: string): DownloadTicket {
    const ticket = this.tickets.get(token);
    if (!ticket || ticket.used) throw new DomainError('download_not_found');
    this.tickets.delete(token);
    if (ticket.expires_at <= Date.now()) throw new DomainError('download_expired');
    return ticket;
  }
  private prune(): void {
    const now = Date.now();
    for (const [token, ticket] of this.tickets) if (ticket.expires_at <= now) this.tickets.delete(token);
  }
}

export async function createDownloadTicket(db: Database, tickets: DownloadTickets, tenant: string, projectId: string,
  assetId: string, input: { version?: number | null }): Promise<DownloadTicket> {
  const row = (await db.query(
    `SELECT t.id AS transfer_id, t.version, t.state, t.object_ref
     FROM asset_intents i JOIN asset_transfers t ON t.tenant_id=i.tenant_id AND t.intent_id=i.id
     WHERE i.tenant_id=$1 AND i.project_id=$2 AND COALESCE(i.asset_id,i.id)=$3
       AND ($4::int IS NULL OR t.version=$4::int)`,
    [tenant, projectId, assetId, input.version ?? null],
  )).rows;
  if (row.length === 0) {
    // Distinguish "no such asset" from "no such version of an existing asset" without leaking either across projects.
    const exists = (await db.query(
      `SELECT 1 FROM asset_intents i JOIN asset_transfers t ON t.tenant_id=i.tenant_id AND t.intent_id=i.id
       WHERE i.tenant_id=$1 AND i.project_id=$2 AND COALESCE(i.asset_id,i.id)=$3 LIMIT 1`, [tenant, projectId, assetId],
    )).rowCount;
    throw new DomainError(exists ? 'asset_version_not_found' : 'asset_not_found');
  }
  // A version that is not verified never yields a path; the newest verified version is the default.
  const verified = row.filter(candidate => isVerifiedTransferState(candidate.state) && candidate.object_ref);
  const chosen = verified.sort((left, right) => num(right.version) - num(left.version))[0];
  if (!chosen) throw new DomainError('asset_not_verified');
  const ref = chosen.object_ref as VerifiedObjectRef | null;
  requireRule(typeof ref?.key === 'string' && typeof ref.digest === 'string' && typeof ref.object_version === 'string' && typeof ref.byte_length === 'number', 'object_ref_missing');
  return tickets.issue({
    tenant, project_id: projectId, asset_id: assetId, version: num(chosen.version),
    object: { key: ref.key, digest: ref.digest, byte_length: ref.byte_length, object_version: ref.object_version },
  });
}

const STATUS: Readonly<Record<string, number>> = {
  project_not_found: 404, asset_not_found: 404, asset_version_not_found: 404, download_not_found: 404,
  asset_not_verified: 409, download_expired: 410, download_unavailable: 503, invalid_cursor: 400, invalid_request: 400, tenant_forbidden: 403,
};
const statusFor = (code: string): number => STATUS[code] ?? (/not_found|missing/.test(code) ? 404 : /^invalid_|_invalid$|_required$/.test(code) ? 400 : 409);
const fail = (reply: FastifyReply, error: unknown): FastifyReply | never => {
  if (error instanceof ZodError) return reply.code(400).send({ error: 'invalid_request', message: 'request validation failed', details: { issues: error.issues.map(issue => ({ path: issue.path, message: issue.message })) } });
  if (error instanceof DomainError) return reply.code(statusFor(error.code)).send({ error: error.code, message: error.message });
  throw error;
};
const projectParams = z.object({ projectId: z.string().min(1).max(200) }).strict();
const assetParams = projectParams.extend({ assetId: z.string().min(1).max(200) }).strict();
const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), cursor: z.string().min(1).max(500).optional(), projects: z.string().max(8000).optional() }).strict();
const shownQuery = z.object({ projects: z.string().max(8000).optional() }).strict();
const downloadQuery = shownQuery.extend({ version: z.coerce.number().int().min(1).optional() }).strict();
const ticketParams = z.object({ token: z.string().uuid() }).strict();

/** Registers the project asset surfaces plus the one-time download ticket route. */
export function registerAssetSurfaces(app: FastifyInstance, db: Database, resolve: MemberPrincipalResolver,
  options: { tickets?: DownloadTickets; readObject?: (ref: VerifiedObjectRef) => Promise<Uint8Array> } = {}): void {
  const tickets = options.tickets ?? new DownloadTickets();
  const readObject = options.readObject;
  app.register(async scope => {
    scope.get('/internal/projects/:projectId/assets', async (request, reply) => {
      try {
        const principal: Audit = resolve(request);
        const { projectId } = projectParams.parse(request.params);
        const query = listQuery.parse(request.query);
        await requireProject(db, principal.tenant, projectId, query.projects);
        return await listProjectAssets(db, principal.tenant, projectId, { limit: query.limit, cursor: query.cursor ?? null });
      } catch (error) { return fail(reply, error); }
    });
    scope.get('/internal/projects/:projectId/assets/:assetId', async (request, reply) => {
      try {
        const principal = resolve(request);
        const { projectId, assetId } = assetParams.parse(request.params);
        const query = shownQuery.parse(request.query);
        await requireProject(db, principal.tenant, projectId, query.projects);
        return await readProjectAsset(db, principal.tenant, projectId, assetId);
      } catch (error) { return fail(reply, error); }
    });
    scope.get('/internal/projects/:projectId/assets/:assetId/download', async (request, reply) => {
      try {
        const principal = resolve(request);
        const { projectId, assetId } = assetParams.parse(request.params);
        const query = downloadQuery.parse(request.query);
        await requireProject(db, principal.tenant, projectId, query.projects);
        const ticket = await createDownloadTicket(db, tickets, principal.tenant, projectId, assetId, { version: query.version ?? null });
        return {
          asset_id: ticket.asset_id, version: ticket.version, sha256: ticket.object.digest, bytes: ticket.object.byte_length,
          path: `/internal/downloads/${ticket.token}`, expires_at: ticket.expires_at_iso, one_time: true,
        };
      } catch (error) { return fail(reply, error); }
    });
    /**
     * The returned path is consumed here: the ticket is deleted before the bytes are read, so a replay
     * fails even while the first response is still streaming.
     */
    scope.get('/internal/downloads/:token', async (request, reply) => {
      try {
        const { token } = ticketParams.parse(request.params);
        const ticket = tickets.redeem(token);
        if (!readObject) throw new DomainError('download_unavailable');
        const bytes = await readObject(ticket.object);
        return reply
          .header('content-type', 'application/octet-stream')
          .header('content-length', String(bytes.byteLength))
          .header('x-asset-sha256', String(ticket.object.digest ?? ''))
          .header('x-asset-version', String(ticket.version))
          .send(Buffer.from(bytes));
      } catch (error) { return fail(reply, error); }
    });
  });
}