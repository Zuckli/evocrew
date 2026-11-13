import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import type { WorkItemProjection } from '@harness/contracts';
import { createHarnessFixture } from './testing.js';
import { HarnessService } from './gateway.js';
import { FixtureLeaderPlanner } from './leader/fixture-planner.js';
import { DEFAULT_MAX_ACTIVE_ATTEMPTS, computeReadySet, maxActiveAttempts, policyAdmitsExecution, type ReadySetInput } from './dispatch/ready-set.js';

const OWNER = 'loop';
const work = (id: string, dependencies: string[] = [], state: 'ready' | 'blocked' = 'ready'): WorkItemProjection =>
 ({ id, title: `工作项 ${id}`, revision: 1, state, dependencies, evidence: [], accepted: false });
const input = (overrides: Partial<ReadySetInput> = {}): ReadySetInput => ({
 workitems: [work('w1'), work('w2')],
 active_workitem_ids: [], open_workitem_ids: [],
 members: [{ id: 'm1', role: 'member', busy: false }],
 policy: { mode: 'full_access', barrier: false, fresh: true, version: 1, global_epoch: 1, project_epoch: 1, approved_targets: [] },
 plan_digest: 'plan-1',
 ...overrides,
});

test('the ready set is deterministic and respects dependencies, capacity, members and policy', () => {
 const dag = input({ workitems: [work('w1'), work('w2', ['w1']), work('w3', ['w1'])] });
 expect(computeReadySet(dag, 2)).toMatchObject({ ready: [{ workitem_id: 'w1', work_revision: 1, member_id: 'm1', forked: false }] });
 // Accepted dependencies make downstream work ready, in plan order.
 expect(computeReadySet(input({ workitems: [{ ...work('w1'), accepted: true }, work('w2', ['w1']), work('w3', ['w1'])] }), 2).ready.map(candidate => candidate.workitem_id)).toEqual(['w2', 'w3']);
 // A planned workitem waiting on its dependencies is `proposed`; it is promoted once they are accepted.
 expect(computeReadySet(input({ workitems: [work('w1'), { ...work('w2', ['w1']), state: 'proposed' }] }), 2).blocked).toEqual([{ workitem_id: 'w2', reason: 'dependencies_unaccepted:w1' }]);
 expect(computeReadySet(input({ workitems: [{ ...work('w1'), accepted: true }, { ...work('w2', ['w1']), state: 'proposed' }] }), 2).ready.map(candidate => candidate.workitem_id)).toEqual(['w2']);
 const capped = computeReadySet(input({ workitems: [work('w3'), work('w1'), work('w2')] }), 2);
 expect(capped.ready.map(candidate => candidate.workitem_id)).toEqual(['w3', 'w1']);
 expect(capped.skipped).toContainEqual(expect.objectContaining({ workitem_id: 'w2', reason: 'capacity_exhausted', next_action: 'wait_for_capacity' }));
 // v2.4: a busy same-team specialist executes multiple workitems concurrently (`forked: false`), no ephemeral fork.
 expect(computeReadySet(input({ members: [{ id: 'm1', role: 'member', busy: true }] }), 2).ready[0]).toMatchObject({ member_id: 'm1', forked: false });
 expect(computeReadySet(input({ members: [{ id: 'm1', role: 'member', busy: false }, { id: 'm2', role: 'member', busy: false }], preferred_member_by_workitem: { w2: 'm2' } }), 2).ready.find(candidate => candidate.workitem_id === 'w2')).toMatchObject({ member_id: 'm2', forked: false });
 expect(computeReadySet(input({ members: [] }), 2).skipped).toContainEqual(expect.objectContaining({ workitem_id: 'w1', reason: 'no_member', next_action: 'add_team_member' }));
 // Open bindings and active attempts are not dispatchable twice.
 expect(computeReadySet(input({ active_workitem_ids: ['w1'], open_workitem_ids: ['w1', 'w2'] }), 2)).toMatchObject({ ready: [], skipped: [{ workitem_id: 'w1', reason: 'attempt_active' }, { workitem_id: 'w2', reason: 'binding_open' }] });
 expect(policyAdmitsExecution({ mode: 'request_approval', barrier: false, fresh: true, version: 1, global_epoch: 1, project_epoch: 1, approved_targets: [] }, 'w1')).toBe(false);
 expect(policyAdmitsExecution({ mode: 'request_approval', barrier: false, fresh: true, version: 1, global_epoch: 1, project_epoch: 1, approved_targets: ['w1'] }, 'w1')).toBe(true);
 expect(policyAdmitsExecution({ mode: 'full_access', barrier: true, fresh: true, version: 1, global_epoch: 1, project_epoch: 1, approved_targets: [] }, 'w1')).toBe(false);
 // An unconfigured policy is not a silent skip: it is the request_approval default with a next step.
 expect(computeReadySet(input({ policy: { mode: 'permission_unconfigured', barrier: false, fresh: true, version: 1, global_epoch: 1, project_epoch: 1, approved_targets: [] } }), 2).skipped)
  .toContainEqual({ workitem_id: 'w1', reason: 'policy_missing', next_action: 'request_approval', detail: expect.any(String), approval_request_id: null });
 // A stale projection is reported as such, and a barrier outranks everything else.
 expect(computeReadySet(input({ policy: { mode: 'full_access', barrier: false, fresh: false, version: 1, global_epoch: 1, project_epoch: 1, approved_targets: [] } }), 2).skipped)
  .toContainEqual(expect.objectContaining({ workitem_id: 'w1', reason: 'policy_unproven', next_action: 'refresh_policy' }));
 expect(computeReadySet(input({ policy: { mode: 'full_access', barrier: true, fresh: true, version: 1, global_epoch: 1, project_epoch: 1, approved_targets: [] } }), 2).skipped)
  .toContainEqual(expect.objectContaining({ workitem_id: 'w1', reason: 'policy_revoked', next_action: 'lift_revocation' }));
});

