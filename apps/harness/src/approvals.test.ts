import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import type { ExecutionLease, ProjectProjection } from '@harness/contracts';
import type { DbRow } from '@harness/db';
import { createHarnessFixture, fixtureWork, operationInput } from './testing.js';
import { HarnessService } from './gateway.js';
import { buildHarnessApp } from './app.js';
import { computeReadySet, loadDispatchInput, revalidateCandidate } from './dispatch/ready-set.js';

const OWNER = 'loop';
let f: Awaited<ReturnType<typeof createHarnessFixture>> | undefined;
afterEach(async () => { await f?.close(); f = undefined; });

const events = async (kind: string): Promise<Record<string, unknown>[]> =>
 (await f!.db.query('SELECT data FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind=$3 ORDER BY seq', [f!.actor.tenant, f!.projectId, kind])).rows.map(row => row.data as Record<string, unknown>);
const policyRow = async (): Promise<{ mode: string | null; version: number; epoch: number; barrier: boolean }> =>
 (await f!.db.query("SELECT mode,version,epoch,barrier FROM policy_projections WHERE tenant_id=$1 AND scope=$2", [f!.actor.tenant, f!.projectId])).rows[0] as { mode: string | null; version: number; epoch: number; barrier: boolean };
const projection = async (): Promise<ProjectProjection> => (await f!.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [f!.actor.tenant, f!.projectId])).rows[0]!.data as ProjectProjection;
const settleCommand = async (commandId: string): Promise<string> => {
 for (let i = 0; i < 40; i++) {
  const status = String((await f!.db.query('SELECT status FROM commands WHERE id=$1', [commandId])).rows[0]?.status);
  if (!['accepted', 'awaiting_pm', 'running'].includes(status)) return status;
  if (!await f!.service.processOne(OWNER)) break;
 }
 return String((await f!.db.query('SELECT status FROM commands WHERE id=$1', [commandId])).rows[0]?.status);
};
const tick = async () => (await f!.service.tickReadyDispatch(OWNER, f!.actor.tenant, [f!.projectId]))[0]!;
const request = (overrides: Record<string, unknown> = {}) =>
 ({ workitem_id: 'work', actions: ['execute', 'save'], targets: ['work', 'job1'], ttl_seconds: 600, reason: '执行 work 的 save 步骤', ...overrides });

test('a RequestApproval persists a real request, presents, and approving it wakes the blocked dispatch', async () => {
 f = await createHarnessFixture();
 await f.plan([fixtureWork]);
 await f.service.setPolicy(f.actor, f.projectId, 'request_approval', 1, 'request-mode');
 const submitted = await f.service.requestApproval(f.actor, f.projectId, request(), 'request-1');
 expect(await settleCommand(String(submitted.id))).toBe('confirmed');
 const rows = await f.service.approvalRequests(f.actor.tenant, f.projectId);
 expect(rows).toHaveLength(1);
 const row = rows[0]!;
 expect(row).toMatchObject({ state: 'requested', workitem_id: 'work', project_id: f.projectId, plan_digest: (await projection()).plan_digest });
 expect(row.actions).toEqual(['execute', 'save']);
 expect(row.targets).toEqual(['work', 'job1']);
 // The PM persisted its own authoritative record instead of an empty `break`.
 expect([...f.pm.requests.values()]).toHaveLength(1);
 expect(await events('approval.requested')).toHaveLength(1);
 expect((await f.db.query("SELECT count(*)::int AS n FROM mailbox WHERE kind='ApprovalRequested'")).rows[0]?.n).toBe(1);
 // Idempotent on (project, workitem, plan_digest): the same ask twice does not fork a second request.
 const again = await f.service.requestApproval(f.actor, f.projectId, request(), 'request-2');
 expect(await settleCommand(String(again.id))).toBe('confirmed');
 expect(await f.service.approvalRequests(f.actor.tenant, f.projectId)).toHaveLength(1);
 // A different scope under the same identity is a conflict, not a silent overwrite.
 const conflicting = await f.service.requestApproval(f.actor, f.projectId, request({ targets: ['work', 'job2'] }), 'request-3');
 expect(await settleCommand(String(conflicting.id))).toBe('outcome_unknown');
 expect(await f.service.approvalRequests(f.actor.tenant, f.projectId)).toHaveLength(1);
 // Nothing may dispatch before the approver decides.
 const blocked = await tick();
 expect(blocked.dispatched).toHaveLength(0);
 expect(blocked.skipped).toContainEqual(expect.objectContaining({ workitem_id: 'work', reason: 'approval_required', next_action: 'approve_request', approval_request_id: String(row.id) }));
 // Decision requires the presented step.
 await expect(f.service.decideApprovalRequest(f.actor, String(row.id), 'approved')).rejects.toMatchObject({ code: 'approval_request_not_presented' });
 expect(await f.service.presentApprovalRequest(f.actor, String(row.id), { summary: '执行 work' })).toMatchObject({ state: 'presented' });
 expect(await events('approval.presented')).toHaveLength(1);
 const decided = await f.service.decideApprovalRequest(f.actor, String(row.id), 'approved');
 expect(decided.request.state).toBe('approved');
 expect(decided.approval_id).toBe(String(row.id));
 expect((await f.db.query('SELECT id FROM approvals WHERE tenant_id=$1 AND project_id=$2', [f.actor.tenant, f.projectId])).rowCount).toBe(1);
 expect(await events('approval.approved')).toHaveLength(1);
 // The approval is what unblocked the dispatch: same tick, now admitted by scope.
 const woken = await tick();
 expect(woken.dispatched.map(entry => entry.workitem_id)).toEqual(['work']);
 expect(woken.dispatched[0]?.status).toBe('confirmed');
 expect((await f.db.query("SELECT phase FROM attempts WHERE tenant_id=$1", [f.actor.tenant])).rows).toHaveLength(1);
});

