import { afterEach, beforeEach, expect, test } from 'vitest';
import { buildHarnessApp } from '../app.js';
import { createHarnessFixture } from '../testing.js';

/**
 * WBS-6.4 member surface, real PG + Fastify inject: idempotent hire, stable refusal codes for
 * retirement, keyset pagination and 404 (never 403) for out-of-scope teams.
 */
let f: Awaited<ReturnType<typeof createHarnessFixture>>, app: ReturnType<typeof buildHarnessApp>, foreign: ReturnType<typeof buildHarnessApp>;
const headers = { authorization: 'Bearer internal' };
const actor = { tenant: 'tenant', id: 'user' };
const call = (url: string, target = app) => target.inject({ method: 'GET', url, headers });
const post = (url: string, payload: Record<string, unknown>, target = app) => target.inject({ method: 'POST', url, headers, payload });
beforeEach(async () => {
  f = await createHarnessFixture();
  app = buildHarnessApp(f.service, { internal: { kind: 'api', tenant: f.actor.tenant, id: 'api' } });
  foreign = buildHarnessApp(f.service, { internal: { kind: 'api', tenant: 'other-tenant', id: 'api' } });
});
afterEach(async () => { await app.close(); await foreign.close(); await f.close(); });

async function occupy(memberId: string, workitem: string): Promise<string> {
  const bindingId = `binding-${workitem}`;
  await f.db.query("INSERT INTO bindings(tenant_id,id,generation,member_id,project_id,workitem_id,work_revision,role,state,actor_id,correlation_id) VALUES($1,$2,1,$3,$4,$5,1,'member','active','u','r')",
    [f.actor.tenant, bindingId, memberId, f.projectId, workitem]);
  return bindingId;
}

test('M-01 hire is idempotent per key: one row, replay returns the same member id', async () => {
  const url = `/internal/teams/${f.team.teamId}/members`;
  const body = { actor, idempotency_key: 'hire-http-1', parent_member_id: f.team.memberId };
  const first = await post(url, body);
  expect(first.statusCode, first.body).toBe(201);
  expect(first.json()).toMatchObject({ idempotent_replay: false, member: { role: 'member', lifecycle: 'active', parent_member_id: f.team.memberId, occupied: false, occupancy: null } });
  const replay = await post(url, body);
  expect(replay.statusCode).toBe(200);
  expect(replay.json().idempotent_replay).toBe(true);
  expect(replay.json().member.id).toBe(first.json().member.id);
  expect((await f.db.query('SELECT count(*)::int AS n FROM members WHERE tenant_id=$1 AND hire_request_id=$2', [f.actor.tenant, 'hire-http-1'])).rows[0]?.n).toBe(1);
  const second = await f.service.repo.createTeam(f.a, 'Second team');
  expect((await post(`/internal/teams/${second.teamId}/members`, body)).statusCode).toBe(409);
  expect((await post(`/internal/teams/${second.teamId}/members`, body)).json()).toMatchObject({ error: 'hire_request_conflict' });
});

