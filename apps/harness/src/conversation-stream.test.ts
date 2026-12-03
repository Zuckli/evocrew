import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import type { AgentSession, CreateAgentSessionOptions, ModelRuntime, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { createHarnessFixture, fixtureWork, settle } from './testing.js';
import { HarnessService } from './gateway.js';
import { appendMessage, createConversation } from './conversations.js';
import { PiSuperagent, type SuperagentRunner, type SuperagentSessionFactory } from './superagent.js';
import { appendConversationEvent, completeStreamingReply, failStreamingReply, listConversationEvents, prepareConversationEvents, startStreamingReply } from './conversation-events.js';
import { inspectProjectsStatus, projectStatusCard } from './decisions.js';
import { buildHarnessApp } from './app.js';
import { HttpHarnessClient } from '../../api/src/client.js';
import { FakePiEngine } from '../../worker/src/engine.js';
import { PiWorker } from '../../worker/src/worker.js';
import type { DbRow } from '@harness/db';

type Invoke = (name: string, args: unknown) => Promise<unknown>;

/** 120 chunks of 6 characters: many more tokens than the 24-character delta threshold. */
const CHUNKS = Array.from({ length: 120 }, (_, index) => `片段${String(index).padStart(3, '0')}·`);

/** Session double that replays assistant text deltas through the subscribe() event stream. */
function streamingFactory(chunks: string[], options: { chunkDelayMs?: number } = {}): SuperagentSessionFactory {
  return async (sessionOptions: CreateAgentSessionOptions) => {
    type Listener = (event: unknown) => void;
    const listeners: Listener[] = [];
    const definitions = sessionOptions.customTools ?? [];
    const call: Invoke = async (name, args) => {
      const definition = definitions.find((item: ToolDefinition) => item.name === name);
      if (!definition) throw new Error(`missing tool ${name}`);
      return definition.execute('test-call', args as never, undefined, undefined, {} as never);
    };
    const session = {
      model: sessionOptions.model,
      getLastAssistantText: () => chunks.join(''),
      subscribe(listener: Listener) { listeners.push(listener); return () => { const index = listeners.indexOf(listener); if (index >= 0) listeners.splice(index, 1); }; },
      async prompt() {
        await call('propose_decision', { decision: 'new_project', project_name: '流式项目', rationale: '这是新目标，我新建项目并组建新团队承接。', confidence: 0.8 });
        for (const delta of chunks) {
          for (const listener of [...listeners]) listener({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } });
          if (options.chunkDelayMs) await new Promise(resolve => setTimeout(resolve, options.chunkDelayMs));
        }
      },
      async bindExtensions() {},
      async waitForIdle() {},
      async abort() {},
      dispose() {},
    };
    return { session: session as unknown as AgentSession };
  };
}

const fakeRuntime = (): ModelRuntime => ({ getModel: () => ({ id: 'test-model', provider: 'test' }) }) as unknown as ModelRuntime;

function piRunner(factory: SuperagentSessionFactory): SuperagentRunner {
  return new PiSuperagent({ model: { provider: 'test', id: 'test-model' }, runtime: fakeRuntime(), workspaceRoot: `.data/test-stream-${randomUUID()}`, timeoutMs: 10000 }, factory);
}

async function fixture(runner: SuperagentRunner) {
  const f = await createHarnessFixture();
  const service = new HarnessService({ db: f.db, pm: f.pm, tools: f.tools, objects: f.objects, superagent: { engine: 'pi', runner } });
  const conversation = await createConversation(f.db, { tenant: f.actor.tenant, id: f.actor.id }, `conversation-${randomUUID()}`, '流式会话', randomUUID());
  await appendMessage(f.db, f.actor, conversation.conversation.id, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text: '请帮我做一个实验分析项目', projectRef: null });
  const dispatch = async () => settle(service, 'stream-test');
  return { f, service, conversationId: conversation.conversation.id, dispatch };
}

