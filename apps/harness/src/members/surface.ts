import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { DomainError, requireRule } from '@harness/domain';
import type { Audit, Database, DbRow } from '@harness/db';
import { archiveTeam, hireMember, retireMember, suspendMember } from './lifecycle.js';

/**
 * WBS-6.4 member query + lifecycle surface.
 *
 * Read side: one row per member with its current occupancy (the non-released binding) and the last
 * sign of activity, so the team page never needs three round trips. Write side reuses the lifecycle
 * ledger (`hireMember`/`suspendMember`/`retireMember`); this file only adds the HTTP contract:
 * idempotent hire, stable refusal codes and the `{error,message,details}` envelope.
 */
export type MemberPrincipalResolver = (request: FastifyRequest) => Audit;

export interface MemberOccupancy {
  readonly binding_id: string; readonly project_id: string; readonly workitem_id: string;
  readonly state: string; readonly generation: number;
}
export interface MemberView {
  readonly id: string; readonly team_id: string; readonly role: string; readonly lifecycle: string;
  readonly parent_member_id: string | null; readonly memory_head: string | null;
  readonly hired_at: string; readonly lifecycle_reason: string | null;
  readonly occupied: boolean; readonly occupancy: MemberOccupancy | null;
  readonly last_activity_at: string;
}
export interface MemberPage { readonly items: MemberView[]; readonly next_cursor: string | null }

const MEMBER_SELECT = `SELECT m.*, m.created_at::text AS created_cursor,
  b.id AS occupancy_binding_id, b.project_id AS occupancy_project_id, b.workitem_id AS occupancy_workitem_id,
  b.state AS occupancy_state, b.generation AS occupancy_generation,
  (SELECT max(e.created_at) FROM member_lifecycle_events e WHERE e.tenant_id=m.tenant_id AND e.member_id=m.id) AS last_lifecycle_at,
  (SELECT max(a.created_at) FROM attempts a
     JOIN bindings bb ON bb.tenant_id=a.tenant_id AND bb.id=a.binding_id AND bb.generation=a.binding_generation
     WHERE bb.tenant_id=m.tenant_id AND bb.member_id=m.id) AS last_attempt_at
  FROM members m
  LEFT JOIN LATERAL (SELECT id,project_id,workitem_id,state,generation FROM bindings
    WHERE tenant_id=m.tenant_id AND member_id=m.id AND state<>'released' ORDER BY created_at DESC LIMIT 1) b ON TRUE`;

const iso = (value: unknown): string => new Date(typeof value === 'number' ? value : String(value)).toISOString();
const lastActivity = (row: DbRow): string => {
  const candidates = [row.last_lifecycle_at, row.last_attempt_at, row.created_at]
    .filter(value => value !== null && value !== undefined)
    .map(value => new Date(String(value)).getTime())
    .filter(value => Number.isFinite(value));
  return iso(Math.max(...candidates));
};
export const memberView = (row: DbRow): MemberView => {
  const bindingId = row.occupancy_binding_id === null || row.occupancy_binding_id === undefined ? null : String(row.occupancy_binding_id);
  return {
    id: String(row.id), team_id: String(row.team_id), role: String(row.role), lifecycle: String(row.lifecycle),
    parent_member_id: (row.parent_member_id as string | null) ?? null,
    memory_head: (row.memory_head as string | null) ?? null,
    hired_at: iso(row.created_at), lifecycle_reason: (row.lifecycle_reason as string | null) ?? null,
    occupied: bindingId !== null,
    occupancy: bindingId === null ? null : {
      binding_id: bindingId, project_id: String(row.occupancy_project_id), workitem_id: String(row.occupancy_workitem_id),
      state: String(row.occupancy_state), generation: Number(row.occupancy_generation),
    },
    last_activity_at: lastActivity(row),
  };
};

// The cursor keeps PostgreSQL's own timestamp text: ISO milliseconds would drop the microsecond
// digits and make a keyset page repeat the previous page when several rows share the same millisecond.
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)?$/;
export const encodeCursor = (at: unknown, id: string): string =>
  Buffer.from(JSON.stringify([String(at), id]), 'utf8').toString('base64url');
export function decodeCursor(raw: string): { at: string; id: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
  } catch {
    throw new DomainError('invalid_cursor');
  }
  requireRule(Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string' && CURSOR_TIME.test(parsed[0]) && parsed[1].length > 0, 'invalid_cursor');
  return { at: parsed[0] as string, id: parsed[1] as string };
}

/**
 * Team ids the caller may see. `projects` is the public layer's project scope: `*` (or an omitted
 * value, used by internal callers) means unrestricted, anything else resolves through the project
 * projections. An unresolvable team is reported as `team_not_found` — never as a permission error,
 * so existence does not leak.
 */
export async function teamScope(db: Database, tenant: string, projects?: string | null): Promise<string[] | null> {
  if (projects === undefined || projects === null || projects === '' || projects === '*') return null;
  const ids = projects.split(',').map(value => value.trim()).filter(Boolean).slice(0, 100);
  if (ids.length === 0) return [];
  const rows = (await db.query('SELECT DISTINCT team_id FROM project_projections WHERE tenant_id=$1 AND id=ANY($2)', [tenant, ids])).rows;
  return rows.map(row => String(row.team_id));
}

