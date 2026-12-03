import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { Type } from 'typebox';
import type { AgentSession, CreateAgentSessionOptions, ModelRuntime, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { ExtensionRegistry } from '@harness/role-extensions';
import { createHarnessFixture, settle } from './testing.js';
import { HarnessService } from './gateway.js';
import { appendMessage, createConversation } from './conversations.js';
import { configureSuperagent, PiSuperagent, SUPERAGENT_NUDGE_PROMPT, type SuperagentRunner, type SuperagentSessionFactory } from './superagent.js';

type Invoke = (name: string, args: unknown) => Promise<unknown>;

function sessionFactory(script: (invoke: Invoke, promptCount: number) => Promise<void>, assistantText: string | undefined, options: { hang?: boolean; prompts?: string[] } = {}): SuperagentSessionFactory {
  return async (sessionOptions: CreateAgentSessionOptions) => {
    const definitions = sessionOptions.customTools ?? [];
    const call = async (name: string, args: unknown) => {
      const definition = definitions.find((item: ToolDefinition) => item.name === name);
      if (!definition) throw new Error(`missing tool ${name}`);
      return definition.execute('test-call', args as never, undefined, undefined, {} as never);
    };
    let promptCount = 0;
    const session = {
      model: sessionOptions.model,
      getLastAssistantText: () => assistantText,
      async prompt(text: string) {
        promptCount++;
        options.prompts?.push(text);
        if (options.hang) await new Promise<never>(() => {});
        await script(call, promptCount);
      },
      async bindExtensions() {},
      async waitForIdle() {},
      async abort() {},
      dispose() {},
      subscribe() { return () => {}; },
    };
    return { session: session as unknown as AgentSession };
  };
}

async function fixtureHarness(runner: SuperagentRunner) {
  const f = await createHarnessFixture();
  const service = new HarnessService({ db: f.db, pm: f.pm, tools: f.tools, objects: f.objects, superagent: { engine: 'pi', runner } });
  const conversation = await createConversation(f.db, { tenant: f.actor.tenant, id: f.actor.id }, `conversation-${randomUUID()}`, '超管会话', randomUUID());
  const sent = await appendMessage(f.db, f.actor, conversation.conversation.id, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text: '请帮我分析这批实验，给我复现实验报告', projectRef: null });
  const dispatch = async () => settle(service, 'superagent-test');
  return { f, service, conversationId: conversation.conversation.id, messageId: sent.message_id, dispatch };
}

async function decisionRow(f: Awaited<ReturnType<typeof createHarnessFixture>>, conversationId: string) {
  return (await f.db.query('SELECT * FROM decisions WHERE tenant_id=$1 AND conversation_id=$2', [f.actor.tenant, conversationId])).rows[0]!;
}

async function replyRow(f: Awaited<ReturnType<typeof createHarnessFixture>>, conversationId: string) {
  return (await f.db.query("SELECT * FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='superagent'", [f.actor.tenant, conversationId])).rows[0]!;
}

test('pi lane records a proposed new project decision and provisions only after the user confirms', async () => {
  const factory = sessionFactory(async invoke => {
    await invoke('list_projects', {});
    await invoke('list_teams', {});
    await invoke('propose_decision', { decision: 'new_project', project_name: '模型新项目', rationale: '这是新目标，我新建项目并安排团队承接。', confidence: 0.82 });
  }, '项目已创建，团队正在准备执行计划。');
  const runner = await configureRunner(factory);
  const { f, service, conversationId, dispatch } = await fixtureHarness(runner);
  try {
    await dispatch();
    const decision = await decisionRow(f, conversationId);
    // Option C: the model proposal waits for the user; nothing is created and nothing is applied.
    expect(decision).toMatchObject({ engine: 'pi', fallback_reason: null, decision: 'new_project', status: 'proposed', requires_user_confirm: true, project_id: null, application_error: null, applied_at: null, proposed_project_name: '模型新项目', reply_text: '项目已创建，团队正在准备执行计划。' });
    expect(String(decision.rationale)).toBe('这是新目标，我新建项目并安排团队承接。');
    expect(Number((await f.db.query('SELECT count(*)::int AS n FROM project_projections WHERE tenant_id=$1', [f.actor.tenant])).rows[0]?.n)).toBe(1);
    const reply = await replyRow(f, conversationId);
    expect(reply.content).toBe('项目已创建，团队正在准备执行计划。');
    expect(reply.decision_id).toBe(decision.id);
    // The explicit confirmation is what provisions the sandbox project and starts the Leader handoff.
    const confirmed = await service.confirmDecision(f.actor, String(decision.id), 'confirm-pi-1');
    expect(confirmed.idempotent_replay).toBe(false);
    expect(confirmed.decision).toMatchObject({ status: 'accepted', project_id: confirmed.project_id, confirm_key: 'confirm-pi-1' });
    expect(confirmed.handoff).toMatchObject({ mode: 'planning', state: 'active', idle_timeout_at: null });
    expect((await f.db.query('SELECT 1 FROM project_projections WHERE tenant_id=$1 AND id=$2', [f.actor.tenant, confirmed.project_id])).rowCount).toBe(1);
  } finally { await f.close(); }
});

