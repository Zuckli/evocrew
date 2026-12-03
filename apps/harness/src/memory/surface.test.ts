import { afterAll, beforeAll, expect, test } from 'vitest';
import { id } from '@harness/db';
import { buildHarnessApp } from '../app.js';
import { createHarnessFixture } from '../testing.js';
import { hireMember } from '../members/lifecycle.js';
import { recordAttemptExperience, reviewExperience, validateExperience } from './observed.js';

/**
 * WBS-6.4 experience surface, real PG + Fastify inject: the version chain, the single-version
 * evidence, source allow-listing (nothing filtered is ever counted or echoed) and 404-only ACL.
 */
let f: Awaited<ReturnType<typeof createHarnessFixture>>, app: ReturnType<typeof buildHarnessApp>;
let memberA = '', memberB = '', attemptsA: string[] = [], attemptsB: string[] = [];
let v1 = '', v2 = '', v3 = '', memberScoped = '';
const a = { tenant: 'tenant', actor: 'user', correlation: 'memory-surface' };
const headers = { authorization: 'Bearer internal' };

async function attemptsFor(memberId: string, workitem: string, count: number): Promise<string[]> {
  const bindingId = id();
  await f.db.query("INSERT INTO bindings(tenant_id,id,generation,member_id,project_id,workitem_id,work_revision,role,state,actor_id,correlation_id) VALUES($1,$2,1,$3,$4,$5,1,'member','active','u','r')",
    [a.tenant, bindingId, memberId, f.projectId, workitem]);
  const created: string[] = [];
  for (let epoch = 1; epoch <= count; epoch++) {
    const attemptId = id();
    await f.db.query("INSERT INTO attempts(tenant_id,id,binding_id,binding_generation,epoch,authority_epoch,assigned_by_leader_epoch,phase,writable,actor_id,correlation_id) VALUES($1,$2,$3,1,$4,'1',0,'succeeded',false,'u','r')",
      [a.tenant, attemptId, bindingId, epoch]);
    created.push(attemptId);
  }
  return created;
}
const content = (conclusion: string) => ({
  task: 'deploy rollback', tags: ['deploy'], projectId: f.projectId, conclusion, confidence: 0.7,
  entries: [{ source: 'visible', text: 'restart the worker' }, { source: 'private', text: 'credential hint' }],
});
const get = (url: string) => app.inject({ method: 'GET', url, headers });
const body = (response: { body: string }) => JSON.parse(response.body) as Record<string, unknown>;

beforeAll(async () => {
  f = await createHarnessFixture();
  app = buildHarnessApp(f.service, { internal: { kind: 'api', tenant: a.tenant, id: 'api' } });
  memberA = f.team.memberId;
  memberB = (await hireMember(f.db, a, { teamId: f.team.teamId, requestId: 'memory-surface-b' })).member.id;
  attemptsA = await attemptsFor(memberA, 'work-a', 3);
  attemptsB = await attemptsFor(memberB, 'work-b', 1);
  v1 = (await recordAttemptExperience(f.db, a, { memberId: memberA, attemptId: attemptsA[0]!, scope: 'team', content: content('restarting the worker restores delivery') })).memory.id;
  v2 = (await reviewExperience(f.db, a, { memoryId: v1, expectedHead: v1, reviewedBy: 'reviewer-1', evidence: [attemptsA[1]!], method: 'replay' })).id;
  v3 = (await validateExperience(f.db, a, { memoryId: v2, expectedHead: v2, reviewedBy: 'reviewer-2', evidence: [attemptsB[0]!], method: 'replay' })).id;
});
afterAll(async () => { await app.close(); await f.close(); });

test('E-10 version chain is ordered, carries supersedes/validated_by/source attempt, and only readable sources', async () => {
  const response = await get(`/internal/members/${memberA}/memory?sources=visible&projects=${f.projectId}`);
  expect(response.statusCode, response.body).toBe(200);
  const page = body(response) as { items: Record<string, unknown>[]; next_cursor: string | null; team_id: string };
  expect(page.team_id).toBe(f.team.teamId);
  expect(page.next_cursor).toBeNull();
  expect(page.items.map(item => item.memory_id)).toEqual([v1, v2, v3]);
  expect(page.items.map(item => item.state)).toEqual(['observed', 'candidate', 'validated']);
  expect(page.items.map(item => item.supersedes)).toEqual([null, v1, v2]);
  expect(page.items[0]).toMatchObject({ source_attempt_id: attemptsA[0], validated_by: null, validated_at: null, evidence: [], is_head: false });
  expect(page.items[1]).toMatchObject({ validated_by: null, superseded: true, is_head: false });
  expect(page.items[2]).toMatchObject({ validated_by: 'reviewer-2', superseded: false, is_head: true, conclusion: 'restarting the worker restores delivery' });
  expect((page.items[2]!.evidence_attempts as unknown[] | undefined)).toBeUndefined();
  // Evidence accumulates along the chain: the candidate's attempt plus the independent one.
  expect(page.items[2]!.evidence).toEqual([attemptsA[1], attemptsB[0]]);
  // Source allow-list runs before assembly: the private entry is neither returned nor hinted at.
  expect(page.items[0]!.entries).toEqual([{ source: 'visible', text: 'restart the worker' }]);
  expect(response.body).not.toContain('credential hint');
  expect(response.body).not.toContain('filtered_sources');
  // Undeclared sources mean nothing is readable — still no count, no placeholder.
  const closed = await get(`/internal/members/${memberA}/memory`);
  expect((body(closed).items as { entries: unknown[] }[]).every(item => item.entries.length === 0)).toBe(true);
  expect(closed.body).not.toContain('credential hint');
  expect(closed.body).not.toContain('restart the worker');
});

