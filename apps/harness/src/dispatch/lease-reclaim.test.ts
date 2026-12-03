import { afterEach, beforeEach, expect, test } from 'vitest';
import { createHarnessFixture, fixtureWork } from '../testing.js';
import { LEADER_PLAN_WORKITEM_ID } from '../leader/activation.js';
import { runSummary } from '../runs.js';
import { reclaimExpiredLeases } from './lease-reclaim.js';

const OWNER = 'loop';
let f: Awaited<ReturnType<typeof createHarnessFixture>>;
beforeEach(async () => { f = await createHarnessFixture(); });
afterEach(async () => { await f.close(); });

const dispatch = async () => (await f.service.tickReadyDispatch(OWNER, f.actor.tenant, [f.projectId]))[0]!;
const attemptOf = async (commandId: string): Promise<string> =>
 String((await f.db.query("SELECT id FROM attempts WHERE tenant_id=$1 AND recovery_cursor->>'request_id'=$2", [f.actor.tenant, commandId])).rows[0]?.id ?? '');
const instance = async (attemptId: string) => {
 const row = (await f.db.query(`SELECT a.id,a.phase,a.writable,a.epoch,b.state AS binding_state,b.work_revision,l.id AS lease_id,l.state AS lease_state,l.deadline
  FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
  LEFT JOIN execution_leases l ON l.tenant_id=a.tenant_id AND l.attempt_id=a.id
  WHERE a.tenant_id=$1 AND a.id=$2`, [f.actor.tenant, attemptId])).rows[0]!;
 return row;
};
const attemptCount = async (): Promise<number> =>
 Number((await f.db.query('SELECT count(*)::int AS n FROM attempts WHERE tenant_id=$1', [f.actor.tenant])).rows[0]!.n);
/** Ages the lease the way a dead worker does: no renew, deadline in the past. */
const expire = async (leaseId: string): Promise<void> => {
 await f.db.query("UPDATE execution_leases SET deadline=clock_timestamp()-interval '5 minutes' WHERE tenant_id=$1 AND id=$2", [f.actor.tenant, leaseId]);
};
/** The reserved planning entry the leader lane executes; never dispatched, never a deliverable. */
const LEADER_PLAN = { id: LEADER_PLAN_WORKITEM_ID, title: 'Leader 规划', revision: 1, state: 'ready' as const, dependencies: [] as string[], evidence: [] as string[], accepted: false };
const acceptedWork = { ...fixtureWork, state: 'done' as const, accepted: true };
/** Ages an unclaimed lease: a leader attempt nobody picked up inside the claim TTL. */
const ageLease = async (leaseId: string): Promise<void> => {
 await f.db.query("UPDATE execution_leases SET created_at=clock_timestamp()-interval '10 minutes' WHERE tenant_id=$1 AND id=$2", [f.actor.tenant, leaseId]);
};
/** Lets the leader lane lease lapse the way an abandoned planning tick does. */
const lapseLane = async (): Promise<void> => {
 await f.db.query("UPDATE leader_sessions SET lease_deadline=clock_timestamp()-interval '1 minute' WHERE tenant_id=$1 AND project_id=$2", [f.actor.tenant, f.projectId]);
};
/** A leader attempt opened on the reserved workitem but never claimed by a worker. */
async function unclaimedLeaderAttempt(): Promise<{ attemptId: string; leaseId: string }> {
 await f.plan([acceptedWork, LEADER_PLAN]);
 const lane = await f.service.claimLeader(f.a, f.projectId, 'leader-pod', 120000, 'direct_execution');
 const attempt = await f.service.assign(f.a, f.projectId, { member_id: f.team.leaderId, workitem_id: LEADER_PLAN_WORKITEM_ID, work_revision: 1, holder: 'leader-pod', leader_epoch: Number(lane.epoch), request_id: 'leader-plan-1' });
 const lease = (await f.db.query('SELECT id FROM execution_leases WHERE tenant_id=$1 AND attempt_id=$2', [f.actor.tenant, String(attempt.id)])).rows[0]!;
 return { attemptId: String(attempt.id), leaseId: String(lease.id) };
}
/** One dispatched workitem, claimed by a worker: an attempt in `running` with an active lease. */
const runningExecution = async () => {
 await f.plan([fixtureWork]);
 const outcome = await dispatch();
 expect(outcome.dispatched.map(entry => entry.workitem_id)).toEqual(['work']);
 const attemptId = await attemptOf(outcome.dispatched[0]!.command_id);
 const lease = await f.lease();
 expect(await instance(attemptId)).toMatchObject({ phase: 'running', writable: true, lease_state: 'active' });
 return { attemptId, lease };
};