test('attach_to_existing without a project id degrades to ask_user and records the reason', async () => {
  const factory = sessionFactory(async invoke => {
    await invoke('propose_decision', { decision: 'attach_to_existing', rationale: '这条消息看起来和现有项目相关。', confidence: 0.7 });
  }, '需要你确认归属项目。');
  const runner = await configureRunner(factory);
  const { f, conversationId, dispatch } = await fixtureHarness(runner);
  try {
    await dispatch();
    const decision = await decisionRow(f, conversationId);
    expect(decision).toMatchObject({ engine: 'pi', decision: 'ask_user', status: 'proposed', requires_user_confirm: true, application_error: 'project_id_required' });
    expect(Array.isArray(decision.alternatives)).toBe(true);
    expect((decision.alternatives as unknown[]).length).toBeGreaterThanOrEqual(1);
    expect((await replyRow(f, conversationId)).content).toBe('需要你确认归属项目。');
  } finally { await f.close(); }
});

test('a second propose_decision call is ignored and the first proposal wins', async () => {
  const factory = sessionFactory(async invoke => {
    await invoke('propose_decision', { decision: 'new_project', project_name: '第一次提案', rationale: '第一次有效提案。', confidence: 0.8 });
    await invoke('propose_decision', { decision: 'new_project', project_name: '第二次提案', rationale: '第二次应被忽略。', confidence: 0.9 });
  }, '已按第一个提案处理。');
  const runner = await configureRunner(factory);
  const { f, conversationId, dispatch } = await fixtureHarness(runner);
  try {
    await dispatch();
    const decision = await decisionRow(f, conversationId);
    expect(decision).toMatchObject({ engine: 'pi', decision: 'new_project', proposed_project_name: '第一次提案' });
    expect(String(decision.rationale)).toBe('第一次有效提案。');
    const event = (await f.db.query("SELECT data FROM project_events WHERE tenant_id=$1 AND kind='decision.recorded' AND data->>'decision_id'=$2", [f.actor.tenant, decision.id])).rows[0]!;
    expect(((event.data as { tool_calls: { outcome: string }[] }).tool_calls).some(trace => trace.outcome === 'ignored')).toBe(true);
  } finally { await f.close(); }
});

test('a hung model session times out and falls back to the rules engine', async () => {
  const runner = new PiSuperagent({ model: { provider: 'test', id: 'test-model' }, runtime: fakeRuntime(), workspaceRoot: '.data/test-superagent-timeout', timeoutMs: 30 }, sessionFactory(async () => {}, undefined, { hang: true }));
  const { f, conversationId, dispatch } = await fixtureHarness(runner);
  try {
    await dispatch();
    const decision = await decisionRow(f, conversationId);
    expect(decision).toMatchObject({ engine: 'rules', fallback_reason: 'superagent_timeout', reply_text: null });
    expect(decision.application_error).toBeNull();
    expect(String(decision.rationale)).toMatch(/[\u4e00-\u9fff]/);
  } finally { await f.close(); }
});

test('an unconfigured or failing model runtime falls back to rules with a reason', async () => {
  const unconfigured = await configureSuperagent({ SUPERAGENT_ENGINE: 'pi' });
  expect(unconfigured).toEqual({ engine: 'rules', fallbackReason: 'superagent_model_unconfigured' });
  const failing = await configureSuperagent(
    { SUPERAGENT_ENGINE: 'pi', SUPERAGENT_MODEL_PROVIDER: 'test', SUPERAGENT_MODEL_ID: 'test-model' },
    { createRuntime: async () => { throw new Error('missing credentials'); } },
  );
  expect(failing).toEqual({ engine: 'rules', fallbackReason: 'superagent_model_init_failed' });
  const f = await createHarnessFixture();
  const service = new HarnessService({ db: f.db, pm: f.pm, tools: f.tools, objects: f.objects, superagent: failing });
  const conversation = await createConversation(f.db, { tenant: f.actor.tenant, id: f.actor.id }, `conversation-${randomUUID()}`, '回退会话', randomUUID());
  await appendMessage(f.db, f.actor, conversation.conversation.id, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text: '请帮我分析这批实验，给我复现实验报告', projectRef: null });
  try {
    await settle(service, 'fallback-test');
    const decision = await decisionRow(f, conversation.conversation.id);
    expect(decision).toMatchObject({ engine: 'rules', fallback_reason: 'superagent_model_init_failed', decision: 'new_project' });
  } finally { await f.close(); }
});