test('E-11 state/scope filters and pagination stay inside the ACL, and detail carries verification evidence', async () => {
  const validated = await get(`/internal/members/${memberA}/memory?state=validated&sources=visible&limit=1&projects=${f.projectId}`);
  expect((body(validated).items as { memory_id: string }[]).map(item => item.memory_id)).toEqual([v3]);
  const firstPage = await get(`/internal/members/${memberA}/memory?sources=visible&limit=1&projects=${f.projectId}`);
  const cursor = body(firstPage).next_cursor as string;
  expect(cursor).toBeTruthy();
  const next = await get(`/internal/members/${memberA}/memory?sources=visible&limit=1&cursor=${encodeURIComponent(cursor)}&projects=${f.projectId}`);
  expect((body(next).items as { memory_id: string }[]).map(item => item.memory_id)).toEqual([v2]);
  const last = await get(`/internal/members/${memberA}/memory?sources=visible&limit=1&cursor=${encodeURIComponent(body(next).next_cursor as string)}&projects=${f.projectId}`);
  expect((body(last).items as { memory_id: string }[]).map(item => item.memory_id)).toEqual([v3]);
  expect(body(last).next_cursor).toBeNull();

  // A member-private version exists on the head, but a plain viewer never sees it.
  memberScoped = (await recordAttemptExperience(f.db, a, { memberId: memberA, attemptId: attemptsA[2]!, scope: 'member', content: content('private note') })).memory.id;
  const asViewer = await get(`/internal/members/${memberA}/memory?sources=visible&projects=${f.projectId}`);
  expect((body(asViewer).items as { memory_id: string }[]).map(item => item.memory_id)).toEqual([v1, v2, v3]);
  const asOwner = await get(`/internal/members/${memberA}/memory?sources=visible&as_member_id=${memberA}&projects=${f.projectId}`);
  expect((body(asOwner).items as { memory_id: string }[]).map(item => item.memory_id)).toEqual([v1, v2, v3, memberScoped]);
  const asTeammate = await get(`/internal/members/${memberA}/memory?sources=visible&as_member_id=${memberB}&projects=${f.projectId}`);
  expect((body(asTeammate).items as { memory_id: string }[]).map(item => item.memory_id)).toEqual([v1, v2, v3]);
  const scopedOnly = await get(`/internal/members/${memberA}/memory?scope=member&sources=visible&as_member_id=${memberA}&projects=${f.projectId}`);
  expect((body(scopedOnly).items as { memory_id: string }[]).map(item => item.memory_id)).toEqual([memberScoped]);

  const detail = await get(`/internal/memory/${v3}?sources=visible&projects=${f.projectId}`);
  expect(detail.statusCode, detail.body).toBe(200);
  expect(body(detail)).toMatchObject({
    memory_id: v3, root_id: v1, team_id: f.team.teamId, owner_lifecycle: 'active', validated_by: 'reviewer-2',
    entries: [{ source: 'visible', text: 'restart the worker' }],
  });
  expect((body(detail).evidence_attempts as { attempt_id: string; member_id: string }[]).map(item => [item.attempt_id, item.member_id])).toEqual([
    [attemptsA[1], memberA], [attemptsB[0], memberB],
  ]);
  expect(detail.body).not.toContain('credential hint');
});

test('E-12 out-of-scope, foreign and unreadable versions are 404 — never 403 and never a filtered count', async () => {
  const unknown = await get('/internal/members/no-such-member/memory?projects=*');
  expect(unknown.statusCode).toBe(404);
  expect(body(unknown)).toMatchObject({ error: 'member_not_found' });
  const outOfScope = await get(`/internal/members/${memberA}/memory?projects=not-my-project`);
  expect(outOfScope.statusCode).toBe(404);
  expect(body(outOfScope)).toMatchObject({ error: 'member_not_found' });
  const notAReader = await get(`/internal/members/${memberA}/memory?as_member_id=no-such-member&projects=*`);
  expect(notAReader.statusCode).toBe(404);
  // The member-private version is invisible without naming its owner as the reader.
  expect((await get(`/internal/memory/${memberScoped}?projects=*`)).statusCode).toBe(404);
  expect((await get(`/internal/memory/${memberScoped}?as_member_id=${memberA}&projects=*`)).statusCode).toBe(200);
  expect((await get('/internal/memory/no-such-memory?projects=*')).statusCode).toBe(404);
  expect((await get(`/internal/members/${memberA}/memory?limit=1&cursor=broken&projects=*`)).statusCode).toBe(400);
  const foreign = buildHarnessApp(f.service, { internal: { kind: 'api', tenant: 'other-tenant', id: 'api' } });
  const foreignReply = await foreign.inject({ method: 'GET', url: `/internal/members/${memberA}/memory?projects=*`, headers });
  expect(foreignReply.statusCode).toBe(404);
  expect(body(foreignReply)).toMatchObject({ error: 'member_not_found' });
  await foreign.close();
});