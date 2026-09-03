import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import { createHarnessFixture } from './testing.js';
import { buildHarnessApp } from './app.js';
import { HarnessService } from './gateway.js';
import { appendMessage, createConversation } from './conversations.js';
import { ModelQueue } from './model-queue.js';
import type { HarnessLogger } from './context.js';
import { SuperagentFallback, type SuperagentRunner } from './superagent.js';
import type { DecisionProposal } from './decisions.js';

const PROPOSAL: DecisionProposal = { intent: 'deliver_project', decision: 'new_project', project_id: null, team_choice: 'create', team_id: null, proposed_project_name: '队列项目', rationale: '这是新目标，我新建项目并组建新团队承接。', confidence: 0.8, requires_user_confirm: false, alternatives: [] };
type Logged = { event: string; data: Record<string, unknown> };
const SLOW_MODEL_MS = 200, TICK_BUDGET_MS = 50;

function recorder(): { events: Logged[]; logger: HarnessLogger } {
 const events: Logged[] = [];
 const push = (event: string, data: Record<string, unknown>): void => { events.push({ event, data }); };
 return { events, logger: { info: push, warn: push, error: push } };
}

/** A model that takes real wall-clock time and honours the abort signal handed out by the queue. */
function slowRunner(ms: number, onStart: () => void = () => {}): SuperagentRunner {
 return { async decide(_ctx, hooks) {
  onStart();
  await new Promise<void>((resolve, reject) => {
   const timer = setTimeout(resolve, ms), signal = hooks?.signal;
   if (!signal) return;
   const abort = (): void => { clearTimeout(timer); reject(new SuperagentFallback('superagent_aborted')); };
   if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
  });
  return { proposal: { ...PROPOSAL }, assistantText: '慢模型回答。', traces: [], degradeReason: null };
 } };
}

let f: Awaited<ReturnType<typeof createHarnessFixture>>, service: HarnessService, app: ReturnType<typeof buildHarnessApp>;
afterEach(async () => { await service?.drainDecisions(); await app?.close(); await f?.close(); });

interface Options { runner?: SuperagentRunner; queue?: { maxConcurrent?: number; maxQueued?: number; deadlineMs?: number } }
async function start(options: Options = {}): Promise<{ events: Logged[] }> {
 f = await createHarnessFixture();
 const { events, logger } = recorder();
 service = new HarnessService({
  db: f.db, pm: f.pm, tools: f.tools, objects: f.objects, logger,
  ...(options.runner ? { superagent: { engine: 'pi' as const, runner: options.runner } } : {}),
  modelQueue: new ModelQueue({ maxConcurrent: 2, maxQueued: 32, deadlineMs: 5000, ...options.queue, logger }),
 });
 app = buildHarnessApp(service, { internal: { kind: 'api', tenant: f.actor.tenant, id: 'api' } });
 return { events };
}
async function newConversation(): Promise<string> {
 const created = await createConversation(f.db, { tenant: f.actor.tenant, id: f.actor.id }, `conversation-${randomUUID()}`, '队列会话', randomUUID());
 return created.conversation.id;
}
async function send(conversationId: string, text: string): Promise<void> {
 await appendMessage(f.db, f.actor, conversationId, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text, projectRef: null });
}
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

test('admitting a slow decision does not block the control loop, so a revoke tick stays fast', async () => {
 let modelStarted = (): void => {};
 const started = new Promise<void>(resolve => { modelStarted = resolve; });
 await start({ runner: slowRunner(SLOW_MODEL_MS, modelStarted) });
 const conversationId = await newConversation();
 await send(conversationId, '请帮我分析这批实验，给我复现实验报告');

 const admitStart = performance.now();
 await service.processOne('loop');
 const admitMs = performance.now() - admitStart;
 expect(admitMs).toBeLessThan(TICK_BUDGET_MS);
 await started;
 expect(service.modelQueue.stats.running).toBe(1);
 expect(service.decisionsPending).toBe(1);

 // A revoke tick (barrier + policy sync) must not wait for the running model either.
 await service.revoke(f.actor, '*', `revoke-${randomUUID()}`);
 const tickStart = performance.now();
 const ticked = await service.processOne('loop');
 const tickMs = performance.now() - tickStart;
 expect(ticked).toBe(true);
 expect(tickMs).toBeLessThan(TICK_BUDGET_MS);
 console.log(JSON.stringify({ slow_model_ms: SLOW_MODEL_MS, admit_ms: Number(admitMs.toFixed(1)), revoke_tick_ms: Number(tickMs.toFixed(1)) }));
 expect((await f.db.query("SELECT state FROM outbox WHERE kind='RevokePolicy'")).rows.map(row => row.state)).toEqual(['done']);
 expect(service.modelQueue.stats.running).toBe(1);

 await service.drainDecisions();
 expect((await f.db.query('SELECT count(*)::int AS n FROM decisions WHERE conversation_id=$1', [conversationId])).rows[0]).toMatchObject({ n: 1 });
 expect((await f.db.query("SELECT status FROM conversation_messages WHERE conversation_id=$1 AND role='superagent'", [conversationId])).rows[0]).toMatchObject({ status: 'complete' });
});