test('an expired lease is reclaimed without a new claim: attempt fails, binding and capacity come back', async () => {
 const { attemptId, lease } = await runningExecution();
 await expire(lease.id);

 const reclaimed = await reclaimExpiredLeases(f.db);
 expect(reclaimed).toHaveLength(1);
 expect(reclaimed[0]).toMatchObject({ lease_id: lease.id, attempt_id: attemptId, role: 'member', released_binding: true });

 // The zombie is no longer an occupying attempt and no longer accepts events.
 expect(await instance(attemptId)).toMatchObject({ phase: 'failed', writable: false, lease_state: 'expired', binding_state: 'released' });
 await expect(f.service.ingestEvents(f.actor.tenant, 'worker', lease.id, lease.claim_generation, 'late', [{ local_seq: 1, kind: 'message_end', payload: {} }]))
  .rejects.toThrow('execution_lease_fenced');

 // Capacity is back in the same tick: the item is dispatchable again, and the retry at the same
 // work revision does not hit the released-binding rework guard.
 const outcome = await dispatch();
 expect(outcome).toMatchObject({ active: 0, capacity: 2 });
 expect(outcome.dispatched.map(entry => entry.workitem_id)).toEqual(['work']);
 expect(outcome.dispatched[0]).toMatchObject({ status: 'confirmed' });
 expect(await attemptCount()).toBe(2);
});

test('reclaiming twice is idempotent and never duplicates an attempt', async () => {
 const { attemptId, lease } = await runningExecution();
 await expire(lease.id);

 expect(await reclaimExpiredLeases(f.db)).toHaveLength(1);
 const attempts = await attemptCount();
 // A second sweep finds no active expired lease and writes nothing: no replacement attempt here,
 // dispatch owns the retry decision.
 expect(await reclaimExpiredLeases(f.db)).toEqual([]);
 expect(await attemptCount()).toBe(attempts);
 expect(await f.service.tickExpiredLeases(f.actor.tenant)).toEqual([]);
 expect(await attemptCount()).toBe(attempts);
 expect(await instance(attemptId)).toMatchObject({ phase: 'failed', writable: false, binding_state: 'released' });
});

test('a live running execution is never touched by the sweep', async () => {
 const { attemptId, lease } = await runningExecution();

 expect(await reclaimExpiredLeases(f.db)).toEqual([]);
 expect(await instance(attemptId)).toMatchObject({ phase: 'running', writable: true, lease_state: 'active', binding_state: 'active' });
 expect(new Date(String((await instance(attemptId)).deadline)).getTime()).toBeGreaterThan(Date.now());
 // The worker still owns the lease and can still record events.
 expect(await f.service.ingestEvents(f.actor.tenant, 'worker', lease.id, lease.claim_generation, 'live', [{ local_seq: 1, kind: 'message_end', payload: {} }])).toBe(1);
});
/**
 * Regression (BUG-LEADER-BINDING): a leader attempt that was opened but never claimed has no lease
 * `deadline` to expire, so the active-lease sweep never saw it. It stayed writable forever, which
 * pinned `active_attempts`/`writable_attempts` at 1 and kept `delivery_ready` false on an otherwise
 * finished project. The orphan rule only fires once the lane lease that opened the attempt has
 * lapsed: while the lane is still leased a worker can still claim it, so it is not an orphan yet.
 */