test('empty assistant text uses the decision rationale for the reply', async () => {
  const factory = sessionFactory(async invoke => {
    await invoke('propose_decision', { decision: 'new_project', project_name: '无文案项目', rationale: '模型只给了理由，没有正文。', confidence: 0.8 });
  }, undefined);
  const runner = await configureRunner(factory);
  const { f, conversationId, dispatch } = await fixtureHarness(runner);
  try {
    await dispatch();
    const decision = await decisionRow(f, conversationId);
    expect(decision.reply_text).toBeNull();
    const reply = await replyRow(f, conversationId);
    expect(String(reply.content)).toContain('模型只给了理由，没有正文。');
  } finally { await f.close(); }
});

test('a first turn without propose_decision is nudged once in the same session and then succeeds', async () => {
  const prompts: string[] = [];
  const factory = sessionFactory(async (invoke, promptCount) => {
    if (promptCount === 1) return; // legal but off-contract: text only, no tool call
    await invoke('propose_decision', { decision: 'new_project', project_name: '重试成功项目', rationale: '被提醒后通过工具提交了决策。', confidence: 0.8 });
  }, '已在同会话内补齐决策。', { prompts });
  const runner = await configureRunner(factory);
  const { f, conversationId, dispatch } = await fixtureHarness(runner);
  try {
    await dispatch();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toBe(SUPERAGENT_NUDGE_PROMPT);
    const decision = await decisionRow(f, conversationId);
    expect(decision).toMatchObject({ engine: 'pi', fallback_reason: null, decision: 'new_project', proposed_project_name: '重试成功项目', reply_text: '已在同会话内补齐决策。' });
    const event = (await f.db.query("SELECT data FROM project_events WHERE tenant_id=$1 AND kind='decision.recorded' AND data->>'decision_id'=$2", [f.actor.tenant, decision.id])).rows[0]!;
    expect((event.data as { attempts: number }).attempts).toBe(2);
  } finally { await f.close(); }
});

test('two turns without propose_decision fall back to the rules engine with proposal_missing', async () => {
  const prompts: string[] = [];
  const factory = sessionFactory(async () => {}, '这一轮我只解释，不调用工具。', { prompts });
  const runner = await configureRunner(factory);
  const { f, conversationId, dispatch } = await fixtureHarness(runner);
  try {
    await dispatch();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toBe(SUPERAGENT_NUDGE_PROMPT);
    const decision = await decisionRow(f, conversationId);
    expect(decision).toMatchObject({ engine: 'rules', fallback_reason: 'proposal_missing', decision: 'new_project' });
    expect(String(decision.rationale)).toMatch(/[\u4e00-\u9fff]/);
    const event = (await f.db.query("SELECT data FROM project_events WHERE tenant_id=$1 AND kind='decision.recorded' AND data->>'decision_id'=$2", [f.actor.tenant, decision.id])).rows[0]!;
    expect((event.data as { fallback_reason: string }).fallback_reason).toBe('proposal_missing');
  } finally { await f.close(); }
});

test('a first turn with a proposal never nudges', async () => {
  const prompts: string[] = [];
  const factory = sessionFactory(async invoke => {
    await invoke('propose_decision', { decision: 'new_project', project_name: '一次成功项目', rationale: '第一次就通过工具提交了决策。', confidence: 0.85 });
  }, '一次成功。', { prompts });
  const runner = await configureRunner(factory);
  const { f, conversationId, dispatch } = await fixtureHarness(runner);
  try {
    await dispatch();
    expect(prompts).toHaveLength(1);
    const decision = await decisionRow(f, conversationId);
    expect(decision).toMatchObject({ engine: 'pi', fallback_reason: null, proposed_project_name: '一次成功项目' });
    const event = (await f.db.query("SELECT data FROM project_events WHERE tenant_id=$1 AND kind='decision.recorded' AND data->>'decision_id'=$2", [f.actor.tenant, decision.id])).rows[0]!;
    expect((event.data as { attempts: number }).attempts).toBe(1);
  } finally { await f.close(); }
});

