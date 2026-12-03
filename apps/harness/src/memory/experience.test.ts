import { afterAll, beforeAll, expect, test } from 'vitest';
import { id } from '@harness/db';
import { Repository } from '../../../../packages/db/src/repository.js';
import { MemoryLedger } from '../../../../packages/db/src/memory.js';
import { destroyTestDatabase, testDatabase } from '../../../../packages/db/src/testing.js';
import { hireMember, retireMember, suspendMember } from '../members/lifecycle.js';
import { experienceHistory, recordAttemptExperience, reviewExperience, validateExperience } from './observed.js';
import { adoptMemoryIntoManifest, manifestMemoryAdoptions, retrieveMemory } from './query.js';

const db = testDatabase(), repo = new Repository(db), ledger = new MemoryLedger(db), a = { tenant: 't', actor: 'user', correlation: 'r' };
const project = { name: 'Test', lifecycle: 'active' as const, plan_digest: 'p1', plan_revision: 1, workitems: [], assets: [], risks: [], messages: [], acceptance: [] };
let team: Awaited<ReturnType<Repository['createTeam']>>, otherTeam: Awaited<ReturnType<Repository['createTeam']>>;
let memberA: string, memberB: string;
const attempts: string[] = [];
beforeAll(async () => {
  await db.migrate();
  team = await repo.createTeam(a, 'Team');
  otherTeam = await repo.createTeam(a, 'Other');
  memberA = team.memberId;
  memberB = (await hireMember(db, a, { teamId: team.teamId, requestId: 'hire-b' })).member.id;
  await repo.observeProject(a, 'p', team.teamId, 1, project, { backend: 'fixture', workspace: 't', type: 'project', id: 'p' });
  attempts.push(...(await bindingAttempts(memberA, 'a-work', 6)));
  attempts.push(...(await bindingAttempts(memberB, 'b-work', 1)));
});
afterAll(async () => { await destroyTestDatabase(db); });
async function bindingAttempts(memberId: string, workitem: string, count: number): Promise<string[]> {
  const bindingId = id();
  await db.query("INSERT INTO bindings(tenant_id,id,generation,member_id,project_id,workitem_id,work_revision,role,state,actor_id,correlation_id) VALUES($1,$2,1,$3,'p',$4,1,'member','active','u','r')", [a.tenant, bindingId, memberId, workitem]);
  const created: string[] = [];
  for (let epoch = 1; epoch <= count; epoch++) {
    const attemptId = id();
    await db.query("INSERT INTO attempts(tenant_id,id,binding_id,binding_generation,epoch,authority_epoch,assigned_by_leader_epoch,phase,writable,actor_id,correlation_id) VALUES($1,$2,$3,1,$4,'1',0,'succeeded',false,'u','r')", [a.tenant, attemptId, bindingId, epoch]);
    created.push(attemptId);
  }
  return created;
}
const observed = (attemptId: string, scope: 'member' | 'team', conclusion: string) => ({
  memberId: memberA, attemptId, scope,
  content: { task: 'deploy rollback', tags: ['deploy', 'rollback'], projectId: 'p', conclusion, confidence: 0.7, entries: [{ source: 'visible', text: 'restart worker' }, { source: 'private', text: 'credential hint' }] },
});

