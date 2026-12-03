import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { DomainError, type MemoryContent, type MemoryScope, type MemoryValidation } from '@harness/domain';
import type { Audit, Database, DbRow } from '@harness/db';
import { decodeCursor, encodeCursor, teamScope, type MemberPrincipalResolver } from '../members/surface.js';

/**
 * WBS-6.4 experience surface: the version chain behind `members.memory_head` and one version's
 * verification evidence.
 *
 * ACL runs *before* retrieval, not after:
 * - the owner's team must be inside the caller's project scope, otherwise 404 (existence never leaks);
 * - `member`-scoped versions only appear when the caller names itself as that member (`as_member_id`);
 *   `team`-scoped versions additionally require the reader to be an active member of the same team;
 * - retired owners are invisible, matching `memoryReadable`;
 * - `sources` is a source allow-list: an entry whose source is not declared is dropped before the
 *   response is assembled and is never counted or summarised (no `filtered_sources`, no totals).
 */
export interface MemoryEntryView { readonly source: string; readonly text: string }
export interface MemoryVersionView {
  readonly memory_id: string; readonly member_id: string; readonly scope: MemoryScope; readonly state: MemoryValidation;
  readonly supersedes: string | null; readonly superseded: boolean; readonly is_head: boolean;
  readonly validated_by: string | null; readonly validated_at: string | null; readonly source_attempt_id: string | null;
  readonly task: string | null; readonly tags: readonly string[]; readonly project_id: string | null;
  readonly conclusion: string; readonly limitations: readonly string[]; readonly confidence: number | null;
  readonly evidence: readonly string[]; readonly method: string | null;
  readonly entries: readonly MemoryEntryView[];
  readonly created_at: string; readonly actor_id: string;
}
export interface MemoryDetailView extends MemoryVersionView {
  readonly root_id: string; readonly team_id: string; readonly owner_lifecycle: string;
  readonly evidence_attempts: readonly { attempt_id: string; member_id: string; phase: string }[];
}

const MEMORY_SELECT = `SELECT e.*, e.created_at::text AS created_cursor, m.team_id AS owner_team_id, m.lifecycle AS owner_lifecycle,
  m.memory_head AS owner_memory_head,
  EXISTS(SELECT 1 FROM memory_entries s WHERE s.tenant_id=e.tenant_id AND s.supersedes=e.id) AS superseded
  FROM memory_entries e JOIN members m ON m.tenant_id=e.tenant_id AND m.id=e.member_id`;

const content = (row: DbRow): MemoryContent => row.data as MemoryContent;
const iso = (value: unknown): string => new Date(typeof value === 'number' ? value : String(value)).toISOString();

/** Entries are filtered against the caller's source allow-list; unreadable entries are dropped outright. */
const readableEntries = (row: DbRow, sources: readonly string[]): MemoryEntryView[] =>
  (content(row).entries ?? []).filter(entry => sources.includes(entry.source)).map(entry => ({ source: entry.source, text: entry.text }));

const versionView = (row: DbRow, sources: readonly string[]): MemoryVersionView => {
  const data = content(row);
  return {
    memory_id: String(row.id), member_id: String(row.member_id), scope: row.scope as MemoryScope, state: row.validation as MemoryValidation,
    supersedes: (row.supersedes as string | null) ?? null, superseded: row.superseded === true,
    is_head: String(row.owner_memory_head ?? '') === String(row.id),
    validated_by: (row.validated_by as string | null) ?? null,
    validated_at: row.validated_at ? iso(row.validated_at) : null,
    source_attempt_id: (row.source_attempt_id as string | null) ?? null,
    task: data.task ?? null, tags: data.tags ?? [], project_id: data.projectId ?? null,
    conclusion: data.conclusion ?? '', limitations: data.limitations ?? [], confidence: data.confidence ?? null,
    evidence: data.evidence ?? [], method: data.method ?? null,
    entries: readableEntries(row, sources),
    created_at: iso(row.created_at), actor_id: String(row.actor_id),
  };
};

interface Reader { readonly memberId: string; readonly teamId: string }
/**
 * Resolves the reader for scope ACL. Without `as_member_id` the caller is a human viewer and only
 * team-scoped versions are visible; a reader that is unknown, retired or outside the owner's team
 * yields no visible rows at all.
 */