async function eventRows(f: Awaited<ReturnType<typeof createHarnessFixture>>, conversationId: string): Promise<DbRow[]> {
  return (await f.db.query('SELECT seq,kind,data FROM conversation_events WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY seq', [f.actor.tenant, conversationId])).rows;
}
const kinds = (rows: DbRow[]): string[] => rows.map(row => String(row.kind));
const deltas = (rows: DbRow[]): string[] => rows.filter(row => row.kind === 'message.delta').map(row => String((row.data as { delta: string }).delta));

test('streaming reply stores ordered, contiguous events with throttled deltas and one final completion', async () => {
  const { f, conversationId, dispatch } = await fixture(piRunner(streamingFactory(CHUNKS)));
  try {
    await dispatch();
    const rows = await eventRows(f, conversationId);
    const ordering = kinds(rows);
    expect(ordering.slice(0, 2)).toEqual(['message.created', 'message.created']);
    expect(ordering.at(-1)).toBe('message.completed');
    expect(ordering.filter(kind => kind === 'decision.recorded')).toHaveLength(1);
    expect(ordering.filter(kind => kind === 'message.created')).toHaveLength(2);
    expect(ordering.filter(kind => !['message.created', 'message.delta', 'message.completed', 'decision.recorded'].includes(kind))).toEqual([]);
    expect(ordering.filter(kind => kind === 'message.delta').length).toBeGreaterThanOrEqual(2);
    expect(rows.map(row => Number(row.seq))).toEqual(rows.map((_row, index) => index + 1));

    const created = rows.filter(row => row.kind === 'message.created').map(row => row.data as { message: { role: string; content: string; status: string } });
    expect(created[0]?.message).toMatchObject({ role: 'user', content: '请帮我做一个实验分析项目', status: 'complete' });
    expect(created[1]?.message).toMatchObject({ role: 'superagent', content: '', status: 'streaming' });

    const deltaChunks = deltas(rows);
    expect(deltaChunks.length).toBeGreaterThanOrEqual(2);
    expect(deltaChunks.length).toBeLessThan(CHUNKS.length / 2 + 2);
    expect(deltaChunks.every(chunk => chunk.length > 0)).toBe(true);
    expect(deltaChunks.join('')).toBe(CHUNKS.join(''));

    const decision = (await f.db.query('SELECT * FROM decisions WHERE tenant_id=$1 AND conversation_id=$2', [f.actor.tenant, conversationId])).rows[0]!;
    const completed = rows.at(-1)!.data as { message: { content: string; status: string; decision_id: string }; decision_id: string; fallback_reason: string | null };
    expect(completed).toMatchObject({ decision_id: decision.id, fallback_reason: null });
    expect(completed.message).toMatchObject({ content: CHUNKS.join(''), status: 'complete', decision_id: decision.id });

    const stored = (await f.db.query("SELECT * FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='superagent'", [f.actor.tenant, conversationId])).rows;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ content: CHUNKS.join(''), status: 'complete' });
  } finally { await f.close(); }
});

test('the rules engine still emits message.completed but never streams deltas', async () => {
  const f = await createHarnessFixture();
  const service = new HarnessService({ db: f.db, pm: f.pm, tools: f.tools, objects: f.objects, superagent: { engine: 'rules', fallbackReason: null } });
  const conversation = await createConversation(f.db, { tenant: f.actor.tenant, id: f.actor.id }, `conversation-${randomUUID()}`, '规则会话', randomUUID());
  await appendMessage(f.db, f.actor, conversation.conversation.id, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text: '请帮我做一个实验分析项目', projectRef: null });
  try {
    await settle(service, 'rules-stream');
    const rows = await eventRows(f, conversation.conversation.id);
    expect(kinds(rows).filter(kind => kind === 'message.delta')).toEqual([]);
    expect(kinds(rows)).toEqual(['message.created', 'message.created', 'decision.recorded', 'message.completed']);
    const completed = rows.at(-1)!.data as { message: { content: string; status: string; decision_id: string }; decision_id: string };
    expect(completed.message.status).toBe('complete');
    expect(completed.message.content.length).toBeGreaterThan(0);
    expect(completed.decision_id).toBe(completed.message.decision_id);
  } finally { await f.close(); }
});