test('confirm_decision rejects when nothing is pending and confirms the pending proposal on the next turn', async () => {
  const f = await createHarnessFixture();
  let pendingId: string | null = null;
  let turns = 0;
  const factory = sessionFactory(async invoke => {
    turns += 1;
    if (turns === 1) {
      // No pending proposal in the host context yet: the call must be rejected, never silently confirmed.
      await invoke('confirm_decision', { decision_id: 'made-up' });
      await invoke('propose_decision', { decision: 'new_project', project_name: '待确认项目', rationale: '这是一个新目标，我先给出安排等待你确认。', confidence: 0.8 });
      return;
    }
    // Second turn: the pending proposal is in context, so the same tool confirms it for real.
    await invoke('confirm_decision', { decision_id: pendingId!, note: '用户已确认' });
  }, '好的，已确认方案并开始规划。');
  const runner = await configureRunner(factory);
  const service = new HarnessService({ db: f.db, pm: f.pm, tools: f.tools, objects: f.objects, superagent: { engine: 'pi', runner } });
  const conversation = await createConversation(f.db, { tenant: f.actor.tenant, id: f.actor.id }, `conversation-${randomUUID()}`, '确认会话', randomUUID());
  try {
    await appendMessage(f.db, f.actor, conversation.conversation.id, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text: '请帮我分析这批实验，给我复现实验报告', projectRef: null });
    await settle(service, 'superagent-confirm-test');
    const first = await decisionRow(f, conversation.conversation.id);
    expect(first).toMatchObject({ decision: 'new_project', status: 'proposed', requires_user_confirm: true, project_id: null });
    expect(Number((await f.db.query('SELECT count(*)::int AS n FROM project_projections WHERE tenant_id=$1', [f.actor.tenant])).rows[0]?.n)).toBe(1);
    const recorded = (await f.db.query("SELECT data FROM project_events WHERE tenant_id=$1 AND kind='decision.recorded' AND data->>'decision_id'=$2", [f.actor.tenant, String(first.id)])).rows[0]!;
    expect((recorded.data as { tool_calls: { tool: string; call: number; outcome: string; reason: string | null }[] }).tool_calls).toContainEqual({ tool: 'confirm_decision', call: 1, outcome: 'rejected', reason: 'no_pending_decision' });

    pendingId = String(first.id);
    const second = await appendMessage(f.db, f.actor, conversation.conversation.id, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text: '好的，就按这个来', projectRef: null });
    await settle(service, 'superagent-confirm-test');
    const rows = (await f.db.query('SELECT * FROM decisions WHERE tenant_id=$1 AND conversation_id=$2', [f.actor.tenant, conversation.conversation.id])).rows;
    // The tool confirmed the pending proposal: no second decision row was written.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'accepted', project_id: expect.any(String), confirm_key: `nl-confirm:${second.message_id}` });
    const handoff = (await f.db.query('SELECT mode,state,idle_timeout_at FROM conversation_handoffs WHERE tenant_id=$1 AND decision_id=$2', [f.actor.tenant, String(first.id)])).rows[0];
    expect(handoff).toMatchObject({ mode: 'planning', state: 'active', idle_timeout_at: null });
    const reply = (await f.db.query("SELECT content FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='superagent' ORDER BY seq DESC LIMIT 1", [f.actor.tenant, conversation.conversation.id])).rows[0]!;
    expect(reply.content).toBe('好的，已确认方案并开始规划。');
  } finally { await f.close(); }
});

async function configureRunner(factory: SuperagentSessionFactory): Promise<SuperagentRunner> {
  return new PiSuperagent({ model: { provider: 'test', id: 'test-model' }, runtime: fakeRuntime(), workspaceRoot: '.data/test-superagent', timeoutMs: 5000 }, factory);
}