test('dependency validity is reconciled: stale downstream work blocks, recovered work unblocks', () => {
 const decision = computeReadySet(input({ workitems: [work('w1'), work('w2', ['w1']), { ...work('w3', [], 'blocked') }] }), 2);
 expect(decision.blocked).toEqual([{ workitem_id: 'w2', reason: 'dependencies_unaccepted:w1' }]);
 expect(decision.unblocked).toEqual(['w3']);
 // Work whose upstream was reopened must be re-blocked, never left running.
 const reopened = computeReadySet(input({ workitems: [{ ...work('w1'), state: 'in_progress' }, work('w2', ['w1'])], active_workitem_ids: ['w1'] }), 2);
 expect(reopened.blocked).toEqual([{ workitem_id: 'w2', reason: 'dependencies_unaccepted:w1' }]);
 expect(reopened.ready).toHaveLength(0);
});

test('the concurrency budget comes from MAX_ACTIVE_ATTEMPTS with a safe default', () => {
 expect(maxActiveAttempts({})).toBe(DEFAULT_MAX_ACTIVE_ATTEMPTS);
 expect(DEFAULT_MAX_ACTIVE_ATTEMPTS).toBe(2);
 expect(maxActiveAttempts({ MAX_ACTIVE_ATTEMPTS: '3' })).toBe(3);
 expect(() => maxActiveAttempts({ MAX_ACTIVE_ATTEMPTS: '0' })).toThrowError(/max_active_attempts_invalid/);
 expect(() => maxActiveAttempts({ MAX_ACTIVE_ATTEMPTS: '2.5' })).toThrowError(/max_active_attempts_invalid/);
});

let f: Awaited<ReturnType<typeof createHarnessFixture>> | undefined;
let service: HarnessService | undefined;
afterEach(async () => {
 await service?.settleLeaderPlans();
 await f?.close();
 f = undefined; service = undefined;
});
async function start(): Promise<void> {
 f = await createHarnessFixture();
 service = new HarnessService({ db: f.db, pm: f.pm, tools: f.tools, objects: f.objects, leaderPlanner: new FixtureLeaderPlanner(), logger: { info: () => {}, warn: () => {}, error: () => {} } });
}
const items = async (): Promise<WorkItemProjection[]> =>
 (await f!.db.query("SELECT data->'workitems' AS items FROM project_projections WHERE tenant_id=$1 AND id=$2", [f!.actor.tenant, f!.projectId])).rows[0]!.items as WorkItemProjection[];
const dispatch = async (limit?: number) => (await service!.tickReadyDispatch(OWNER, f!.actor.tenant, [f!.projectId]))[0]!;
const attemptOf = async (commandId: string): Promise<string> =>
 String((await f!.db.query("SELECT id FROM attempts WHERE tenant_id=$1 AND recovery_cursor->>'request_id'=$2", [f!.actor.tenant, commandId])).rows[0]?.id ?? '');