test('a rejected request keeps the dispatch blocked and requires a reason', async () => {
 f = await createHarnessFixture();
 await f.plan([fixtureWork]);
 await f.service.setPolicy(f.actor, f.projectId, 'request_approval', 1, 'request-mode');
 const submitted = await f.service.requestApproval(f.actor, f.projectId, request(), 'request-1');
 await settleCommand(String(submitted.id));
 const row = (await f.service.approvalRequests(f.actor.tenant, f.projectId))[0]!;
 await f.service.presentApprovalRequest(f.actor, String(row.id), { summary: 'scope too wide' });
 await expect(f.service.decideApprovalRequest(f.actor, String(row.id), 'rejected')).rejects.toMatchObject({ code: 'approval_reason_required' });
 const decided = await f.service.decideApprovalRequest(f.actor, String(row.id), 'rejected', { reason: 'scope too wide' });
 expect(decided.request.state).toBe('rejected');
 expect(decided.approval_id).toBeNull();
 expect((await f.db.query('SELECT id FROM approvals')).rowCount).toBe(0);
 expect(await events('approval.rejected')).toHaveLength(1);
 expect((await tick()).dispatched).toHaveLength(0);
});

test('a request past expires_at cannot be approved and is recorded as approval_expired', async () => {
 f = await createHarnessFixture();
 await f.plan([fixtureWork]);
 await f.service.setPolicy(f.actor, f.projectId, 'request_approval', 1, 'request-mode');
 const submitted = await f.service.requestApproval(f.actor, f.projectId, request({ ttl_seconds: 60 }), 'request-1');
 await settleCommand(String(submitted.id));
 const row = (await f.service.approvalRequests(f.actor.tenant, f.projectId))[0]!;
 await f.service.presentApprovalRequest(f.actor, String(row.id), { summary: 'late approver' });
 await f.db.query("UPDATE approval_requests SET expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND id=$2", [f.actor.tenant, String(row.id)]);
 await expect(f.service.decideApprovalRequest(f.actor, String(row.id), 'approved')).rejects.toMatchObject({ code: 'approval_request_expired' });
 expect((await f.service.approvalRequests(f.actor.tenant, f.projectId))[0]).toMatchObject({ state: 'expired' });
 expect(await events('approval_expired')).toHaveLength(1);
 // No approval row exists, so the dispatch stays blocked.
 expect((await f.db.query('SELECT id FROM approvals')).rowCount).toBe(0);
 expect((await tick()).dispatched).toHaveLength(0);
});