test('PM lane routes extensions by conversation identity and keeps discovery off', async () => {
  const registry = new ExtensionRegistry([
    { name: 'pm-probe', version: '3', roles: ['pm'], build: identity => pi => {
      pi.registerTool({ name: 'pm_probe', label: 'pm probe', description: 'routed pm probe', parameters: Type.Object({}, { additionalProperties: false }), execute: async () => ({ content: [{ type: 'text', text: identity.instance_id }], details: {} }) });
    } },
    { name: 'worker-only', version: '1', roles: ['workitem_execution'], build: () => () => {} },
  ]);
  let seen: { paths: string[]; prompt: string; tools: readonly string[] } | null = null;
  const factory: SuperagentSessionFactory = async sessionOptions => {
    seen = {
      paths: sessionOptions.resourceLoader?.getExtensions().extensions.map(entry => entry.path) ?? [],
      prompt: sessionOptions.resourceLoader?.getSystemPrompt() ?? '',
      tools: sessionOptions.tools ?? [],
    };
    const session = {
      model: sessionOptions.model,
      getLastAssistantText: () => undefined,
      async prompt() {}, async bindExtensions() {}, async waitForIdle() {}, async abort() {}, dispose() {},
      subscribe() { return () => {}; },
    };
    return { session: session as unknown as AgentSession };
  };
  const runner = new PiSuperagent(
    { model: { provider: 'test', id: 'test-model' }, runtime: fakeRuntime(), workspaceRoot: '.data/test-superagent-role', timeoutMs: 5000 },
    factory,
    registry,
  );
  await expect(runner.decide({ tenant: 'tenant-1', conversationId: 'conversation-1', messageId: 'message-1', text: '做一件事', projects: [], teams: [], recentMessages: [] })).rejects.toThrow('proposal_missing');
  expect(seen).not.toBeNull();
  const captured = seen as unknown as { paths: string[]; prompt: string; tools: readonly string[] };
  expect(captured.paths).toEqual(['<inline:pm-probe>']);
  expect(captured.prompt.startsWith('你是 AgentOS 的项目经理')).toBe(true);
  expect(captured.tools).toEqual(['list_projects', 'list_teams', 'get_project_status', 'answer_inquiry', 'propose_decision', 'confirm_decision', 'ask_user']);
});

/** Session double that keeps `subscribe()` listeners so the runner's event fan-out can be exercised. */
function eventingFactory(script: (emit: (event: unknown) => void, call: Invoke) => Promise<void>, assistantText: string | undefined, prompts: string[] = []): SuperagentSessionFactory {
  return async (sessionOptions: CreateAgentSessionOptions) => {
    type Listener = (event: unknown) => void;
    const listeners: Listener[] = [];
    const definitions = sessionOptions.customTools ?? [];
    const call: Invoke = async (name, args) => {
      const definition = definitions.find((item: ToolDefinition) => item.name === name);
      if (!definition) throw new Error(`missing tool ${name}`);
      return definition.execute('test-call', args as never, undefined, undefined, {} as never);
    };
    const emit = (event: unknown): void => { for (const listener of [...listeners]) listener(event); };
    const session = {
      model: sessionOptions.model,
      getLastAssistantText: () => assistantText,
      subscribe(listener: Listener) { listeners.push(listener); return () => { const index = listeners.indexOf(listener); if (index >= 0) listeners.splice(index, 1); }; },
      async prompt(text: string) { prompts.push(text); await script(emit, call); },
      async bindExtensions() {},
      async waitForIdle() {},
      async abort() {},
      dispose() {},
    };
    return { session: session as unknown as AgentSession };
  };
}

const liveStatus = {
  project_id: 'project-live', plane_project_id: 'plane-42', name: '实验复现', description: '复现实验报告', phase: 'running' as const,
  lifecycle: 'active', team_id: 'team-1', team_name: '实验团队', leader_name: '统筹官甲', total_workitems: 5, done_workitems: 3,
  in_progress_workitems: 1, failed_workitems: 0, ready_workitems: 1, active_workers: 2, deliverables_count: 1,
  deliverables: ['report.md'], workitems: [], recent_events: [], updated_at: '2026-01-01T00:00:00.000Z',
};