async function settle(attemptId: string): Promise<void> {
 await f!.db.query("UPDATE attempts SET phase='succeeded',writable=false,recovery_cursor=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2", [f!.actor.tenant, attemptId, { mailbox_highwater: '0', evidence: [`snapshot:snap-${attemptId}`] }]);
}
const events = async (kind: string): Promise<Record<string, unknown>[]> =>
 (await f!.db.query('SELECT data FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind=$3 ORDER BY seq', [f!.actor.tenant, f!.projectId, kind])).rows.map(row => row.data as Record<string, unknown>);

test('a tick blocks work with unaccepted dependencies and dispatches it once they are accepted', async () => {
 await start();
 await f!.plan([work('a'), { ...work('b', ['a']), state: 'proposed' }]);
 const first = await dispatch();
 expect(first.dispatched.map(entry => entry.workitem_id)).toEqual(['a']);
 expect(first.blocked).toEqual([{ workitem_id: 'b', reason: 'dependencies_unaccepted:a' }]);
 expect((await items()).find(item => item.id === 'b')).toMatchObject({ state: 'blocked' });
 expect((await events('workitems_reconciled'))[0]).toMatchObject({ blocked: [{ workitem_id: 'b', reason: 'dependencies_unaccepted:a' }], unblocked: [] });
 await settle(await attemptOf(first.dispatched[0]!.command_id));
 expect((await service!.tickLeaderReview(OWNER, f!.actor.tenant)).map(review => review.decision)).toEqual(['accept']);
 const second = await dispatch();
 // The dependency-accepted `proposed` item is promoted to ready by the same tick that dispatches it.
 expect(second.unblocked).toEqual(['b']);
 expect(second.dispatched.map(entry => entry.workitem_id)).toEqual(['b']);
 expect((await items()).find(item => item.id === 'b')).toMatchObject({ state: 'in_progress' });
 // One assignment per work revision: a second tick never duplicates a live attempt.
 expect((await dispatch()).dispatched).toHaveLength(0);
 expect((await f!.db.query('SELECT count(*)::int AS n FROM attempts WHERE tenant_id=$1', [f!.actor.tenant])).rows[0]!.n).toBe(2);
});

test('one tick dispatches at most MAX_ACTIVE_ATTEMPTS workitems', async () => {
 await start();
 await f!.plan([work('p1'), work('p2'), work('p3')]);
 const first = await dispatch();
 expect(first.capacity).toBe(DEFAULT_MAX_ACTIVE_ATTEMPTS);
 expect(first.dispatched.map(entry => entry.workitem_id)).toEqual(['p1', 'p2']);
 expect(first.skipped).toContainEqual(expect.objectContaining({ workitem_id: 'p3', reason: 'capacity_exhausted' }));
 expect((await f!.db.query('SELECT count(*)::int AS n FROM attempts WHERE tenant_id=$1 AND writable', [f!.actor.tenant])).rows[0]!.n).toBe(2);
 // Finishing review work frees the budget for the remainder.
 for (const entry of first.dispatched) await settle(await attemptOf(entry.command_id));
 await service!.tickLeaderReview(OWNER, f!.actor.tenant);
 const second = await dispatch();
 expect(second.active).toBe(0);
 expect(second.dispatched.map(entry => entry.workitem_id)).toEqual(['p3']);
});