export async function readMember(db: Database, tenant: string, memberId: string): Promise<MemberView> {
  const row = (await db.query(`${MEMBER_SELECT} WHERE m.tenant_id=$1 AND m.id=$2`, [tenant, memberId])).rows[0];
  if (!row) throw new DomainError('member_not_found');
  return memberView(row);
}

/** Keyset pagination on `(created_at, id)`: stable across concurrent hires, no offset drift. */
export async function listTeamMembers(db: Database, tenant: string, teamId: string, options: { limit?: number; cursor?: string | null; teamIds?: readonly string[] | null } = {}): Promise<MemberPage> {
  if (options.teamIds && !options.teamIds.includes(teamId)) throw new DomainError('team_not_found');
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
  const cursor = options.cursor ? decodeCursor(options.cursor) : null;
  const team = (await db.query('SELECT id FROM teams WHERE tenant_id=$1 AND id=$2', [tenant, teamId])).rows[0];
  if (!team) throw new DomainError('team_not_found');
  const rows = (await db.query(
    `${MEMBER_SELECT} WHERE m.tenant_id=$1 AND m.team_id=$2
       AND ($3::timestamptz IS NULL OR (m.created_at,m.id)>($3::timestamptz,$4::text))
     ORDER BY m.created_at,m.id LIMIT ${limit + 1}`,
    [tenant, teamId, cursor?.at ?? null, cursor?.id ?? null],
  )).rows;
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit).map(memberView);
  const last = rows[limit - 1];
  return { items, next_cursor: hasMore && last ? encodeCursor(last.created_cursor, String(last.id)) : null };
}

const STATUS: Readonly<Record<string, number>> = {
  team_not_found: 404, member_not_found: 404,
  member_occupied: 409, team_occupied: 409, leader_cannot_retire: 409, member_already_retired: 409, member_lifecycle_transition: 409,
  hire_request_conflict: 409, team_not_active: 409, member_retired: 409, member_not_active: 409,
  invalid_cursor: 400, invalid_request: 400, hire_request_required: 400, tenant_forbidden: 403,
};
const statusFor = (code: string): number => STATUS[code] ?? (/not_found|missing/.test(code) ? 404
  : /conflict|occupied|transition|already/.test(code) ? 409
  : /^invalid_|_invalid$|_required$/.test(code) ? 400 : 409);
const fail = (reply: FastifyReply, error: unknown, details?: Record<string, unknown>): FastifyReply | never => {
  if (error instanceof ZodError) return reply.code(400).send({ error: 'invalid_request', message: 'request validation failed', details: { issues: error.issues.map(issue => ({ path: issue.path, message: issue.message })) } });
  if (error instanceof DomainError) return reply.code(statusFor(error.code)).send({ error: error.code, message: error.message, ...(details ? { details } : {}) });
  throw error;
};

const actorSchema = z.object({ tenant: z.string().min(1).max(200), id: z.string().min(1).max(300) }).strict();
const teamParams = z.object({ teamId: z.string().min(1).max(200) }).strict();
const memberParams = z.object({ memberId: z.string().min(1).max(200) }).strict();
const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(500).optional(),
  projects: z.string().max(8000).optional(),
}).strict();
const hireBody = z.object({
  actor: actorSchema, idempotency_key: z.string().min(1).max(200),
  member_id: z.string().min(1).max(200).optional(), parent_member_id: z.string().min(1).max(200).nullish(),
  projects: z.string().max(8000).optional(),
}).strict();
const lifecycleBody = z.object({
  actor: actorSchema, action: z.enum(['suspend', 'retire']), reason: z.string().min(1).max(2000).nullish(),
  idempotency_key: z.string().min(1).max(200).optional(), projects: z.string().max(8000).optional(),
}).strict();
const search = (params: Record<string, string | undefined>): string => {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => { if (value !== undefined) query.set(key, value); });
  const text = query.toString();
  return text ? `?${text}` : '';
};

