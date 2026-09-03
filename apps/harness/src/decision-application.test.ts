import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createHarnessFixture } from './testing.js';
import { buildHarnessApp } from './app.js';
import { decisionApplicationOutcome, recordDecisionApplication, settleDecisionApplications } from './decision-application.js';
let f: Awaited<ReturnType<typeof createHarnessFixture>>, app: ReturnType<typeof buildHarnessApp>;
const json = { authorization: 'Bearer internal', 'content-type': 'application/json' };
beforeEach(async () => { f = await createHarnessFixture(); app = buildHarnessApp(f.service, { internal: { kind: 'api', tenant: f.actor.tenant, id: 'api' } }); });
afterEach(async () => { await app.close(); await f.close(); });
async function conversation(title = '决策应用'): Promise<string> {
 const response = await app.inject({ method: 'POST', url: '/internal/conversations', headers: json, payload: JSON.stringify({ actor: f.actor, idempotency_key: randomUUID(), title }) });
 expect(response.statusCode).toBe(201); return (response.json() as { id: string }).id;
}
async function message(conversationId: string, text: string): Promise<void> {
 const response = await app.inject({ method: 'POST', url: `/internal/conversations/${conversationId}/messages`, headers: json, payload: JSON.stringify({ actor: f.actor, idempotency_key: randomUUID(), client_message_id: randomUUID(), text }) });
 expect(response.statusCode).toBe(202);
}
async function dispatch(): Promise<void> { for (let round = 0; round < 3; round++) { for (let i = 0; i < 20; i++) if (!await f.service.processOne('decision-application-test')) break; await f.service.modelQueue.idle(); } }
async function decision(conversationId: string): Promise<{ id: string; decision: string; status: string; project_id: string | null; command_id: string | null }> {
 return (await f.db.query('SELECT id,decision,status,project_id,command_id FROM decisions WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY created_at DESC', [f.actor.tenant, conversationId])).rows[0] as { id: string; decision: string; status: string; project_id: string | null; command_id: string | null };
}
async function events(projectId: string) { return (await f.service.repo.readPublicEvents(f.actor.tenant, projectId, 0, 50)).items; }

test('decisionApplicationOutcome maps the three persisted states and skips proposals', () => {
 expect(decisionApplicationOutcome({ status: 'proposed', project_id: null, application_error: null })).toBeNull();
 expect(decisionApplicationOutcome({ status: 'accepted', project_id: 'p', application_error: null })).toEqual({ state: 'applied', error: null });
 expect(decisionApplicationOutcome({ status: 'accepted', project_id: null, application_error: null })).toEqual({ state: 'unknown', error: 'application_outcome_unrecorded' });
 expect(decisionApplicationOutcome({ status: 'overridden', project_id: 'p', application_error: null })).toEqual({ state: 'applied', error: null });
 expect(decisionApplicationOutcome({ status: 'proposed', project_id: null, application_error: 'project_creation_forbidden' })).toEqual({ state: 'not_applied', error: 'project_creation_forbidden' });
});

test('override persists one applied outcome and one public event, replays stay idempotent', async () => {
 const conversationId = await conversation();
 await message(conversationId, '继续上次那个实验复现项目，补充对照组');
 await dispatch();
 const proposal = await decision(conversationId);
 expect(proposal).toMatchObject({ decision: 'attach_to_existing', status: 'proposed' });
 expect(await events(f.projectId)).toHaveLength(0);
 const body = { actor: f.actor, idempotency_key: 'override-1', choice: 'attach_to_existing', project_id: f.projectId, reason: '确认附加到该项目' };
 const first = await app.inject({ method: 'POST', url: `/internal/decisions/${proposal.id}/override`, headers: json, payload: JSON.stringify(body) });
 expect(first.statusCode).toBe(200);
 const row = (await f.db.query('SELECT attempts,applied_at,application_error,unknown_state FROM decisions WHERE tenant_id=$1 AND id=$2', [f.actor.tenant, proposal.id])).rows[0]!;
 expect(row).toMatchObject({ attempts: 1, applied_at: expect.any(Date), application_error: null, unknown_state: false });
 const written = await events(f.projectId);
 expect(written).toHaveLength(1);
 expect(written[0]).toMatchObject({ kind: 'decision.overridden', data: { decision_id: proposal.id, status: 'overridden', application_step: 'overridden', project_id: f.projectId } });
 const replay = await app.inject({ method: 'POST', url: `/internal/decisions/${proposal.id}/override`, headers: json, payload: JSON.stringify(body) });
 expect(replay.statusCode).toBe(200);
 expect(await events(f.projectId)).toHaveLength(1);
});