test('an unclaimed leader attempt is reclaimed once its lane lease lapses, and delivery unblocks', async () => {
 const { attemptId, leaseId } = await unclaimedLeaderAttempt();
 expect(await instance(attemptId)).toMatchObject({ phase: 'created', writable: true, lease_state: 'queued', binding_state: 'reserved' });

 // The leak as seen by the read model: progress is done, but a phantom attempt still holds a binding.
 const blocked = await runSummary(f.db, f.actor.tenant, f.projectId);
 expect(blocked.progress).toMatchObject({ done: 1, total: 1, percent: 100 });
 expect(blocked.counts).toMatchObject({ active_attempts: 1, writable_attempts: 1, released_attempts: 0 });
 expect(blocked.release_proof).toBe('unreleased_attempts');
 expect(blocked.delivery_ready).toBe(false);

 // Fresh queued lease: ordinary dispatch latency, never swept.
 expect(await reclaimExpiredLeases(f.db)).toEqual([]);
 // Old enough, but the lane is still leased, so a claim can still land: still not an orphan.
 await ageLease(leaseId);
 expect(await reclaimExpiredLeases(f.db)).toEqual([]);
 expect(await instance(attemptId)).toMatchObject({ phase: 'created', writable: true, lease_state: 'queued', binding_state: 'reserved' });

 await lapseLane();
 const reclaimed = await reclaimExpiredLeases(f.db);
 expect(reclaimed).toMatchObject([{ attempt_id: attemptId, lease_id: leaseId, role: 'leader', reason: 'leader_attempt_unclaimed', released_binding: true }]);
 expect(await instance(attemptId)).toMatchObject({ phase: 'failed', writable: false, lease_state: 'expired', binding_state: 'released' });
 // The dead attempt's lane is handed back, so planning is not wedged behind it.
 expect((await f.db.query('SELECT holder,slot,lease_deadline FROM leader_sessions WHERE tenant_id=$1 AND project_id=$2', [f.actor.tenant, f.projectId])).rows[0])
  .toMatchObject({ holder: null, slot: null, lease_deadline: null });

 const freed = await runSummary(f.db, f.actor.tenant, f.projectId);
 expect(freed.counts).toMatchObject({ active_attempts: 0, writable_attempts: 0, released_attempts: 1 });
 expect(freed.release_proof).toBe('all_attempts_released');
 expect(freed.delivery_ready).toBe(true);

 // Idempotent, and capacity is back: a new leader attempt can be opened at the same work revision.
 expect(await reclaimExpiredLeases(f.db)).toEqual([]);
 const lane = await f.service.claimLeader(f.a, f.projectId, 'leader-pod', 120000, 'direct_execution');
 const next = await f.service.assign(f.a, f.projectId, { member_id: f.team.leaderId, workitem_id: LEADER_PLAN_WORKITEM_ID, work_revision: 1, holder: 'leader-pod', leader_epoch: Number(lane.epoch), request_id: 'leader-plan-2' });
 expect(String(next.phase)).toBe('created');
});

/**
 * The orphan rule is deliberately leader-only: an unclaimed *member* lease is normal dispatch
 * latency, and a live member attempt is real workspace occupancy. Neither may be released, and
 * `delivery_ready` must stay false even when every business item is already accepted.
 */
