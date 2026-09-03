import { afterAll, beforeAll, expect, test } from 'vitest';
import { id } from '@harness/db';
import { Repository } from '../../../../packages/db/src/repository.js';
import { destroyTestDatabase, testDatabase } from '../../../../packages/db/src/testing.js';
import { hireMember, lifecycleEvents, retireMember, suspendMember } from './lifecycle.js';

const db = testDatabase(), repo = new Repository(db), a = { tenant: 't', actor: 'user', correlation: 'r' };
const project = { name: 'Test', lifecycle: 'active' as const, plan_digest: 'p1', plan_revision: 1, workitems: [], assets: [], risks: [], messages: [], acceptance: [] };
let team: Awaited<ReturnType<Repository['createTeam']>>, otherTeam: Awaited<ReturnType<Repository['createTeam']>>;
beforeAll(async () => {
  await db.migrate();
  team = await repo.createTeam(a, 'Team');
  otherTeam = await repo.createTeam(a, 'Other');
  await repo.observeProject(a, 'p', team.teamId, 1, project, { backend: 'fixture', workspace: 't', type: 'project', id: 'p' });
});
afterAll(async () => { await destroyTestDatabase(db); });
async function occupy(memberId: string, workitem: string): Promise<string> {
  const bindingId = id();
  await db.query("INSERT INTO bindings(tenant_id,id,generation,member_id,project_id,workitem_id,work_revision,role,state,actor_id,correlation_id) VALUES($1,$2,1,$3,'p',$4,1,'member','active','u','r')", [a.tenant, bindingId, memberId, workitem]);
  return bindingId;
}
const membersOf = async (teamId: string) => Number((await db.query('SELECT count(*) AS n FROM members WHERE tenant_id=$1 AND team_id=$2', [a.tenant, teamId])).rows[0]?.n ?? 0);

test('M-01 hire is idempotent per request: one member row, replay returns the same identity', async () => {
  const [first, second] = await Promise.all([
    hireMember(db, a, { teamId: team.teamId, requestId: 'hire-1' }),
    hireMember(db, a, { teamId: team.teamId, requestId: 'hire-1' }),
  ]);
  // Concurrent replays serialise on the request lock; exactly one insert wins.
  expect(second.member.id).toBe(first.member.id);
  expect([first.created, second.created].filter(Boolean)).toHaveLength(1);
  const replay = await hireMember(db, a, { teamId: team.teamId, requestId: 'hire-1' });
  expect(replay.created).toBe(false);
  expect(replay.member.id).toBe(first.member.id);
  expect(replay.member.lifecycle).toBe('active');
  expect(replay.member.hireRequestId).toBe('hire-1');
  expect((await db.query('SELECT * FROM members WHERE tenant_id=$1 AND hire_request_id=$2', [a.tenant, 'hire-1'])).rowCount).toBe(1);
  await expect(hireMember(db, a, { teamId: otherTeam.teamId, requestId: 'hire-1' })).rejects.toThrow('hire_request_conflict');
  expect(await membersOf(team.teamId)).toBe(3);
});

test('M-02 suspend is replay-safe and keeps rows and history', async () => {
  const hired = await hireMember(db, a, { teamId: team.teamId, requestId: 'hire-suspend' });
  await occupy(hired.member.id, 'suspend-work');
  const first = await suspendMember(db, a, { memberId: hired.member.id, requestId: 'suspend-1', reason: 'rotation' });
  expect(first.changed).toBe(true);
  expect(first.member.lifecycle).toBe('suspended');
  const replay = await suspendMember(db, a, { memberId: hired.member.id, requestId: 'suspend-1', reason: 'rotation' });
  expect(replay.changed).toBe(false);
  const repeated = await suspendMember(db, a, { memberId: hired.member.id, requestId: 'suspend-2' });
  expect(repeated.changed).toBe(false);
  const events = await lifecycleEvents(db, a.tenant, hired.member.id);
  expect(events.map(event => event.kind)).toEqual(['hired', 'suspended']);
  expect((await db.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, hired.member.id])).rowCount).toBe(1);
});

test('M-03 retirement is refused while a binding is open and never deletes history', async () => {
  const hired = await hireMember(db, a, { teamId: team.teamId, requestId: 'hire-retire' });
  const bindingId = await occupy(hired.member.id, 'retire-work');
  await expect(retireMember(db, a, { memberId: hired.member.id, requestId: 'retire-1', reason: 'cleanup' })).rejects.toThrow('member_occupied');
  expect((await db.query('SELECT lifecycle FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, hired.member.id])).rows[0]?.lifecycle).toBe('active');
  expect((await db.query('SELECT * FROM bindings WHERE tenant_id=$1 AND id=$2', [a.tenant, bindingId])).rowCount).toBe(1);
  await db.query("UPDATE bindings SET state='released',revision=revision+1 WHERE tenant_id=$1 AND id=$2", [a.tenant, bindingId]);
  const retired = await retireMember(db, a, { memberId: hired.member.id, requestId: 'retire-1', reason: 'cleanup' });
  expect(retired.changed).toBe(true);
  expect(retired.member.lifecycle).toBe('retired');
  const replay = await retireMember(db, a, { memberId: hired.member.id, requestId: 'retire-1', reason: 'cleanup' });
  expect(replay.changed).toBe(false);
  expect((await db.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, hired.member.id])).rowCount).toBe(1);
  expect((await lifecycleEvents(db, a.tenant, hired.member.id)).map(event => event.kind)).toEqual(['hired', 'retired']);
  // Retired is terminal in the domain and in the database.
  await expect(suspendMember(db, a, { memberId: hired.member.id })).rejects.toThrow('member_lifecycle_transition');
  await expect(db.query("UPDATE members SET lifecycle='active' WHERE tenant_id=$1 AND id=$2", [a.tenant, hired.member.id])).rejects.toMatchObject({ code: '23514' });
});

test('M-04 the fixed Leader cannot be retired', async () => {
  const before = await membersOf(team.teamId);
  await expect(retireMember(db, a, { memberId: team.leaderId, reason: 'cleanup' })).rejects.toThrow('leader_cannot_retire');
  const leader = (await db.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, team.leaderId])).rows[0];
  expect(leader?.lifecycle).toBe('active');
  expect(await membersOf(team.teamId)).toBe(before);
});