test('legacy conversations replay stored messages as synthetic events and backfill exactly once', async () => {
  const f = await createHarnessFixture();
  const conversation = await createConversation(f.db, { tenant: f.actor.tenant, id: f.actor.id }, `conversation-${randomUUID()}`, '旧会话', randomUUID());
  const actor = { tenant: f.actor.tenant, id: f.actor.id };
  for (const text of ['旧一', '旧二']) await appendMessage(f.db, f.actor, conversation.conversation.id, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text, projectRef: null });
  await f.db.query('DELETE FROM conversation_events WHERE tenant_id=$1 AND conversation_id=$2', [actor.tenant, conversation.conversation.id]);
  try {
    const replay = await listConversationEvents(f.db, actor, conversation.conversation.id, '0', 100);
    expect(replay.items.map(item => item.seq)).toEqual([1, 2]);
    expect(replay.items.map(item => item.kind)).toEqual(['message.created', 'message.created']);
    expect(replay.max_seq).toBe(2);
    const resumed = await listConversationEvents(f.db, actor, conversation.conversation.id, '1', 100);
    expect(resumed.items.map(item => item.seq)).toEqual([2]);

    await appendMessage(f.db, f.actor, conversation.conversation.id, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text: '旧三', projectRef: null });
    const rows = await eventRows(f, conversation.conversation.id);
    expect(rows.map(row => Number(row.seq))).toEqual([1, 2, 3]);
    const messages = rows.map(row => (row.data as { message: { id: string; content: string }; backfilled?: boolean }));
    expect(messages.map(item => item.message.content)).toEqual(['旧一', '旧二', '旧三']);
    expect(messages.map(item => Boolean(item.backfilled))).toEqual([true, true, false]);
    expect(new Set(messages.map(item => item.message.id)).size).toBe(3);
  } finally { await f.close(); }
});