/** Registers `/internal/teams/:teamId/members` and `/internal/members/:memberId/lifecycle`. */
export function registerMemberSurfaces(app: FastifyInstance, db: Database, resolve: MemberPrincipalResolver): void {
  app.register(async scope => {
    scope.get('/internal/teams/:teamId', async (request, reply) => {
      try {
        const principal = resolve(request);
        const { teamId } = teamParams.parse(request.params);
        const row = (
          await db.query('SELECT id, name, leader_id, lifecycle, revision, created_at FROM teams WHERE tenant_id=$1 AND id=$2', [
            principal.tenant,
            teamId,
          ])
        ).rows[0];
        if (!row) throw new DomainError('team_not_found');
        return {
          id: String(row.id),
          name: String(row.name),
          leader_id: String(row.leader_id),
          lifecycle: String(row.lifecycle),
          revision: Number(row.revision ?? 1),
          created_at: iso(row.created_at),
        };
      } catch (error) {
        return fail(reply, error);
      }
    });

    scope.post('/internal/teams/:teamId/archive', async (request, reply) => {
      const principal = resolve(request);
      const { teamId } = teamParams.parse(request.params);
      try {
        const body = z
          .object({
            actor: actorSchema.optional(),
            reason: z.string().max(2000).nullish(),
            idempotency_key: z.string().min(1).max(200).optional(),
          })
          .strict()
          .parse(request.body ?? {});
        if (body.actor) requireRule(body.actor.tenant === principal.tenant, 'tenant_forbidden');
        const auditCtx: Audit = {
          tenant: principal.tenant,
          actor: body.actor?.id ?? principal.actor,
          correlation: principal.correlation,
        };
        const res = await archiveTeam(db, auditCtx, { teamId, reason: body.reason ?? null });
        return reply.code(200).send({
          team: res.team,
          changed: res.changed,
          idempotent_replay: !res.changed,
        });
      } catch (error) {
        if (error instanceof DomainError && error.code === 'team_occupied') {
          const open = Number(
            (
              await db.query(
                `SELECT count(*)::int AS open FROM bindings b
                 JOIN members m ON m.tenant_id=b.tenant_id AND m.id=b.member_id
                 WHERE m.tenant_id=$1 AND m.team_id=$2 AND b.state<>'released'`,
                [principal.tenant, teamId],
              )
            ).rows[0]?.open ?? 0,
          );
          return fail(reply, error, { open_bindings: open });
        }
        return fail(reply, error);
      }
    });

    scope.get('/internal/teams/:teamId/members', async (request, reply) => {
      try {
        const principal = resolve(request);
        const { teamId } = teamParams.parse(request.params);
        const query = listQuery.parse(request.query);
        const teamIds = await teamScope(db, principal.tenant, query.projects);
        const page = await listTeamMembers(db, principal.tenant, teamId, { limit: query.limit, cursor: query.cursor ?? null, teamIds });
        const last = page.items.at(-1);
        return {
          team_id: teamId, items: page.items, next_cursor: page.next_cursor,
          // Links are relative to the harness surface; the public layer rewrites the prefix.
          ...(page.next_cursor && last ? { next: `/internal/teams/${encodeURIComponent(teamId)}/members${search({ limit: String(query.limit), cursor: page.next_cursor, ...(query.projects !== undefined ? { projects: query.projects } : {}) })}` } : {}),
        };
      } catch (error) { return fail(reply, error); }
    });

    scope.post('/internal/teams/:teamId/members', async (request, reply) => {
      try {
        const principal = resolve(request);
        const { teamId } = teamParams.parse(request.params);
        const body = hireBody.parse(request.body);
        requireRule(body.actor.tenant === principal.tenant, 'tenant_forbidden');
        const teamIds = await teamScope(db, principal.tenant, body.projects);
        if (teamIds && !teamIds.includes(teamId)) throw new DomainError('team_not_found');
        const hired = await hireMember(db, { tenant: principal.tenant, actor: body.actor.id, correlation: principal.correlation }, {
          teamId, requestId: body.idempotency_key,
          ...(body.member_id !== undefined ? { memberId: body.member_id } : {}),
          parentMemberId: body.parent_member_id ?? null,
        });
        const member = await readMember(db, principal.tenant, hired.member.id);
        return reply.code(hired.created ? 201 : 200).send({ member, idempotent_replay: !hired.created });
      } catch (error) { return fail(reply, error); }
    });

    scope.post('/internal/members/:memberId/lifecycle', async (request, reply) => {
      const principal = resolve(request);
      const { memberId } = memberParams.parse(request.params);
      try {
        const body = lifecycleBody.parse(request.body);
        requireRule(body.actor.tenant === principal.tenant, 'tenant_forbidden');
        const audit: Audit = { tenant: principal.tenant, actor: body.actor.id, correlation: principal.correlation };
        const change = {
          memberId,
          ...(body.idempotency_key !== undefined ? { requestId: body.idempotency_key } : {}),
          reason: body.reason ?? null,
        };
        const result = body.action === 'suspend' ? await suspendMember(db, audit, change) : await retireMember(db, audit, change);
        const member = await readMember(db, principal.tenant, result.member.id);
        return reply.code(200).send({ member, action: body.action, changed: result.changed, idempotent_replay: !result.changed });
      } catch (error) {
        // The refusal reason is part of the contract: a UI must be able to say "still occupying work".
        if (error instanceof DomainError && (error.code === 'member_occupied' || error.code === 'leader_cannot_retire')) {
          const open = Number((await db.query("SELECT count(*) AS open FROM bindings WHERE tenant_id=$1 AND member_id=$2 AND state<>'released'", [principal.tenant, memberId])).rows[0]?.open ?? 0);
          return fail(reply, error, { open_bindings: open, fixed_leader: error.code === 'leader_cannot_retire' });
        }
        return fail(reply, error);
      }
    });
  });
}