test('auto-dispatch obeys the policy gate instead of bypassing approval', async () => {
 await start();
 await service!.setPolicy(f!.actor, f!.projectId, 'request_approval', 1, `policy-${randomUUID()}`);
 await f!.plan([work('w1')]);
 const blocked = await dispatch();
 expect(blocked.dispatched).toHaveLength(0);
 expect(blocked.skipped).toContainEqual(expect.objectContaining({ workitem_id: 'w1', reason: 'approval_required', next_action: 'approve_request' }));
 // The tick asked for the approval itself instead of skipping silently.
 expect(blocked.approval_requests).toHaveLength(1);
 expect(blocked.approval_requests[0]).toMatchObject({ workitem_id: 'w1', status: 'requested' });
 const snapshot = (await f!.db.query('SELECT data,revision FROM project_projections WHERE tenant_id=$1 AND id=$2', [f!.actor.tenant, f!.projectId])).rows[0]!;
 const version = Number((await f!.db.query('SELECT version FROM policy_projections WHERE tenant_id=$1 AND scope=$2', [f!.actor.tenant, f!.projectId])).rows[0]!.version);
 await service!.approve(f!.actor, f!.projectId, { id: `approval-${randomUUID()}`, planDigest: String((snapshot.data as { plan_digest: string }).plan_digest), policyVersion: version, decision: 'approved', expiresAt: Date.now() + 60000, actions: ['execute'], targets: ['w1'], actorType: 'user', authorizedApprover: true }, `approval-${randomUUID()}`);
 const allowed = await dispatch();
 expect(allowed.dispatched.map(entry => entry.workitem_id)).toEqual(['w1']);
 expect(allowed.dispatched[0]!.status).toBe('confirmed');
});
test('a project without any policy asks for an approval instead of skipping forever', async () => {
 await start();
 // The BUG-DISPATCH state: the project has no policy row and the global mode is empty.
 await f!.db.query('DELETE FROM policy_projections WHERE tenant_id=$1 AND scope=$2', [f!.actor.tenant, f!.projectId]);
 await f!.plan([{ ...work('w1'), actions: [{ step_id: 'save', generation: 1, action: 'save', target: 'job1', args: { step: 100 } }] }]);
 const first = await dispatch();
 expect(first.dispatched).toHaveLength(0);
 const skip = first.skipped.find(entry => entry.workitem_id === 'w1')!;
 // The skip is readable and actionable, never a bare `policy_not_admitted`.
 expect(skip).toMatchObject({ reason: 'policy_missing', next_action: 'approve_request' });
 expect(skip.detail).toMatch(/request_approval/);
 expect(skip.approval_request_id).not.toBeNull();
 // …and the missing policy produced a real approval request, the thing the UI turns into a card.
 expect(first.approval_requests).toEqual([expect.objectContaining({ workitem_id: 'w1', request_id: skip.approval_request_id, status: 'requested' })]);
 const rows = (await f!.db.query('SELECT id,state,actions,targets FROM approval_requests WHERE tenant_id=$1 AND project_id=$2', [f!.actor.tenant, f!.projectId])).rows;
 expect(rows).toHaveLength(1);
 expect(rows[0]).toMatchObject({ id: skip.approval_request_id, state: 'requested', actions: ['execute', 'save'], targets: ['w1', 'job1'] });
 expect(await events('approval.requested')).toHaveLength(1);
 // Asking is once per plan: a second tick neither forks a request nor re-emits the event.
 const second = await dispatch();
 expect(second.approval_requests).toHaveLength(0);
 expect(second.skipped.find(entry => entry.workitem_id === 'w1')!.approval_request_id).toBe(skip.approval_request_id);
 expect((await f!.db.query('SELECT id FROM approval_requests WHERE tenant_id=$1', [f!.actor.tenant])).rowCount).toBe(1);
 expect(await events('approval.requested')).toHaveLength(1);
 // The blocked outcome is stable, so the repeated tick adds no event: no storm on a stuck plan.
 expect(await events('ready_set_dispatched')).toHaveLength(1);
 // Approving the ask admits the item: the same tick then dispatches it for real.
 await service!.presentApprovalRequest(f!.actor, String(skip.approval_request_id), { summary: '授权 w1 执行' });
 await service!.decideApprovalRequest(f!.actor, String(skip.approval_request_id), 'approved');
 const allowed = await dispatch();
 expect(allowed.dispatched.map(entry => entry.workitem_id)).toEqual(['w1']);
});