test('two decisions run concurrently and the third waits in the queue', async () => {
 const { events } = await start({ runner: slowRunner(SLOW_MODEL_MS) });
 const conversations = [await newConversation(), await newConversation(), await newConversation()];
 for (const conversationId of conversations) await send(conversationId, '请帮我分析这批实验，给我复现实验报告');
 for (let i = 0; i < 3; i++) expect(await service.processOne('loop')).toBe(true);
 // Admission is immediate for all three; the queue only runs two of them.
 expect(service.modelQueue.stats).toMatchObject({ running: 2, queued: 1, rejected: 0 });

 await service.drainDecisions();
 expect((await f.db.query('SELECT count(*)::int AS n FROM decisions')).rows[0]).toMatchObject({ n: 3 });
 const metrics = events.filter(entry => entry.event === 'model_task').map(entry => entry.data);
 expect(metrics).toHaveLength(3);
 expect(service.modelQueue.stats).toMatchObject({ running: 0, queued: 0, completed: 3 });
});

test('a full queue rejects the decision, logs model_queue_full and leaves the outbox retryable', async () => {
 const { events } = await start({ runner: slowRunner(SLOW_MODEL_MS), queue: { maxConcurrent: 1, maxQueued: 0, deadlineMs: 5000 } });
 const first = await newConversation(), second = await newConversation();
 await send(first, '请帮我分析这批实验，给我复现实验报告');
 await send(second, '继续上次那个实验复现项目，补充对照组');
 expect(await service.processOne('loop')).toBe(true);
 const rejectedAt = performance.now();
 expect(await service.processOne('loop')).toBe(true);
 expect(performance.now() - rejectedAt).toBeLessThan(TICK_BUDGET_MS);
 expect(service.modelQueue.stats.rejected).toBe(1);
 expect(events.filter(entry => entry.event === 'model_queue_full')).toHaveLength(1);
 await service.drainDecisions();
 expect((await f.db.query("SELECT state,last_error FROM outbox WHERE kind='ConversationDecision' AND state='pending'")).rows[0]).toMatchObject({ last_error: 'model_queue_full' });
});

test('a model that outlives the queue deadline fails with model_timeout', async () => {
 await start({ runner: slowRunner(SLOW_MODEL_MS), queue: { maxConcurrent: 1, maxQueued: 4, deadlineMs: 20 } });
 const conversationId = await newConversation();
 await send(conversationId, '请帮我分析这批实验，给我复现实验报告');
 await service.processOne('loop');
 await service.drainDecisions();
 await sleep(SLOW_MODEL_MS);
 expect(service.modelQueue.stats.timedOut).toBe(1);
 expect((await f.db.query("SELECT state,last_error FROM outbox WHERE kind='ConversationDecision' AND last_error IS NOT NULL")).rows[0]).toMatchObject({ last_error: 'model_timeout' });
});

test('GET /internal/model-queue reports the live queue counters', async () => {
 await start({ runner: slowRunner(SLOW_MODEL_MS) });
 const conversationId = await newConversation();
 const empty = await app.inject({ url: '/internal/model-queue', headers: { authorization: 'Bearer internal' } });
 expect(empty.statusCode).toBe(200);
 expect(empty.json()).toMatchObject({ queued: 0, running: 0, rejected: 0, maxConcurrent: 2 });
 await send(conversationId, '请帮我分析这批实验，给我复现实验报告');
 await service.processOne('loop');
 const busy = (await app.inject({ url: '/internal/model-queue', headers: { authorization: 'Bearer internal' } })).json() as Record<string, number>;
 expect(busy).toMatchObject({ queued: 0, running: 1, rejected: 0, maxConcurrent: 2 });
 expect(await app.inject({ url: '/internal/model-queue', headers: { authorization: 'Bearer scheduler' } })).toMatchObject({ statusCode: 403 });
});