import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createHarnessFixture } from '../../harness/src/testing.js';
import { buildHarnessApp } from '../../harness/src/app.js';
import { HarnessService } from '../../harness/src/gateway.js';
import type { DecisionProposal } from '../../harness/src/decisions.js';
import type { SuperagentOutcome, SuperagentRunner } from '../../harness/src/superagent.js';
import { buildApiApp } from './app.js';
import { StaticTokenAuthenticator } from './auth.js';
import { HarnessHttpError, type HarnessClient } from './client.js';

let f: Awaited<ReturnType<typeof createHarnessFixture>>, internal: ReturnType<typeof buildHarnessApp>, api: ReturnType<typeof buildApiApp>;
let service: HarnessService, release: () => void, streaming: Promise<void>, pending: Promise<unknown>[] = [];
const auth = { authorization: 'Bearer user' }, json = { ...auth, 'content-type': 'application/json' };

const PROPOSAL: DecisionProposal = { intent: 'deliver_project', decision: 'new_project', project_id: null, team_choice: 'create', team_id: null, proposed_project_name: '流式项目', rationale: '这是新目标，我新建项目并组建新团队承接。', confidence: 0.8, requires_user_confirm: false, alternatives: [] };

beforeEach(async () => {
  f = await createHarnessFixture();
  // The runner streams the first half, then waits for the test to release it so SSE can observe a partial reply.
  const deferred: { open?: () => void; delta?: () => void } = {};
  const gate = new Promise<void>(resolve => { deferred.open = resolve; });
  release = () => deferred.open?.();
  streaming = new Promise<void>(resolve => { deferred.delta = resolve; });
  pending = [];
  const runner: SuperagentRunner = {
    async decide(_ctx, hooks): Promise<SuperagentOutcome> {
      hooks?.onDelta?.('第一段回答。');
      await new Promise(resolve => setTimeout(resolve, 100));
      deferred.delta?.();
      await gate;
      hooks?.onDelta?.('第二段回答。');
      return { proposal: { ...PROPOSAL }, assistantText: '第一段回答。第二段回答。', traces: [], degradeReason: null };
    },
  };
  service = new HarnessService({ db: f.db, pm: f.pm, tools: f.tools, objects: f.objects, superagent: { engine: 'pi', runner } });
  internal = buildHarnessApp(service, { internal: { kind: 'api', tenant: f.actor.tenant, id: 'api' } });
  const client: HarnessClient = { async request<T>(method: 'GET' | 'POST', path: string, body?: unknown) { const response = await internal.inject({ method, url: path, headers: body === undefined ? { authorization: 'Bearer internal' } : { authorization: 'Bearer internal', 'content-type': 'application/json' }, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) }); const data = response.json(); if (response.statusCode >= 400) throw new HarnessHttpError(response.statusCode, data); return data as T; } };
  api = buildApiApp({ harness: { tenant: client }, auth: new StaticTokenAuthenticator({ user: f.actor, other: { ...f.actor, id: 'other' }, foreign: { ...f.actor, tenant: 'foreign' } }), webhooks: {}, ssePollMs: 20 });
});
afterEach(async () => { release(); await Promise.allSettled(pending); await api.close(); await internal.close(); await f.close(); });

const sseEvents = (body: string) => [...body.matchAll(/^id: (\d+)\nevent: (\S+)\ndata: (.+)$/gm)].map(match => ({ id: Number(match[1]), kind: match[2], data: JSON.parse(match[3]!) as Record<string, unknown> }));
type MessagePage = { items: { role: string; content: string; status: string }[] };

async function startConversation(text = '请帮我做一个实验分析项目'): Promise<{ id: string; dispatch: Promise<unknown> }> {
  const created = (await api.inject({ method: 'POST', url: '/v1/conversations', headers: { ...json, 'idempotency-key': randomUUID() }, payload: { title: '流式会话' } })).json() as { id: string };
  expect((await api.inject({ method: 'POST', url: `/v1/conversations/${created.id}/messages`, headers: { ...json, 'idempotency-key': randomUUID() }, payload: { client_message_id: randomUUID(), text } })).statusCode).toBe(202);
  const dispatch = service.processOne('sse-stream');
  pending.push(dispatch);
  await streaming;
  return { id: created.id, dispatch };
}

test('SSE replays conversation events incrementally and finishes with message.completed', async () => {
  const { id, dispatch } = await startConversation();
  const partial = await api.inject({ url: `/v1/conversations/${id}/events?once=1`, headers: auth });
  expect(partial.headers['content-type']).toContain('text/event-stream');
  const first = sseEvents(partial.body);
  expect(first.map(event => event.kind)).toEqual(['message.created', 'message.created', 'message.delta']);
  expect(first.map(event => event.id)).toEqual([1, 2, 3]);
  expect(first.at(-1)!.data).toMatchObject({ delta: '第一段回答。' });
  expect(first[1]!.data).toMatchObject({ message: { role: 'superagent', content: '', status: 'streaming' } });
  expect(partial.body).not.toContain('message.completed');
  expect(((await api.inject({ url: `/v1/conversations/${id}/messages`, headers: auth })).json() as MessagePage).items.at(-1)).toMatchObject({ role: 'superagent', content: '', status: 'streaming' });

  release();
  await dispatch;
  await service.drainDecisions();
  const resumed = await api.inject({ url: `/v1/conversations/${id}/events?once=1`, headers: { ...auth, 'last-event-id': '3' } });
  const rest = sseEvents(resumed.body);
  expect(rest.map(event => event.id)).toEqual([4, 5, 6]);
  expect(rest.map(event => event.kind)).toEqual(['message.delta', 'decision.recorded', 'message.completed']);
  expect(rest[0]!.data).toMatchObject({ delta: '第二段回答。' });
  expect(rest[2]!.data).toMatchObject({ message: { content: '第一段回答。第二段回答。', status: 'complete' }, fallback_reason: null });
  expect(rest[2]!.data.decision_id).toEqual(rest[1]!.data.decision_id);
  expect(resumed.body).not.toContain('id: 3\n');

  const final = (await api.inject({ url: `/v1/conversations/${id}/messages`, headers: auth })).json() as MessagePage;
  expect(final.items.map(item => [item.role, item.status])).toEqual([['user', 'complete'], ['superagent', 'complete']]);
  expect(final.items.at(-1)!.content).toBe('第一段回答。第二段回答。');
});

test('streaming events and messages stay inside the owning tenant and actor', async () => {
  const { id, dispatch } = await startConversation();
  expect((await api.inject({ url: `/v1/conversations/${id}/events?once=1`, headers: { authorization: 'Bearer other' } })).statusCode).toBe(404);
  expect((await api.inject({ url: `/v1/conversations/${id}/messages`, headers: { authorization: 'Bearer other' } })).statusCode).toBe(404);
  expect((await api.inject({ url: `/v1/conversations/${id}/events?once=1`, headers: { authorization: 'Bearer foreign' } })).statusCode).toBe(403);
  expect((await api.inject({ url: `/v1/conversations/${randomUUID()}/events?once=1`, headers: auth })).statusCode).toBe(404);
  expect((await api.inject({ url: `/v1/conversations/${id}/events` })).statusCode).toBe(401);
  release();
  await dispatch;
  await service.drainDecisions();
});