test('M-02 retirement is refused with stable codes while occupied or for the fixed leader', async () => {
  const url = `/internal/members/${f.team.memberId}/lifecycle`;
  const bindingId = await occupy(f.team.memberId, 'work-1');
  const list = await call(`/internal/teams/${f.team.teamId}/members`);
  const occupied = (list.json().items as { id: string; occupied: boolean; occupancy: { binding_id: string; workitem_id: string } | null }[]).find(item => item.id === f.team.memberId);
  expect(occupied?.occupied).toBe(true);
  expect(occupied?.occupancy).toMatchObject({ binding_id: bindingId, workitem_id: 'work-1' });

  const refused = await post(url, { actor, action: 'retire', reason: 'cleanup' });
  expect(refused.statusCode).toBe(409);
  expect(refused.json()).toMatchObject({ error: 'member_occupied', details: { open_bindings: 1, fixed_leader: false } });

  const leader = await post(`/internal/members/${f.team.leaderId}/lifecycle`, { actor, action: 'retire', reason: 'cleanup' });
  expect(leader.statusCode).toBe(409);
  expect(leader.json()).toMatchObject({ error: 'leader_cannot_retire', details: { fixed_leader: true } });

  await f.db.query("UPDATE bindings SET state='released' WHERE tenant_id=$1 AND id=$2", [f.actor.tenant, bindingId]);
  const retired = await post(url, { actor, action: 'retire', reason: 'cleanup', idempotency_key: 'retire-1' });
  expect(retired.statusCode, retired.body).toBe(200);
  expect(retired.json()).toMatchObject({ action: 'retire', changed: true, member: { lifecycle: 'retired', lifecycle_reason: 'cleanup' } });
  const replay = await post(url, { actor, action: 'retire', reason: 'cleanup', idempotency_key: 'retire-1' });
  expect(replay.json()).toMatchObject({ changed: false, idempotent_replay: true });
  expect((await post(url, { actor, action: 'suspend' })).json()).toMatchObject({ error: 'member_lifecycle_transition' });
  expect((await f.db.query('SELECT kind FROM member_lifecycle_events WHERE tenant_id=$1 AND member_id=$2 ORDER BY created_at', [f.actor.tenant, f.team.memberId])).rows.map(row => row.kind)).toEqual(['retired']);
});

test('M-03 member list paginates by keyset and hides out-of-scope or foreign teams behind 404', async () => {
  const url = `/internal/teams/${f.team.teamId}/members`;
  for (const key of ['hire-page-1', 'hire-page-2', 'hire-page-3']) expect((await post(url, { actor, idempotency_key: key })).statusCode).toBe(201);
  const first = await call(`${url}?limit=2`);
  expect(first.statusCode).toBe(200);
  expect(first.json().items).toHaveLength(2);
  const cursor = first.json().next_cursor as string;
  expect(cursor).toBeTruthy();
  const second = await call(`${url}?limit=2&cursor=${encodeURIComponent(cursor)}`);
  const third = await call(`${url}?limit=2&cursor=${encodeURIComponent(second.json().next_cursor ?? '')}`);
  const ids = [...first.json().items, ...second.json().items, ...third.json().items].map((item: { id: string }) => item.id);
  expect(new Set(ids).size).toBe(5);
  expect(third.json().next_cursor).toBeNull();
  expect((await call(`${url}?limit=2&cursor=not-a-cursor`)).statusCode).toBe(400);
  expect((await call(`${url}?limit=2&cursor=not-a-cursor`)).json()).toMatchObject({ error: 'invalid_cursor' });

  const unknown = await call('/internal/teams/no-such-team/members');
  expect(unknown.statusCode).toBe(404);
  expect(unknown.json()).toMatchObject({ error: 'team_not_found' });
  // The public layer passes the caller's project scope; a team without a visible project is a 404.
  expect((await call(`${url}?projects=not-my-project`)).statusCode).toBe(404);
  expect((await call(`${url}?projects=${f.projectId}`)).statusCode).toBe(200);
  // Another tenant sees nothing and learns nothing.
  const foreignReply = await call(url, foreign);
  expect(foreignReply.statusCode).toBe(404);
  expect(foreignReply.json()).toMatchObject({ error: 'team_not_found' });
  // A delegated actor from another tenant is refused outright; a matching tenant simply has no such team.
  expect((await post(url, { actor, idempotency_key: 'x' }, foreign)).statusCode).toBe(403);
  expect((await post(url, { actor, idempotency_key: 'x' }, foreign)).json()).toMatchObject({ error: 'tenant_forbidden' });
  expect((await post(url, { actor: { tenant: 'other-tenant', id: 'intruder' }, idempotency_key: 'x' }, foreign)).statusCode).toBe(404);
});