async function resolveReader(db: Database, tenant: string, ownerTeam: string, asMemberId?: string | null): Promise<Reader | null> {
  if (!asMemberId) return null;
  const row = (await db.query('SELECT team_id,lifecycle FROM members WHERE tenant_id=$1 AND id=$2', [tenant, asMemberId])).rows[0];
  if (!row || String(row.lifecycle) !== 'active' || String(row.team_id) !== ownerTeam) return null;
  return { memberId: asMemberId, teamId: ownerTeam };
}
const aclSql = (reader: Reader | null, ownerTeam: string): { sql: string; params: (string | null)[] } => reader
  ? { sql: "(e.scope='team' AND m.team_id=$4) OR (e.scope='member' AND e.member_id=$5)", params: [reader.teamId, reader.memberId] }
  : { sql: "(e.scope='team' AND m.team_id=$4) AND $5::text IS NULL", params: [ownerTeam, null] };

export interface MemoryQuery { scope?: MemoryScope | null; states?: readonly string[]; sources: readonly string[]; asMemberId?: string | null; limit?: number; cursor?: string | null; teamIds?: readonly string[] | null }
export interface MemoryPage { readonly member_id: string; readonly team_id: string; readonly items: MemoryVersionView[]; readonly next_cursor: string | null }

export async function listMemberMemory(db: Database, tenant: string, memberId: string, query: MemoryQuery): Promise<MemoryPage> {
  const owner = (await db.query('SELECT team_id,lifecycle FROM members WHERE tenant_id=$1 AND id=$2', [tenant, memberId])).rows[0];
  // Out-of-scope, foreign and retired owners are indistinguishable from a missing member.
  if (!owner || String(owner.lifecycle) === 'retired') throw new DomainError('member_not_found');
  const ownerTeam = String(owner.team_id);
  if (query.teamIds && !query.teamIds.includes(ownerTeam)) throw new DomainError('member_not_found');
  const reader = await resolveReader(db, tenant, ownerTeam, query.asMemberId);
  if (query.asMemberId && !reader) throw new DomainError('member_not_found');
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 100);
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
  const acl = aclSql(reader, ownerTeam);
  const states = (query.states ?? []).filter(Boolean);
  const rows = (await db.query(
    `${MEMORY_SELECT} WHERE e.tenant_id=$1 AND e.member_id=$2 AND m.lifecycle<>'retired'
       AND (${acl.sql})
       AND ($3::text[] IS NULL OR e.validation=ANY($3::text[]))
       AND ($6::text IS NULL OR (e.created_at,e.id)>($6::text::timestamptz,$7::text))
       AND ($8::text IS NULL OR e.scope=$8::text)
     ORDER BY e.created_at,e.id LIMIT ${limit + 1}`,
    [tenant, memberId, states.length ? states : null, ...acl.params, cursor?.at ?? null, cursor?.id ?? null, query.scope ?? null],
  )).rows;
  const hasMore = rows.length > limit;
  const last = rows[limit - 1];
  return {
    member_id: memberId, team_id: ownerTeam,
    items: rows.slice(0, limit).map(row => versionView(row, query.sources)),
    next_cursor: hasMore && last ? encodeCursor(last.created_cursor, String(last.id)) : null,
  };
}

async function rootId(db: Database, tenant: string, memoryId: string): Promise<string> {
  const rows = (await db.query(`WITH RECURSIVE chain AS (
    SELECT id, supersedes FROM memory_entries WHERE tenant_id=$1 AND id=$2
    UNION ALL SELECT e.id, e.supersedes FROM memory_entries e JOIN chain ON e.tenant_id=$1 AND e.id=chain.supersedes)
    SELECT id FROM chain WHERE supersedes IS NULL LIMIT 1`, [tenant, memoryId])).rows;
  return String(rows[0]?.id ?? memoryId);
}