test('E-01 a single settled success only produces observed and cannot be promoted alone', async () => {
  const first = await recordAttemptExperience(db, a, observed(attempts[0]!, 'team', 'restarting the worker restores delivery'));
  expect(first.memory.validation).toBe('observed');
  expect(first.memory.validatedBy).toBeNull();
  const replay = await recordAttemptExperience(db, a, observed(attempts[0]!, 'team', 'restarting the worker restores delivery'));
  expect(replay.created).toBe(false);
  expect(replay.memory.id).toBe(first.memory.id);
  expect((await retrieveMemory(db, a.tenant, { memberId: memberB, task: 'deploy rollback', tags: ['deploy'], projectId: 'p', readableSources: ['visible'] })).expertise).toBe('none');
  await expect(validateExperience(db, a, { memoryId: first.memory.id, expectedHead: first.memory.id, reviewedBy: 'leader', evidence: [attempts[2]!], method: 'claimed' })).rejects.toThrow('memory_promotion_invalid');
  await expect(reviewExperience(db, a, { memoryId: first.memory.id, expectedHead: first.memory.id, reviewedBy: 'user', evidence: [attempts[1]!], method: 'rerun' })).rejects.toThrow('memory_verification_not_independent');
  await expect(reviewExperience(db, a, { memoryId: first.memory.id, expectedHead: first.memory.id, reviewedBy: 'reviewer', evidence: [attempts[0]!], method: 'same attempt' })).rejects.toThrow('memory_evidence_not_independent');
  await expect(reviewExperience(db, a, { memoryId: first.memory.id, expectedHead: first.memory.id, reviewedBy: 'reviewer', evidence: [id()], method: 'invented' })).rejects.toThrow('memory_evidence_unknown');
  await expect(recordAttemptExperience(db, a, { ...observed(attempts[0]!, 'team', 'x'), memberId: memberB })).rejects.toThrow('attempt_member_mismatch');
  const running = id();
  await db.query("INSERT INTO attempts(tenant_id,id,binding_id,binding_generation,epoch,authority_epoch,assigned_by_leader_epoch,phase,writable,actor_id,correlation_id) SELECT $1,$2,binding_id,binding_generation,99,'1',0,'running',false,'u','r' FROM attempts WHERE tenant_id=$1 AND id=$3", [a.tenant, running, attempts[0]]);
  await expect(recordAttemptExperience(db, a, observed(running, 'team', 'premature'))).rejects.toThrow('attempt_not_settled');
});

test('E-02 observed -> candidate -> validated appends immutable versions and retires the old head', async () => {
  const source = await recordAttemptExperience(db, a, observed(attempts[3]!, 'team', 'restarting the worker restores delivery'));
  const candidate = await reviewExperience(db, a, { memoryId: source.memory.id, expectedHead: source.memory.id, reviewedBy: 'reviewer', evidence: [attempts[1]!], method: 'second attempt reproduces' });
  expect(candidate.validation).toBe('candidate');
  expect(candidate.predecessor).toBe(source.memory.id);
  expect(candidate.validatedBy).toBeNull();
  await expect(validateExperience(db, a, { memoryId: candidate.id, expectedHead: candidate.id, reviewedBy: 'leader', evidence: [attempts[2]!], method: 'same member again' })).rejects.toThrow('memory_validation_not_independent');
  const validated = await validateExperience(db, a, { memoryId: candidate.id, expectedHead: candidate.id, reviewedBy: 'leader', evidence: [attempts[6]!], method: 'independent member reproduction' });
  expect(validated.validation).toBe('validated');
  expect(validated.validatedBy).toBe('leader');
  expect(validated.validatedAt).not.toBeNull();
  expect(validated.supersedes).toBe(candidate.id);
  expect((await db.query('SELECT memory_head FROM members WHERE tenant_id=$1 AND id=$2', [a.tenant, memberA])).rows[0]?.memory_head).toBe(validated.id);
  const history = await experienceHistory(db, a.tenant, memberA);
  expect(history.filter(record => record.id === source.memory.id || record.id === candidate.id || record.id === validated.id).map(record => record.validation)).toEqual(['observed', 'candidate', 'validated']);
  // History is immutable and a superseded version cannot be revived or re-promoted.
  await expect(db.query("UPDATE memory_entries SET data='{}' WHERE tenant_id=$1 AND id=$2", [a.tenant, candidate.id])).rejects.toMatchObject({ code: '23514' });
  await expect(db.query('DELETE FROM memory_entries WHERE tenant_id=$1 AND id=$2', [a.tenant, source.memory.id])).rejects.toMatchObject({ code: '23514' });
  await expect(reviewExperience(db, a, { memoryId: source.memory.id, expectedHead: source.memory.id, reviewedBy: 'reviewer', evidence: [attempts[1]!], method: 'stale head' })).rejects.toThrow('memory_revision_conflict');
  const match = await retrieveMemory(db, a.tenant, { memberId: memberB, task: 'deploy rollback', tags: ['deploy'], projectId: 'p', readableSources: ['visible'] });
  expect(match.items.map(item => item.memoryId)).toEqual([validated.id]);
});