test('the orphan sweep never releases member occupancy, so delivery_ready stays strict', async () => {
 await f.plan([fixtureWork]);
 const outcome = await dispatch();
 const attemptId = await attemptOf(outcome.dispatched[0]!.command_id);
 const queued = (await f.db.query('SELECT id,state FROM execution_leases WHERE tenant_id=$1 AND attempt_id=$2', [f.actor.tenant, attemptId])).rows[0]!;
 expect(queued.state).toBe('queued');
 await ageLease(String(queued.id));
 expect(await reclaimExpiredLeases(f.db)).toEqual([]);
 expect(await instance(attemptId)).toMatchObject({ phase: 'created', writable: true, lease_state: 'queued', binding_state: 'reserved' });

 // A worker claims it: accepted work is still not delivery while the workspace is owned.
 await f.lease();
 await f.plan([{ ...fixtureWork, state: 'done', accepted: true }]);
 const busy = await runSummary(f.db, f.actor.tenant, f.projectId);
 expect(busy.progress).toMatchObject({ done: 1, total: 1, percent: 100 });
 expect(busy.counts).toMatchObject({ active_attempts: 1, writable_attempts: 1 });
 expect(busy.delivery_blockers.map(blocker => blocker.code)).toEqual(expect.arrayContaining(['writable_attempt', 'unreleased_attempt']));
 expect(busy.delivery_ready).toBe(false);

 expect(await reclaimExpiredLeases(f.db)).toEqual([]);
 expect(await instance(attemptId)).toMatchObject({ phase: 'running', writable: true, lease_state: 'active', binding_state: 'active' });
 expect((await runSummary(f.db, f.actor.tenant, f.projectId)).delivery_ready).toBe(false);
});

/**
 * Repair path for the occupancy the settle fix cannot reach: a leader attempt that settled *before*
 * the release existed (the real-machine `__leader_plan__ | leader | active | succeeded | settled`
 * rows). The proof is the same one the settle path uses — terminal attempt, settled lease, no
 * writable attempt left on the binding — so the sweep releases it without guessing and without
 * touching the attempt or the lease.
 */
test('a leader binding left behind by an earlier settle is released from its settled proof', async () => {
 const { attemptId, leaseId } = await unclaimedLeaderAttempt();
 // The pre-fix state: the attempt was settled and made non-writable, but nothing released the binding.
 await f.db.query("UPDATE attempts SET phase='succeeded',writable=false,revision=revision+1 WHERE tenant_id=$1 AND id=$2", [f.actor.tenant, attemptId]);
 await f.db.query("UPDATE execution_leases SET state='settled',worker_id='worker',claim_generation=1 WHERE tenant_id=$1 AND id=$2", [f.actor.tenant, leaseId]);
 await lapseLane();
 const leaked = await runSummary(f.db, f.actor.tenant, f.projectId);
 expect(leaked.counts).toMatchObject({ active_attempts: 0, writable_attempts: 0, released_attempts: 0 });
 expect(leaked.release_proof).toBe('unreleased_attempts');
 expect(leaked.delivery_blockers.map(blocker => blocker.code)).toContain('unreleased_attempt');

 const reclaimed = await reclaimExpiredLeases(f.db);
 expect(reclaimed).toMatchObject([{ attempt_id: attemptId, role: 'leader', reason: 'leader_attempt_settled', released_binding: true }]);
 // Only the binding moved: the settled attempt and its settled lease are left untouched.
 expect(await instance(attemptId)).toMatchObject({ phase: 'succeeded', writable: false, lease_state: 'settled', binding_state: 'released' });
 const repaired = await runSummary(f.db, f.actor.tenant, f.projectId);
 expect(repaired.release_proof).toBe('all_attempts_released');
 expect(repaired.delivery_ready).toBe(true);
 expect(await reclaimExpiredLeases(f.db)).toEqual([]);
});