export async function readMemory(db: Database, tenant: string, memoryId: string, query: Omit<MemoryQuery, 'limit' | 'cursor' | 'states'>): Promise<MemoryDetailView> {
  const row = (await db.query(`${MEMORY_SELECT} WHERE e.tenant_id=$1 AND e.id=$2`, [tenant, memoryId])).rows[0];
  if (!row || String(row.owner_lifecycle) === 'retired') throw new DomainError('memory_not_found');
  const ownerTeam = String(row.owner_team_id);
  if (query.teamIds && !query.teamIds.includes(ownerTeam)) throw new DomainError('memory_not_found');
  const reader = await resolveReader(db, tenant, ownerTeam, query.asMemberId);
  if (query.asMemberId && !reader) throw new DomainError('memory_not_found');
  // Scope ACL is re-evaluated on the single row: an unreadable version is reported as missing.
  const readable = reader
    ? String(row.scope) === 'team' ? String(row.owner_team_id) === reader.teamId : String(row.member_id) === reader.memberId
    : String(row.scope) === 'team';
  if (!readable) throw new DomainError('memory_not_found');
  const data = content(row);
  const evidence = data.evidence ?? [];
  const attempts = evidence.length === 0 ? [] : (await db.query(
    `SELECT a.id, b.member_id, a.phase FROM attempts a
     JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
     WHERE a.tenant_id=$1 AND a.id=ANY($2) ORDER BY a.created_at,a.id`, [tenant, evidence],
  )).rows.map(attempt => ({ attempt_id: String(attempt.id), member_id: String(attempt.member_id), phase: String(attempt.phase) }));
  return {
    ...versionView(row, query.sources),
    root_id: await rootId(db, tenant, memoryId), team_id: ownerTeam,
    owner_lifecycle: String(row.owner_lifecycle), evidence_attempts: attempts,
  };
}

const STATUS: Readonly<Record<string, number>> = {
  member_not_found: 404, memory_not_found: 404, invalid_cursor: 400, invalid_request: 400, tenant_forbidden: 403,
};
const statusFor = (code: string): number => STATUS[code] ?? (/not_found|missing/.test(code) ? 404 : /^invalid_|_invalid$|_required$/.test(code) ? 400 : 409);
const fail = (reply: FastifyReply, error: unknown): FastifyReply | never => {
  if (error instanceof ZodError) return reply.code(400).send({ error: 'invalid_request', message: 'request validation failed', details: { issues: error.issues.map(issue => ({ path: issue.path, message: issue.message })) } });
  if (error instanceof DomainError) return reply.code(statusFor(error.code)).send({ error: error.code, message: error.message });
  throw error;
};

const memberParams = z.object({ memberId: z.string().min(1).max(200) }).strict();
const memoryParams = z.object({ memoryId: z.string().min(1).max(200) }).strict();
const sources = z.string().max(4000).optional();
const listQuery = z.object({
  scope: z.enum(['member', 'team']).optional(),
  state: z.string().max(500).optional(),
  sources, as_member_id: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(500).optional(), projects: z.string().max(8000).optional(),
}).strict();
const detailQuery = z.object({ sources, as_member_id: z.string().min(1).max(200).optional(), projects: z.string().max(8000).optional() }).strict();
const sourceList = (raw?: string): string[] => (raw ?? '').split(',').map(value => value.trim()).filter(Boolean).slice(0, 100);
const stateList = (raw?: string): string[] => (raw ?? '').split(',').map(value => value.trim()).filter(Boolean);

/** Registers `/internal/members/:memberId/memory` and `/internal/memory/:memoryId`. */
export function registerMemorySurfaces(app: FastifyInstance, db: Database, resolve: MemberPrincipalResolver): void {
  app.register(async scope => {
    scope.get('/internal/members/:memberId/memory', async (request, reply) => {
      try {
        const principal: Audit = resolve(request);
        const { memberId } = memberParams.parse(request.params);
        const query = listQuery.parse(request.query);
        const teamIds = await teamScope(db, principal.tenant, query.projects);
        const page = await listMemberMemory(db, principal.tenant, memberId, {
          scope: query.scope ?? null, states: stateList(query.state), sources: sourceList(query.sources),
          asMemberId: query.as_member_id ?? null, limit: query.limit, cursor: query.cursor ?? null, teamIds,
        });
        return page;
      } catch (error) { return fail(reply, error); }
    });

    scope.get('/internal/memory/:memoryId', async (request, reply) => {
      try {
        const principal = resolve(request);
        const { memoryId } = memoryParams.parse(request.params);
        const query = detailQuery.parse(request.query);
        const teamIds = await teamScope(db, principal.tenant, query.projects);
        return await readMemory(db, principal.tenant, memoryId, {
          sources: sourceList(query.sources), asMemberId: query.as_member_id ?? null, teamIds,
        });
      } catch (error) { return fail(reply, error); }
    });
  });
}