test('E-03 retrieval honours member/team ACL, filters private sources and records adopted versions', async () => {
  const teamSource = await recordAttemptExperience(db, a, observed(attempts[5]!, 'team', 'restarting the worker restores delivery'));
  const teamCandidate = await reviewExperience(db, a, { memoryId: teamSource.memory.id, expectedHead: teamSource.memory.id, reviewedBy: 'reviewer', evidence: [attempts[1]!], method: 'second attempt reproduces' });
  const teamValidated = await validateExperience(db, a, { memoryId: teamCandidate.id, expectedHead: teamCandidate.id, reviewedBy: 'leader', evidence: [attempts[6]!], method: 'independent member reproduction' });
  const privateSource = await recordAttemptExperience(db, a, { ...observed(attempts[2]!, 'member', 'rotate the kubeconfig secret'), content: { ...observed(attempts[2]!, 'member', 'rotate the kubeconfig secret').content, conclusion: 'rotating the kubeconfig secret works' } });
  const privateCandidate = await reviewExperience(db, a, { memoryId: privateSource.memory.id, expectedHead: privateSource.memory.id, reviewedBy: 'reviewer', evidence: [attempts[1]!], method: 'second attempt reproduces' });
  const privateValidated = await validateExperience(db, a, { memoryId: privateCandidate.id, expectedHead: privateCandidate.id, reviewedBy: 'leader', evidence: [attempts[6]!], method: 'independent member reproduction' });
  const need = { task: 'deploy rollback', tags: ['deploy'], projectId: 'p', readableSources: ['visible'] };
  const teammate = await retrieveMemory(db, a.tenant, { ...need, memberId: memberB });
  expect(teammate.items.map(item => item.memoryId)).toContain(teamValidated.id);
  expect(teammate.items.map(item => item.memoryId)).not.toContain(privateValidated.id);
  expect(teammate.items[0]?.entries.map(entry => entry.source)).toEqual(['visible']);
  expect(teammate.items[0]?.filteredSources).toEqual(['private']);
  expect(JSON.stringify(teammate)).not.toContain('credential hint');
  const owner = await retrieveMemory(db, a.tenant, { ...need, memberId: memberA });
  expect(owner.items.map(item => item.memoryId)).toContain(teamValidated.id);
  expect(owner.items.map(item => item.memoryId)).toContain(privateValidated.id);
  const outsider = await retrieveMemory(db, a.tenant, { ...need, memberId: otherTeam.memberId });
  expect(outsider.items).toHaveLength(0);
  expect(outsider.expertise).toBe('none');
  expect((await retrieveMemory(db, a.tenant, { ...need, memberId: memberA, task: 'unrelated pricing migration', tags: [] })).expertise).toBe('none');
  // Adoption records the exact version, its root memory and digest; a blocked memory is refused.
  const manifestId = id();
  await db.query("INSERT INTO context_manifests(tenant_id,id,digest,data,actor_id,correlation_id) VALUES($1,$2,'sha256:manifest','{}','u','r')", [a.tenant, manifestId]);
  const adopted = await adoptMemoryIntoManifest(db, a, { ...need, memberId: memberB, manifestId });
  expect(adopted.adoptions.map(row => row.memory_version)).toContain(teamValidated.id);
  const recorded = adopted.adoptions.find(row => row.memory_version === teamValidated.id);
  expect(recorded?.memory_id).toBe(teamSource.memory.id);
  expect(recorded?.digest).toBeTruthy();
  const before = (await manifestMemoryAdoptions(db, a.tenant, manifestId)).length;
  expect((await adoptMemoryIntoManifest(db, a, { ...need, memberId: memberB, manifestId })).adoptions).toHaveLength(before);
  expect(await manifestMemoryAdoptions(db, a.tenant, manifestId)).toHaveLength(before);
  await expect(ledger.adoptIntoManifest(a, { manifestId, memberId: memberB, selections: [{ memoryId: privateValidated.id }] })).rejects.toThrow('memory_not_readable');
  // Suspended and retired members cannot retrieve or append experience.
  await suspendMember(db, a, { memberId: memberB, requestId: 'suspend-b' });
  expect((await retrieveMemory(db, a.tenant, { ...need, memberId: memberB })).items).toHaveLength(0);
  await expect(recordAttemptExperience(db, a, { ...observed(attempts[4]!, 'team', 'suspended write'), memberId: memberB })).rejects.toThrow('member_not_active');
  const retired = await hireMember(db, a, { teamId: team.teamId, requestId: 'hire-retired' });
  await retireMember(db, a, { memberId: retired.member.id, requestId: 'retire-d' });
  expect((await retrieveMemory(db, a.tenant, { ...need, memberId: retired.member.id })).expertise).toBe('none');
});