test('revoking lists in-flight dispatches, refuses new dispatches at dequeue, and only an epoch-fenced lift unfreezes', async () => {
 f = await createHarnessFixture();
 await f.plan([fixtureWork, { ...fixtureWork, id: 'other', title: '其他工作项', actions: [] }]);
 const { lane } = await f.assigned();
 const lease: ExecutionLease = await f.lease();
 f.tools.execute = async () => { throw new Error('response lost after dispatch'); };
 const dispatchInput = operationInput(lease);
 const unknown = await f.service.proposeOperation(f.actor.tenant, 'worker', dispatchInput);
 expect(unknown.disposition).toBe('outcome_unknown');
 const inFlight = await f.service.inFlightDispatches(f.actor.tenant, f.projectId);
 expect(inFlight).toHaveLength(1);
 // Dequeue revalidation: the same candidate is legal before the revoke and refused after it.
 const snapshot = await loadDispatchInput(f.service, f.actor.tenant, f.projectId);
 const candidate = computeReadySet(snapshot, 2).ready.find(entry => entry.workitem_id === 'other')!;
 expect(await revalidateCandidate(f.service, f.actor.tenant, f.projectId, candidate, { plan_digest: snapshot.plan_digest, policy: snapshot.policy })).toBeNull();
 const barrier = await f.service.revoke(f.actor, f.projectId, 'revoke-1');
 expect(await revalidateCandidate(f.service, f.actor.tenant, f.projectId, candidate, { plan_digest: snapshot.plan_digest, policy: snapshot.policy })).toBe('revocation_barrier');
 expect(barrier.state).toBe('revocation_pending');
 const listed = barrier.in_flight as { effect_id: string; action: string; target: string; possibly_in_flight: boolean }[];
 expect(listed).toHaveLength(1);
 expect(listed[0]).toMatchObject({ effect_id: dispatchInput.effect_id, action: 'save', target: 'job1', possibly_in_flight: true });
 // Repeating the revoke is idempotent and still reports the same in-flight set.
 expect(await f.service.revoke(f.actor, f.projectId, 'revoke-1')).toMatchObject({ id: barrier.id, in_flight: listed });
 // The linearization point itself is fenced too: a direct assignment is refused.
 await expect(f.service.assign(f.a, f.projectId, { member_id: f.team.memberId, workitem_id: 'other', work_revision: 1, holder: 'leader-pod', leader_epoch: Number(lane.epoch), request_id: randomUUID() })).rejects.toThrow('revocation_barrier');
 expect((await f.db.query("SELECT count(*)::int AS n FROM commands WHERE tenant_id=$1 AND kind='AssignWorkItem'", [f.actor.tenant])).rows[0]?.n).toBe(0);
 expect((await tick()).dispatched).toHaveLength(0);
 // Lifting is explicit and epoch-fenced: the epoch the UI read before the last revoke is invalid.
 const current = await policyRow();
 expect(current.barrier).toBe(true);
 await expect(f.service.setPolicy(f.actor, f.projectId, 'full_access', current.version, 'lift-stale', { liftBarrier: true, expectedEpoch: current.epoch - 1 })).rejects.toMatchObject({ code: 'revocation_epoch_changed' });
 expect((await policyRow()).barrier).toBe(true);
 const lifted = await f.service.setPolicy(f.actor, f.projectId, 'full_access', current.version, 'lift', { liftBarrier: true, expectedEpoch: current.epoch });
 expect(lifted.barrier).toBe(false);
 expect((await f.db.query("SELECT state FROM barriers WHERE tenant_id=$1 AND id=$2", [f.actor.tenant, String(barrier.id)])).rows[0]?.state).toBe('confirmed');
 expect(await events('RevocationLifted')).toHaveLength(1);
 const resumed = await tick();
 expect(resumed.dispatched.map(entry => entry.workitem_id)).toEqual(['other']);
});
test('the API presents and decides a request, and only then admits the dispatch', async () => {
 f = await createHarnessFixture();
 await f.plan([fixtureWork]);
 await f.service.setPolicy(f.actor, f.projectId, 'request_approval', 1, 'request-mode');
 const app = buildHarnessApp(f.service, { internal: { kind: 'api', tenant: f.actor.tenant, id: 'api' } });
 const json = { authorization: 'Bearer internal', 'content-type': 'application/json' };
 try {
  const asked = await app.inject({ method: 'POST', url: `/internal/projects/${f.projectId}/approval-requests`, headers: json, payload: JSON.stringify({ actor: f.actor, idempotency_key: 'api-request-1', request: request() }) });
  expect(asked.statusCode).toBe(200);
  expect(await settleCommand(String((asked.json() as { command_id: string }).command_id))).toBe('confirmed');
  const listed = (await app.inject({ method: 'GET', url: `/internal/projects/${f.projectId}/approval-requests?state=requested`, headers: json })).json() as { requests: Record<string, unknown>[] };
  expect(listed.requests).toHaveLength(1);
  const requestId = String(listed.requests[0]!.id);
  // Unpresented requests are not decidable through the API either.
  const premature = await app.inject({ method: 'POST', url: `/internal/approval-requests/${requestId}/decide`, headers: json, payload: JSON.stringify({ actor: f.actor, decision: 'approved' }) });
  expect(premature.statusCode).toBe(409);
  expect(premature.json()).toMatchObject({ error: 'approval_request_not_presented' });
  const presented = await app.inject({ method: 'POST', url: `/internal/approval-requests/${requestId}/present`, headers: json, payload: JSON.stringify({ actor: f.actor, presentation: { summary: '执行 work 的 save 步骤' } }) });
  expect(presented.statusCode).toBe(200);
  expect(presented.json()).toMatchObject({ state: 'presented' });
  const decided = await app.inject({ method: 'POST', url: `/internal/approval-requests/${requestId}/decide`, headers: json, payload: JSON.stringify({ actor: f.actor, decision: 'approved' }) });
  expect(decided.statusCode).toBe(200);
  expect(decided.json()).toMatchObject({ approval_id: requestId });
  const woken = await tick();
  expect(woken.dispatched.map(entry => entry.workitem_id)).toEqual(['work']);
 } finally { await app.close(); }
});