test('a failed streaming reply is finalized with the fallback text instead of staying in streaming state', async () => {
  const f = await createHarnessFixture();
  const actor = { tenant: f.actor.tenant, id: f.actor.id };
  const conversation = await createConversation(f.db, actor, `conversation-${randomUUID()}`, '失败会话', randomUUID());
  const sent = await appendMessage(f.db, f.actor, conversation.conversation.id, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text: '求助', projectRef: null });
  try {
    const stream = await startStreamingReply(f.db, actor, { conversationId: conversation.conversation.id, userMessageId: sent.message_id });
    stream.push('半截内容');
    await stream.drain();
    await failStreamingReply(f.db, { tenant: actor.tenant, conversationId: conversation.conversation.id, messageId: stream.messageId, fallbackReason: 'worker_crashed' });
    const rows = await eventRows(f, conversation.conversation.id);
    expect(kinds(rows)).toEqual(['message.created', 'message.created', 'message.delta', 'message.completed']);
    const completed = rows.at(-1)!.data as { message: { status: string; content: string }; fallback_reason: string };
    expect(completed.message.status).toBe('complete');
    expect(completed.message.content).toContain('需要你确认项目后再继续');
    expect(completed.fallback_reason).toBe('worker_crashed');
  } finally { await f.close(); }
});
test('thinking, tool steps and project cards are streamed and survive a page refresh', async () => {
  const f = await createHarnessFixture();
  const actor = { tenant: f.actor.tenant, id: f.actor.id };
  const conversation = await createConversation(f.db, actor, `conversation-${randomUUID()}`, '状态会话', randomUUID());
  const sent = await appendMessage(f.db, f.actor, conversation.conversation.id, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text: '当前项目状态怎么样？', projectRef: null });
  try {
    const cards = (await inspectProjectsStatus(f.db, f.actor, { project_id: f.projectId })).map(projectStatusCard);
    expect(cards).toHaveLength(1);
    const stream = await startStreamingReply(f.db, actor, { conversationId: conversation.conversation.id, userMessageId: sent.message_id });
    stream.pushThinking('先看项目实时进度，');
    stream.pushThinking('再核对交付物。');
    stream.pushToolStart({ toolCallId: 'call-1', tool: 'get_project_status', label: '查询项目实时进度', summary: '全部进行中的项目' });
    stream.pushToolEnd({ toolCallId: 'call-1', tool: 'get_project_status', label: '查询项目实时进度', outcome: 'ok', durationMs: 9, summary: '1 个项目' });
    stream.push('项目正在执行中。');
    await stream.drain();
    const steps = stream.getProcessSteps();
    expect(steps).toEqual([{ id: 'call-1', tool: 'get_project_status', label: '查询项目实时进度', outcome: 'ok', duration_ms: 9, summary: '1 个项目' }]);
    const thinkingSummary = stream.getThinkingSummary();
    expect(thinkingSummary).toBe('先看项目实时进度，再核对交付物。');
    await f.db.transaction(c => completeStreamingReply(c, {
      tenant: actor.tenant, conversationId: conversation.conversation.id, messageId: stream.messageId,
      content: '项目正在执行中。', decisionId: null, projectRef: null,
      metadata: { process_steps: steps, thinking_summary: thinkingSummary, project_cards: cards, kind: 'status_inquiry' },
    }));

    const rows = await eventRows(f, conversation.conversation.id);
    const deltasOf = (kind: string): Record<string, unknown>[] => rows
      .filter(row => row.kind === 'message.delta' && (row.data as { stream_kind?: string }).stream_kind === kind)
      .map(row => row.data as Record<string, unknown>);
    // Reasoning is coalesced onto its own stream kind and never carries a `delta` string,
    // so a reader that only understands `delta` cannot mistake thinking for the answer.
    const thinkingRows = deltasOf('thinking');
    expect(thinkingRows.length).toBeGreaterThanOrEqual(1);
    expect(thinkingRows.map(row => String(row.thinking_delta)).join('')).toBe('先看项目实时进度，再核对交付物。');
    expect(thinkingRows.every(row => !('delta' in row))).toBe(true);
    expect(thinkingRows.every(row => row.message_id === stream.messageId)).toBe(true);
    const textRows = deltasOf('text');
    expect(textRows.map(row => String(row.delta)).join('')).toBe('项目正在执行中。');
    expect(deltasOf('tool_start')).toEqual([
      expect.objectContaining({ message_id: stream.messageId, tool_call_id: 'call-1', tool: 'get_project_status', label: '查询项目实时进度', summary: '全部进行中的项目' }),
    ]);
    expect(deltasOf('tool_end')).toEqual([
      expect.objectContaining({ message_id: stream.messageId, tool_call_id: 'call-1', tool: 'get_project_status', label: '查询项目实时进度', outcome: 'ok', duration_ms: 9, summary: '1 个项目' }),
    ]);

    // A refresh replays rows only, so the trace must also live on the finished message.
    const stored = (await f.db.query('SELECT metadata,status,content FROM conversation_messages WHERE tenant_id=$1 AND id=$2', [actor.tenant, stream.messageId])).rows[0]!;
    expect(stored).toMatchObject({ status: 'complete', content: '项目正在执行中。' });
    const metadata = stored.metadata as {
      kind: string; process_steps: unknown; thinking_summary: string;
      project_cards: { project_id: string; plane_project_id: string | null; phase: string; team_name: string; leader_name: string; deliverables_count: number }[];
    };
    expect(metadata.kind).toBe('status_inquiry');
    expect(metadata.process_steps).toEqual(steps);
    expect(metadata.thinking_summary).toBe('先看项目实时进度，再核对交付物。');
    expect(metadata.project_cards).toHaveLength(1);
    expect(metadata.project_cards[0]).toMatchObject({ project_id: f.projectId, plane_project_id: null, phase: 'planning', team_name: 'Fixture team', deliverables_count: 0 });
    expect(metadata.project_cards[0]!.leader_name).toEqual(expect.any(String));
  } finally { await f.close(); }
});