test('an unconfirmed proposal records no application; the confirmed decision is applied once with a gapless cursor', async () => {
 const conversationId = await conversation();
 await message(conversationId, '新建一个项目，把这批实验结果复现一遍');
 await dispatch();
 const proposal = await decision(conversationId);
 // Option C: the turn only proposes; nothing ran, so there is no application to settle.
 expect(proposal).toMatchObject({ decision: 'new_project', status: 'proposed', project_id: null, command_id: null });
 expect((await f.db.query('SELECT applied_at,unknown_state FROM decisions WHERE tenant_id=$1 AND id=$2', [f.actor.tenant, proposal.id])).rows[0]).toMatchObject({ applied_at: null, unknown_state: false });
 expect(await settleDecisionApplications(f.db, f.service.repo)).toEqual({ settled: 0, failed: 0 });

 // The explicit confirmation provisions the sandbox project and records the applied outcome itself.
 const confirmed = await app.inject({ method: 'POST', url: `/internal/decisions/${proposal.id}/confirm`, headers: json, payload: JSON.stringify({ actor: f.actor, idempotency_key: 'confirm-application-1' }) });
 expect(confirmed.statusCode).toBe(200);
 const applied = await decision(conversationId);
 expect(applied).toMatchObject({ decision: 'new_project', status: 'accepted' });
 expect(applied.project_id).toEqual(expect.any(String));
 expect((await f.db.query('SELECT applied_at FROM decisions WHERE tenant_id=$1 AND id=$2', [f.actor.tenant, applied.id])).rows[0]?.applied_at).toBeInstanceOf(Date);
 const written = await events(String(applied.project_id));
 expect(written.map(item => Number(item.seq))).toEqual(written.map((_, index) => index + 1));
 expect(written.some(item => item.kind === 'decision.applied' && (item.data as { decision_id: string }).decision_id === applied.id)).toBe(true);
 expect(await settleDecisionApplications(f.db, f.service.repo)).toEqual({ settled: 0, failed: 0 });

 const unknownConversation = await conversation('未知结果');
 await message(unknownConversation, '新建一个项目，把这批实验结果复现一遍');
 await dispatch();
 // Option C: nothing is applied from a proposal, so the unknown-outcome case starts from a confirmation
 // whose writer crashed before it could record the outcome.
 const unknownProposal = await decision(unknownConversation);
 expect(unknownProposal).toMatchObject({ decision: 'new_project', status: 'proposed', project_id: null });
 expect((await app.inject({ method: 'POST', url: `/internal/decisions/${unknownProposal.id}/confirm`, headers: json, payload: JSON.stringify({ actor: f.actor, idempotency_key: 'confirm-application-2' }) })).statusCode).toBe(200);
 const unknown = await decision(unknownConversation);
 expect(unknown).toMatchObject({ status: 'accepted' });
 await f.db.query('UPDATE decisions SET command_id=NULL,project_id=NULL,applied_at=NULL WHERE tenant_id=$1 AND id=$2', [f.actor.tenant, unknown.id]);
 // The crashed writer left neither an outcome nor a stream row behind.
 await f.db.query("DELETE FROM public_stream_events WHERE tenant_id=$1 AND data->>'decision_id'=$2", [f.actor.tenant, unknown.id]);
 expect(await recordDecisionApplication(f.db, f.service.repo, { tenant: f.actor.tenant, actor: 'scheduler', correlation: `decision:${unknown.id}` }, { ...unknown, project_id: null, tenant_id: f.actor.tenant, conversation_id: unknownConversation, team_id: null, application_error: null })).toBe(true);
 const unknownRow = (await f.db.query('SELECT attempts,applied_at,application_error,unknown_state FROM decisions WHERE tenant_id=$1 AND id=$2', [f.actor.tenant, unknown.id])).rows[0]!;
 expect(unknownRow).toMatchObject({ applied_at: null, application_error: 'application_outcome_unrecorded', unknown_state: true });
 expect((await f.db.query("SELECT count(*)::int AS n FROM public_stream_events WHERE tenant_id=$1 AND kind='decision.applied' AND data->>'decision_id'=$2", [f.actor.tenant, unknown.id])).rows[0]?.n).toBe(1);
 expect(await settleDecisionApplications(f.db, f.service.repo)).toEqual({ settled: 0, failed: 0 });
});