/** A settled leader binding with a *writable* attempt on it is still real occupancy: never released. */
test('the settled-leader repair never releases a binding some writable attempt still owns', async () => {
 const { attemptId } = await unclaimedLeaderAttempt();
 await f.db.query("UPDATE attempts SET phase='succeeded',writable=false,revision=revision+1 WHERE tenant_id=$1 AND id=$2", [f.actor.tenant, attemptId]);
 await f.db.query("UPDATE execution_leases SET state='settled' WHERE tenant_id=$1 AND attempt_id=$2", [f.actor.tenant, attemptId]);
 // A live attempt on the same binding: releasing would fence it, so the sweep must skip it.
 await f.db.query("UPDATE attempts SET writable=true,phase='running' WHERE tenant_id=$1 AND id=$2", [f.actor.tenant, attemptId]);
 await lapseLane();
 expect(await reclaimExpiredLeases(f.db)).toEqual([]);
 expect(await instance(attemptId)).toMatchObject({ phase: 'running', writable: true, binding_state: 'reserved' });
});

/**
 * A queued attempt whose frozen context can no longer be executed — the project was replanned after
 * the manifest was written (`plan_digest` moved on) and the worker refuses the candidate forever —
 * is the same phantom occupancy as an unclaimed leader attempt. On the real machine this is what kept
 * `active_attempts>=1`: a member attempt created at 07:52 for a plan that had been revised since.
 * The sweep only fires on attempts a claim can provably never take, and only after the grace period.
 */
test('an attempt whose plan was revised out from under it is reclaimed once unclaimable', async () => {
 await f.plan([fixtureWork]);
 const outcome = await dispatch();
 const attemptId = await attemptOf(outcome.dispatched[0]!.command_id);
 const lease = (await f.db.query('SELECT id FROM execution_leases WHERE tenant_id=$1 AND attempt_id=$2', [f.actor.tenant, attemptId])).rows[0]!;
 expect(await instance(attemptId)).toMatchObject({ phase: 'created', writable: true, lease_state: 'queued' });

 // Fresh: a claim could still land, so the sweep leaves it alone.
 await ageLease(String(lease.id));
 expect(await reclaimExpiredLeases(f.db)).toEqual([]);

 // The plan is revised after the manifest froze: `plan_digest` differs from the attempt's.
 await f.db.query("UPDATE project_projections SET data=jsonb_set(data,'{plan_digest}','\"revised-after-manifest\"') WHERE tenant_id=$1 AND id=$2", [f.actor.tenant, f.projectId]);
 const reclaimed = await reclaimExpiredLeases(f.db);
 expect(reclaimed).toMatchObject([{ attempt_id: attemptId, role: 'member', reason: 'attempt_unclaimable', released_binding: true }]);
 expect(await instance(attemptId)).toMatchObject({ phase: 'failed', writable: false, lease_state: 'expired', binding_state: 'released' });
 expect(await reclaimExpiredLeases(f.db)).toEqual([]);
});

/** The same workitem stopped being dispatchable (left `ready`/`in_progress`): also unclaimable. */
test('an attempt for a workitem that is no longer dispatchable is reclaimed once unclaimable', async () => {
 await f.plan([fixtureWork]);
 const outcome = await dispatch();
 const attemptId = await attemptOf(outcome.dispatched[0]!.command_id), workitemId = outcome.dispatched[0]!.workitem_id;
 const lease = (await f.db.query('SELECT id FROM execution_leases WHERE tenant_id=$1 AND attempt_id=$2', [f.actor.tenant, attemptId])).rows[0]!;
 await ageLease(String(lease.id));
 await f.db.query("UPDATE project_projections SET data=jsonb_set(data,'{workitems}',(SELECT jsonb_agg(CASE WHEN w->>'id'=$3 THEN jsonb_set(w,'{state}','\"blocked\"') ELSE w END) FROM jsonb_array_elements(data->'workitems') w)) WHERE tenant_id=$1 AND id=$2", [f.actor.tenant, f.projectId, workitemId]);
 const reclaimed = await reclaimExpiredLeases(f.db);
 expect(reclaimed.map(entry => ({ attempt_id: entry.attempt_id, reason: entry.reason }))).toEqual([{ attempt_id: attemptId, reason: 'attempt_unclaimable' }]);
 expect(await instance(attemptId)).toMatchObject({ phase: 'failed', writable: false, lease_state: 'expired', binding_state: 'released' });
});