/** The polling interval this test replaces; anything slower than this means a real regression. */
const SSE_POLL_MS = 600;

test('the internal events stream delivers newly appended events in real time instead of on a poll tick', async () => {
  const f = await createHarnessFixture();
  const actor = { tenant: f.actor.tenant, id: f.actor.id };
  const conversation = await createConversation(f.db, actor, `conversation-${randomUUID()}`, '实时会话', randomUUID());
  await appendMessage(f.db, f.actor, conversation.conversation.id, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text: '第一条消息', projectRef: null });
  const internal = buildHarnessApp(f.service, { internal: { kind: 'api', tenant: actor.tenant, id: 'api' } });
  const abort = new AbortController();
  try {
    await internal.listen({ port: 0, host: '127.0.0.1' });
    const address = internal.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const response = await fetch(
      `http://127.0.0.1:${port}/internal/conversations/${conversation.conversation.id}/events/stream?actor_id=${encodeURIComponent(actor.id)}&after=0`,
      { headers: { authorization: 'Bearer internal' }, signal: abort.signal },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    const waitForFrame = async (predicate: (text: string) => boolean, deadlineMs: number): Promise<string> => {
      const started = Date.now();
      while (Date.now() - started < deadlineMs) {
        const { done, value } = await reader.read();
        if (done) break;
        buffered += decoder.decode(value, { stream: true });
        if (predicate(buffered)) return buffered;
      }
      throw new Error(`expected SSE frame within ${deadlineMs}ms, received: ${buffered}`);
    };

    // 1. The first page is replayed from committed rows, with real event ids.
    const initial = await waitForFrame(text => text.includes('event: message.created'), 3000);
    expect(initial).toContain('第一条消息');
    expect(initial).toMatch(/^id: 1\nevent: message.created\ndata: /m);

    // 2. A commit made *while* the stream is open arrives through `ConversationStreamHub`
    //    (pg_notify → LISTEN → pump) far inside the old 600ms polling interval.
    const appended = Date.now();
    await appendMessage(f.db, f.actor, conversation.conversation.id, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text: '第二条实时消息', projectRef: null });
    const live = await waitForFrame(text => text.includes('第二条实时消息'), 3000);
    const latency = Date.now() - appended;
    expect(live).toContain('event: message.created');
    expect(live).toMatch(/^id: 2\nevent: message.created\ndata: /m);
    expect(latency).toBeLessThan(SSE_POLL_MS);
    expect(await listConversationEvents(f.db, actor, conversation.conversation.id, '0', 100)).toMatchObject({ max_seq: 2 });

    // 3. An event appended outside the message path (a decision card) is pushed the same way.
    const decided = Date.now();
    await f.db.transaction(async c => {
      await prepareConversationEvents(c, actor.tenant, conversation.conversation.id);
      await appendConversationEvent(c, actor.tenant, conversation.conversation.id, 'decision.recorded', { decision_id: 'decision-live', decision: 'attach_to_existing', status: 'proposed' });
    });
    const decisionFrame = await waitForFrame(text => text.includes('event: decision.recorded'), 3000);
    expect(decisionFrame).toContain('decision-live');
    expect(Date.now() - decided).toBeLessThan(SSE_POLL_MS);
    void reader.cancel().catch(() => {});
  } finally {
    abort.abort();
    await internal.close().catch(() => {});
    await f.close();
  }
});

/**
 * 3000+ characters of reasoning: the opening sentence plus indentation and newlines. The model states what
 * it is about to do in the first sentence, so a whole-string `trim()` per token (or a 2000-character cap)
 * would destroy exactly the part the user asked to see.
 */