test('PiSuperagent forwards thinking, tool and text deltas to the streaming hooks', async () => {
  const prompts: string[] = [];
  const factory = eventingFactory(async (emit, call) => {
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '先看项目实时进度，' } });
    emit({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'get_project_status', args: { query: '实验' } });
    emit({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'get_project_status', isError: false, durationMs: 12 });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '项目正在执行中。' } });
    await call('get_project_status', { query: '实验' });
    await call('answer_inquiry', {});
  }, '项目正在执行中。', prompts);
  const runner = await configureRunner(factory);
  const thinking: string[] = [], deltas: string[] = [];
  const starts: { toolCallId: string; tool: string; label: string; summary?: string }[] = [];
  const ends: { toolCallId: string; tool: string; label: string; outcome: string; durationMs?: number }[] = [];
  const outcome = await runner.decide(
    { tenant: 'tenant-1', conversationId: 'conversation-hooks', messageId: 'message-hooks', text: '当前项目状态怎么样？', projects: [], teams: [], recentMessages: [], inspectProjectStatus: async () => [liveStatus] },
    {
      onThinkingDelta: delta => thinking.push(delta),
      onDelta: delta => deltas.push(delta),
      onToolStart: event => starts.push(event),
      onToolEnd: event => ends.push(event),
    },
  );
  // Every hook fired with the exact payload the runner received from the session.
  expect(thinking).toEqual(['先看项目实时进度，']);
  expect(deltas).toEqual(['项目正在执行中。']);
  expect(starts).toEqual([{ toolCallId: 'call-1', tool: 'get_project_status', label: '查询项目实时进度', summary: '实验' }]);
  expect(ends).toEqual([{ toolCallId: 'call-1', tool: 'get_project_status', label: '查询项目实时进度', outcome: 'ok', durationMs: 12 }]);
  expect(prompts).toHaveLength(1);
  expect(outcome.inquiryAnswer).toEqual({ project_ids: ['project-live'] });
});

test('a pure status turn answers through answer_inquiry and never spends a second nudge prompt', async () => {
  const prompts: string[] = [];
  const factory = eventingFactory(async (_emit, call) => {
    // `answer_inquiry` omits ids on purpose: the projects touched by `get_project_status` are inherited.
    await call('get_project_status', { query: '实验' });
    await call('answer_inquiry', { summary: '项目正在执行中，进度 3/5。' });
  }, '项目「实验复现」正在执行中，进度 3/5，已有 1 份产物。', prompts);
  const runner = await configureRunner(factory);
  const outcome = await runner.decide({
    tenant: 'tenant-1', conversationId: 'conversation-inquiry', messageId: 'message-inquiry', text: '当前正在跑的项目状态怎么样？',
    projects: [], teams: [], recentMessages: [], inspectProjectStatus: async () => [liveStatus],
  });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).not.toBe(SUPERAGENT_NUDGE_PROMPT);
  expect(outcome.attempts).toBe(1);
  // A status answer is a complete turn: no proposal, no second model round, the answer text is kept.
  expect(outcome.proposal).toBeNull();
  expect(outcome.inquiryAnswer).toEqual({ project_ids: ['project-live'], summary: '项目正在执行中，进度 3/5。' });
  expect(outcome.assistantText).toBe('项目「实验复现」正在执行中，进度 3/5，已有 1 份产物。');
  expect(outcome.traces.map(trace => [trace.tool, trace.outcome])).toEqual([['get_project_status', 'ok'], ['answer_inquiry', 'ok']]);
});

test('a decision turn still nudges once, because answer_inquiry was never claimed', async () => {
  const prompts: string[] = [];
  const factory = eventingFactory(async (_emit, call) => { await call('get_project_status', {}); }, '我先看看进度。', prompts);
  const runner = await configureRunner(factory);
  // The nudge budget is unchanged for turns that produce neither a proposal nor an inquiry answer.
  await expect(runner.decide({ tenant: 'tenant-1', conversationId: 'conversation-nudge', messageId: 'message-nudge', text: '帮我开个新项目', projects: [], teams: [], recentMessages: [], inspectProjectStatus: async () => [liveStatus] })).rejects.toThrow('proposal_missing');
  expect(prompts).toEqual([expect.any(String), SUPERAGENT_NUDGE_PROMPT]);
});

test('superagentPrompt exposes unsynced Plane conflict status and system prompt forbids fabricating filter explanations', async () => {
  const { superagentPrompt, SUPERAGENT_SYSTEM_PROMPT } = await import('./superagent.js');
  const prompt = superagentPrompt({
    conversationId: 'c1',
    messageId: 'm1',
    text: '为什么左侧项目目录看不到你好项目？',
    projects: [{
      id: 'proj-hello',
      name: '你好',
      description: 'hello',
      status: 'active',
      phase: 'delivered',
      team_id: 't1',
      open_workitems: 0,
      plane_project_id: null,
      plane_sync: { status: 'conflict', reason: 'plane_project_name_conflict', pending: 5 },
    }],
    teams: [],
    recentMessages: [],
  });
  expect(prompt).toContain('plane=unsynced(conflict:plane_project_name_conflict)');
  expect(SUPERAGENT_SYSTEM_PROMPT).toContain('严禁编造');
});

function fakeRuntime(): ModelRuntime {
  const model = { id: 'test-model', provider: 'test' };
  return { getModel: () => model } as unknown as ModelRuntime;
}