test('ready_set_dispatched is emitted only when the outcome changes', async () => {
 await start();
 await f!.plan([work('p1'), work('p2'), work('p3')]);
 await dispatch();
 expect((await events('ready_set_dispatched'))[0]).toMatchObject({ ready: ['p1', 'p2'], capacity: DEFAULT_MAX_ACTIVE_ATTEMPTS });
 // Reach the steady state: two active attempts and the rest over budget.
 await dispatch();
 const baseline = (await events('ready_set_dispatched')).length;
 // The control loop ticks every second: an unchanged ready set must not repeat the same event.
 for (let i = 0; i < 5; i++) await dispatch();
 expect(await events('ready_set_dispatched')).toHaveLength(baseline);
 // A real change is reported exactly once, and the next unchanged tick stays quiet.
 const writable = (await f!.db.query('SELECT id FROM attempts WHERE tenant_id=$1 AND writable ORDER BY created_at', [f!.actor.tenant])).rows;
 await settle(String(writable[0]!.id));
 expect((await service!.tickLeaderReview(OWNER, f!.actor.tenant)).map(review => review.decision)).toEqual(['accept']);
 expect((await dispatch()).dispatched.map(entry => entry.workitem_id)).toEqual(['p3']);
 expect(await events('ready_set_dispatched')).toHaveLength(baseline + 1);
 // The tick that observes the new attempts settles the payload once; after that it is quiet again.
 await dispatch();
 const settled = (await events('ready_set_dispatched')).length;
 for (let i = 0; i < 3; i++) await dispatch();
 expect(await events('ready_set_dispatched')).toHaveLength(settled);
});

test('CJK bigram specialist matching routes Chinese titles to the matching specialist', () => {
 const decision = computeReadySet(
  input({
   workitems: [
    { id: 'cn-energy', title: '中国新能源储能系统成本与商业模式深度研究', revision: 1, state: 'ready', dependencies: [], accepted: false },
   ],
   members: [
    { id: 'm-bio', role: 'member', busy: false, is_blank_slate: false, specialty_tags: ['生物制药', '临床试验'], skill_slugs: ['clinical-trial-design'] },
    { id: 'm-energy', role: 'member', busy: false, is_blank_slate: false, specialty_tags: ['新能源储能', '电力市场'], skill_slugs: ['energy-storage-modeling'] },
   ],
  }),
  2,
 );
 expect(decision.ready[0]).toMatchObject({ workitem_id: 'cn-energy', member_id: 'm-energy', forked: false });
});

test('allow_on_demand_hire creates unlimited blank-slate hires without stealing specialists or forking blank slates', () => {
 // 1. Even with 0 existing workers, 4 parallel blank_slate tasks all schedule as on-demand hires
 const fromZero = computeReadySet(
  input({
   allow_on_demand_hire: true,
   members: [],
   workitems: ['w1', 'w2', 'w3', 'w4'].map(id => ({
    id,
    title: `Research ${id}`,
    revision: 1,
    state: 'ready',
    dependencies: [],
    accepted: false,
    meta: { assignment_mode: 'blank_slate' },
   })),
  }),
  6,
 );
 expect(fromZero.ready).toHaveLength(4);
 expect(fromZero.ready.every(c => c.hire_blank_slate === true && c.forked === false)).toBe(true);

 // 2. Even if idle specialists AND an idle stale blank-slate row exist, `allow_on_demand_hire` ALWAYS hires fresh blank slates (never reuses stale blank slates or steals specialists)
 const withSpecialistsOnly = computeReadySet(
  input({
   allow_on_demand_hire: true,
   members: [
    { id: 'm-bio', role: 'member', busy: false, is_blank_slate: false, roster_tier: 'core', specialty_tags: ['biology'], skill_slugs: ['bio-lab'] },
    { id: 'm-fin', role: 'member', busy: false, is_blank_slate: false, roster_tier: 'core', specialty_tags: ['finance'], skill_slugs: ['fin-model'] },
    { id: 'm-stale-blank', role: 'member', busy: false, is_blank_slate: true, roster_tier: 'reserve' },
   ],
   workitems: [
    { id: 'b1', title: 'Quantum error correction', revision: 1, state: 'ready', dependencies: [], accepted: false, meta: { assignment_mode: 'blank_slate' } },
    { id: 'b2', title: 'Medieval architecture', revision: 1, state: 'ready', dependencies: [], accepted: false, meta: { assignment_mode: 'blank_slate' } },
    { id: 'b3', title: 'Marine acoustics', revision: 1, state: 'ready', dependencies: [], accepted: false, meta: { assignment_mode: 'blank_slate' } },
    { id: 'a1', title: 'Astrophysics survey', revision: 1, state: 'ready', dependencies: [], accepted: false, meta: { assignment_mode: 'auto' } },
   ],
  }),
  6,
 );
 expect(withSpecialistsOnly.ready).toHaveLength(4);
 expect(withSpecialistsOnly.ready.every(c => c.hire_blank_slate === true && c.forked === false && c.member_id === '__hire_blank_slate__')).toBe(true);
});