const LONG_THINKING = [
  '先看项目实时进度，再核对交付物清单，最后给出下一步动作建议。',
  ...Array.from({ length: 60 }, (_item, index) =>
    `  第 ${String(index).padStart(2, '0')} 步：核对 workitem 与产物，\n  记录差异与下一步动作。`),
].join('\n');

test('thinking longer than 2000 characters keeps its opening, spaces and newlines verbatim', async () => {
  expect(LONG_THINKING.length).toBeGreaterThan(2000);
  const f = await createHarnessFixture();
  const actor = { tenant: f.actor.tenant, id: f.actor.id };
  const conversation = await createConversation(f.db, actor, `conversation-${randomUUID()}`, '长推理会话', randomUUID());
  const sent = await appendMessage(f.db, f.actor, conversation.conversation.id, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text: '当前项目状态怎么样？', projectRef: null });
  try {
    const stream = await startStreamingReply(f.db, actor, { conversationId: conversation.conversation.id, userMessageId: sent.message_id });
    // Arbitrary slice boundaries: no delta ends on a word boundary, a newline or a space pair.
    for (let index = 0; index < LONG_THINKING.length; index += 137) stream.pushThinking(LONG_THINKING.slice(index, index + 137));
    expect(stream.getThinkingSummary()).toBe(LONG_THINKING);
    await stream.drain();

    await f.db.transaction(c => completeStreamingReply(c, {
      tenant: actor.tenant, conversationId: conversation.conversation.id, messageId: stream.messageId,
      content: '项目正在执行中。', decisionId: null, projectRef: null,
      metadata: { thinking_summary: stream.getThinkingSummary(), kind: 'status_inquiry' },
    }));

    // The streamed thinking rows reassemble to the same text: nothing was trimmed or truncated mid-flight.
    const rows = await eventRows(f, conversation.conversation.id);
    const streamed = rows
      .filter(row => row.kind === 'message.delta' && (row.data as { stream_kind?: string }).stream_kind === 'thinking')
      .map(row => String((row.data as { thinking_delta?: string }).thinking_delta));
    expect(streamed.join('')).toBe(LONG_THINKING);

    // A refresh renders from the row alone, so the full excerpt must be persisted, opening sentence included.
    const stored = (await f.db.query('SELECT metadata FROM conversation_messages WHERE tenant_id=$1 AND id=$2', [actor.tenant, stream.messageId])).rows[0]!;
    const metadata = stored.metadata as { thinking_summary: string };
    expect(metadata.thinking_summary).toBe(LONG_THINKING);
    expect(metadata.thinking_summary.startsWith('先看项目实时进度')).toBe(true);
    expect(metadata.thinking_summary).toContain('\n  第 00 步：核对 workitem 与产物，\n  记录差异与下一步动作。');
  } finally { await f.close(); }
});

test('a successful lease settle fires onAttemptSettled immediately instead of waiting for the next tick', async () => {
  const f = await createHarnessFixture();
  let settled = 0;
  // The app hook is the wake-up the harness needs so plan/reply application never waits for a control tick.
  const app = buildHarnessApp(f.service, { worker: { kind: 'worker', tenant: f.actor.tenant, id: 'worker' } }, { onAttemptSettled: () => { settled += 1; } });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new HttpHarnessClient(url, 'worker');
  try {
    await f.plan([fixtureWork]);
    await f.assigned();
    const result = await new PiWorker(client, new FakePiEngine(), 'worker').runOnce();
    expect(result?.phase).toBe('succeeded');
    expect(settled).toBe(1);
    const attempt = (await f.db.query('SELECT phase,writable FROM attempts WHERE id=$1', [result!.attempt_id])).rows[0]!;
    expect(attempt).toMatchObject({ phase: 'succeeded', writable: false });
  } finally { await app.close(); await f.close(); }
});
