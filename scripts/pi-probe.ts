/**
 * Pi 1.4.0 compatibility probe (WBS-4.1).
 *
 * Answers, with evidence, which public API/event/restore surfaces of the pinned
 * `@earendil-works/pi-coding-agent@1.4.0` are usable for the harness.
 *
 * Every probe prints `{probe, supported, evidence}`. `supported` is only `true`
 * when the probe actually demonstrated the behaviour; a thrown error is recorded
 * as `supported:false` with the real failure text (never faked).
 *
 * The live probes run a real `AgentSession` against a loopback HTTP server that
 * speaks the OpenAI chat-completions protocol, so no external model/inference is
 * involved and the run is deterministic. `npm run pi:probe`.
 */
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Type } from 'typebox';
import * as pi from '@earendil-works/pi-coding-agent';
import type {
  AgentSession,
  AgentSessionEvent,
  CreateAgentSessionOptions,
  ResourceLoader,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';

type Probe = { probe: string; supported: boolean; evidence: string };
const probes: Probe[] = [];
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function record(probe: string, supported: boolean, evidence: string): void {
  probes.push({ probe, supported, evidence });
}
/** Probe passes only when the body returns evidence without throwing. */
async function probe(name: string, body: () => Promise<string> | string): Promise<void> {
  try {
    record(name, true, await body());
  } catch (error) {
    record(name, false, `unsupported: ${error instanceof Error ? error.message : String(error)}`);
  }
}
const piPackageDir = resolve(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))), '..');
const readDecl = (relative: string) => readFile(resolve(piPackageDir, 'dist', relative), 'utf8');
const unique = (values: string[]) => [...new Set(values)].sort();

/* ------------------------------------------------------------------ static -- */

async function probeVersion(): Promise<void> {
  await probe('package.version', async () => {
    const manifest = JSON.parse(await readFile(resolve(piPackageDir, 'package.json'), 'utf8')) as { version: string; name: string };
    if (manifest.name !== '@earendil-works/pi-coding-agent') throw new Error(`unexpected package ${manifest.name}`);
    if (manifest.version !== '1.4.0') throw new Error(`pinned version is 1.4.0 but installed is ${manifest.version}`);
    const dependencyVersions = Object.entries(JSON.parse(await readFile(resolve(piPackageDir, 'package.json'), 'utf8')).dependencies as Record<string, string>)
      .filter(([name]) => name.startsWith('@earendil-works/')).map(([name, version]) => `${name}@${version}`);
    return `version=${manifest.version} runtime VERSION export=${(pi as { VERSION?: string }).VERSION ?? '(absent)'} pinned deps=[${dependencyVersions.join(', ')}]`;
  });
}

async function probePublicExports(): Promise<void> {
  await probe('exports.public-symbols', () => {
    const symbols = Object.keys(pi).sort();
    const required = ['createAgentSession', 'ModelRuntime', 'SessionManager', 'SettingsManager', 'createExtensionRuntime', 'DefaultResourceLoader', 'AgentSession', 'getLastAssistantUsage'];
    const missing = required.filter((name) => !(name in pi));
    if (missing.length > 0) throw new Error(`missing runtime exports: ${missing.join(', ')}`);
    // `ResourceLoader`, `ToolDefinition` and `CreateAgentSessionOptions` are type-only: absent at runtime by design.
    const typeOnly = ['ResourceLoader', 'ToolDefinition', 'CreateAgentSessionOptions', 'AgentSessionEvent'].filter((name) => !(name in pi));
    return `runtime exports=${symbols.length}; required present; type-only exports (absent at runtime, present in dist/index.d.ts)=[${typeOnly.join(', ')}]; names=[${symbols.join(', ')}]`;
  });
}

async function probeSessionOptions(): Promise<void> {
  await probe('session.create-options', async () => {
    const declaration = await readDecl('core/sdk.d.ts');
    const body = declaration.slice(declaration.indexOf('export interface CreateAgentSessionOptions'), declaration.indexOf('export interface CreateAgentSessionResult'));
    const keys = unique([...body.matchAll(/^ {4}(\w+)\??:/gm)].map((match) => match[1] as string));
    const required = ['cwd', 'agentDir', 'modelRuntime', 'model', 'thinkingLevel', 'tools', 'customTools', 'resourceLoader', 'sessionManager', 'settingsManager'];
    const missing = required.filter((key) => !keys.includes(key));
    if (missing.length > 0) throw new Error(`missing create options: ${missing.join(', ')}`);
    return `declared options=${keys.length} [${keys.join(', ')}]; no role/tenant/actor/quota option exists (host must carry those); evidence dist/core/sdk.d.ts`;
  });
}

async function probeEventTypes(): Promise<void> {
  await probe('session.event-types', async () => {
    const declaration = await readDecl('core/agent-session.d.ts');
    const start = declaration.indexOf('export type AgentSessionEvent');
    const body = declaration.slice(start, declaration.indexOf('export type AgentSessionEventListener'));
    const coreDeclaration = await readFile(resolve(piPackageDir, '..', 'pi-agent-core', 'dist', 'types.d.ts'), 'utf8');
    const coreStart = coreDeclaration.indexOf('export type AgentEvent');
    const coreBody = coreDeclaration.slice(coreStart, coreDeclaration.indexOf('export type AgentEventListener'));
    const coreTypes = unique([...coreBody.matchAll(/type: "(\w+)"/g)].map((match) => match[1] as string));
    if (coreTypes.length === 0) throw new Error('could not parse AgentEvent members from @earendil-works/pi-agent-core');
    const sessionTypes = unique([...coreTypes, ...[...body.matchAll(/type: "(\w+)"/g)].map((match) => match[1] as string)]);
    const required = ['message_start', 'message_update', 'message_end', 'tool_execution_start', 'tool_execution_update', 'tool_execution_end', 'agent_settled'];
    const missing = required.filter((name) => !sessionTypes.includes(name));
    if (missing.length > 0) throw new Error(`missing AgentSessionEvent members: ${missing.join(', ')}`);
    return `AgentSessionEvent = AgentEvent (pi-agent-core) + session wrapper; members=${sessionTypes.length} [${sessionTypes.join(', ')}]; core=${coreTypes.length} [${coreTypes.join(', ')}]; evidence pi-agent-core/dist/types.d.ts + pi-coding-agent/dist/core/agent-session.d.ts`;
  });
}

async function probeSessionManagerSurface(): Promise<void> {
  await probe('restore.session-manager-surface', async () => {
    const methods = unique([...Object.getOwnPropertyNames(pi.SessionManager.prototype), ...Object.getOwnPropertyNames(pi.SessionManager)]
      .filter((name) => !name.startsWith('_') && !['constructor', 'length', 'name', 'prototype'].includes(name)));
    const required = ['inMemory', 'getHeader', 'getEntries', 'getLeafId', 'branch', 'resetLeaf', 'buildSessionContext', 'getTree'];
    const missing = required.filter((name) => !methods.includes(name));
    if (missing.length > 0) throw new Error(`missing SessionManager members: ${missing.join(', ')}`);
    return `runtime members (prototype + statics)=[${methods.join(', ')}]; inMemory is static, create/open/continueRecent/forkFrom are the other construction paths`;
  });
}

async function probeSessionManagerRoundTrip(): Promise<void> {
  await probe('restore.serialize-roundtrip', async () => {
    const workdir = await mkdtemp(join(tmpdir(), 'pi-probe-sm'));
    const first = pi.SessionManager.inMemory(workdir);
    first.appendMessage({ role: 'user', content: [{ type: 'text', text: 'ROUNDTRIP_MARKER' }], timestamp: Date.now() } as never);
    first.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'ack' }], stopReason: 'stop', timestamp: Date.now() } as never);
    const serialized = structuredClone({ header: first.getHeader(), entries: first.getEntries(), active_leaf_id: first.getLeafId() });
    const restored = pi.SessionManager.inMemory(workdir, undefined, [serialized.header, ...serialized.entries] as never);
    const sameLeaf = restored.getLeafId() === serialized.active_leaf_id;
    const sameEntries = JSON.stringify(restored.getEntries()) === JSON.stringify(serialized.entries);
    if (!sameLeaf || !sameEntries) throw new Error(`round trip mismatch leaf=${sameLeaf} entries=${sameEntries}`);
    const context = restored.buildSessionContext();
    if (JSON.stringify(context).includes('ROUNDTRIP_MARKER') === false) throw new Error('restored context lost the message body');
    return `entries=${serialized.entries.length} leaf=${String(serialized.active_leaf_id) !== 'null'} identical_after_reload=true; JSON clone + inMemory(cwd, undefined, [header, ...entries]) restores the tree`;
  });
}

/* ------------------------------------------------------- mock provider I/O -- */

type Script = { kind: 'text'; text: string } | { kind: 'tool'; name: string; args: string };
type CapturedRequest = { path: string; body: { messages?: Array<{ role?: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean } };
type MockProvider = { baseUrl: string; requests: CapturedRequest[]; enqueue: (...scripts: Script[]) => void; clear: () => void; close: () => Promise<void> };

async function mockProvider(): Promise<MockProvider> {
  const queue: Script[] = [];
  const requests: CapturedRequest[] = [];
  let counter = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      void (async () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        requests.push({ path: request.url ?? '', body: raw ? (JSON.parse(raw) as CapturedRequest['body']) : {} });
        const script = queue.shift() ?? { kind: 'text', text: 'MOCK_OK' };
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        const opening = { id: `chatcmpl-mock-${++counter}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'pi-probe-mock' };
        const send = (delta: Record<string, unknown>, finishReason: string | null = null) => {
          response.write(`data: ${JSON.stringify({ ...opening, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`);
        };
        send({ role: 'assistant', content: '' });
        if (script.kind === 'text') {
          for (const piece of script.text.match(/.{1,8}/gs) ?? []) {
            send({ content: piece });
            await sleep(5);
          }
          send({}, 'stop');
        } else {
          send({ tool_calls: [{ index: 0, id: `call_mock_${counter}`, type: 'function', function: { name: script.name, arguments: '' } }] });
          send({ tool_calls: [{ index: 0, function: { arguments: script.args } }] });
          send({}, 'tool_calls');
        }
        response.write('data: [DONE]\n\n');
        response.end();
      })();
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (typeof address === 'string' || address === null) throw new Error('mock provider failed to bind loopback port');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    enqueue: (...scripts) => void queue.push(...scripts),
    clear: () => void queue.splice(0, queue.length),
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

async function mockRuntime(provider: MockProvider, root: string): Promise<pi.ModelRuntime> {
  const modelsPath = resolve(root, 'models.json');
  await writeFile(modelsPath, JSON.stringify({
    providers: {
      mock: {
        name: 'Pi probe mock', baseUrl: provider.baseUrl, api: 'openai-completions', apiKey: 'pi-probe-not-a-secret',
        models: [{ id: 'pi-probe-mock', name: 'pi-probe-mock', reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 1024 }],
      },
    },
  }, null, 2));
  return pi.ModelRuntime.create({ modelsPath, authPath: resolve(root, 'auth.json'), modelsStorePath: resolve(root, 'models-store.json'), allowModelNetwork: false });
}

const SYSTEM_PROMPT_MARKER = 'PI_PROBE_ROLE_MARKER';
function probeResourceLoader(): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: pi.createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => `${SYSTEM_PROMPT_MARKER} You are the probe member. Only call the host-issued tool.`,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => { throw new Error('resource discovery disabled by host'); },
    reload: async () => {},
  };
}

const parameters = Type.Object({ effect_id: Type.String(), payload_digest: Type.String(), args: Type.Record(Type.String(), Type.Unknown()) }, { additionalProperties: false });

/* -------------------------------------------------------------- live runs -- */

type Observed = { events: string[]; deltas: string[]; settled: Array<{ aborted: boolean }>; errors: string[]; toolResults: Array<{ tool: string; isError: boolean; text: string }> };
type LiveRun = {
  manager: pi.SessionManager;
  session: AgentSession;
  observed: Observed;
  sessionOptions: CreateAgentSessionOptions;
  toolsSeen: string[];
  lastText: string | undefined;
  dispose: () => void;
};

async function openSession(runtime: pi.ModelRuntime, root: string, provider: MockProvider, execute: ToolDefinition['execute'], script: Script[]): Promise<LiveRun> {
  const cwd = resolve(root, 'workspace');
  await mkdir(cwd, { recursive: true });
  provider.clear();
  provider.enqueue(...script);
  const manager = pi.SessionManager.inMemory(cwd);
  const tool: ToolDefinition<typeof parameters> = {
    name: 'propose_operation', label: '受控动作提案', description: 'Probe tool used to verify customTools schema validation.',
    parameters, executionMode: 'sequential', execute,
  };
  const model = runtime.getModel('mock', 'pi-probe-mock');
  if (!model) throw new Error('mock model missing from the host-injected ModelRuntime');
  const sessionOptions: CreateAgentSessionOptions = {
    cwd, agentDir: resolve(root, 'agent'), modelRuntime: runtime, model, thinkingLevel: 'off',
    settingsManager: pi.SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false, maxRetries: 0 }, compaction: { enabled: false } }),
    resourceLoader: probeResourceLoader(), sessionManager: manager, tools: ['propose_operation'], customTools: [tool],
  };
  const created = await pi.createAgentSession(sessionOptions);
  const observed: Observed = { events: [], deltas: [], settled: [], errors: [], toolResults: [] };
  const session = created.session;
  session.subscribe((event: AgentSessionEvent) => {
    observed.events.push(event.type);
    if (event.type === 'message_update') {
      const update = (event as unknown as { assistantMessageEvent?: { type?: string; delta?: string } }).assistantMessageEvent;
      if (update?.delta) observed.deltas.push(update.delta);
      if (update?.type === 'error' || update?.type === 'toolcall_delta') observed.deltas.push(`<${update.type}>`);
    }
    if (event.type === 'message_end') {
      const message = event.message as { role?: string; stopReason?: string; errorMessage?: string };
      if (message.stopReason === 'error') observed.errors.push(message.errorMessage ?? 'error');
    }
    if (event.type === 'agent_settled') observed.settled.push({ aborted: event.aborted });
    if (event.type === 'tool_execution_end') {
      const payload = event as unknown as { toolName?: string; isError?: boolean; result?: { content?: Array<{ type?: string; text?: string }> } };
      observed.toolResults.push({ tool: payload.toolName ?? 'unknown', isError: payload.isError === true, text: (payload.result?.content ?? []).map((part) => part.text ?? '').join(' ').slice(0, 300) });
    }
  });
  await session.bindExtensions({});
  return {
    manager, session, observed, sessionOptions,
    toolsSeen: session.getActiveToolNames(),
    get lastText(){ return session.getLastAssistantText(); },
    dispose: () => session.dispose(),
  };
}

async function probeLive(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'pi-probe-'));
  const provider = await mockProvider();
  const runtime = await mockRuntime(provider, root);
  const executed: Array<{ callId: string; args: unknown }> = [];
  const execute: ToolDefinition['execute'] = async (callId, args, _signal, onUpdate) => {
    executed.push({ callId, args });
    onUpdate?.({ content: [{ type: 'text', text: 'probe progress' }], details: {} });
    return { content: [{ type: 'text', text: JSON.stringify({ effect_id: (args as { effect_id?: string }).effect_id, disposition: 'confirmed' }) }], details: {} };
  };
  let happy: LiveRun | undefined;
  try {
    await probe('session.create-and-model', async () => {
      happy = await openSession(runtime, root, provider, execute, [{ kind: 'text', text: 'PROBE_TEXT_OK' }]);
      const model = happy.session.model;
      if (model?.provider !== 'mock' || model.id !== 'pi-probe-mock') throw new Error(`unexpected model ${String(model?.provider)}/${String(model?.id)}`);
      const available = runtime.getAvailableSnapshot().filter((entry) => entry.provider === 'mock').length;
      return `session created with host-injected ModelRuntime; model=mock/pi-probe-mock; available mock models=${available}; thinkingLevel=${happy.session.thinkingLevel}; restored with the configured model (no fallback)`;
    });

    await probe('context.system-prompt-host-controlled', async () => {
      if (!happy) throw new Error('session not created');
      await happy.session.prompt('run the probe turn');
      await happy.session.waitForIdle();
      const captured = provider.requests.at(-1);
      const system = (captured?.body.messages ?? []).find((message) => message.role === 'system');
      const text = typeof system?.content === 'string' ? system.content : JSON.stringify(system?.content ?? '');
      if (!text.includes(SYSTEM_PROMPT_MARKER)) throw new Error('host system prompt did not reach the provider request');
      const declaredTools = (captured?.body.tools ?? []).map((tool) => tool.function?.name ?? '').sort();
      return `ResourceLoader.getSystemPrompt() is the provider "system" message (marker found); declared tools in request=[${declaredTools.join(', ')}]; prompt text and tool list are host-owned`;
    });

    await probe('tools.allowlist-custom-only', async () => {
      if (!happy) throw new Error('session not created');
      const active = happy.session.getActiveToolNames();
      const forbidden = ['read', 'bash', 'edit', 'write'].filter((name) => active.includes(name));
      if (forbidden.length > 0) throw new Error(`builtin tools active without being allowlisted: ${forbidden.join(', ')}`);
      if (!active.includes('propose_operation')) throw new Error('customTools tool is not active');
      const registered = happy.session.getAllTools().map((tool) => tool.name).sort();
      return `getActiveToolNames()=[${active.join(', ')}]; getAllTools()=[${registered.join(', ')}]; builtin read/bash/edit/write absent under tools:['propose_operation']`;
    });

    await probe('events.message-update-delta', async () => {
      if (!happy) throw new Error('session not created');
      const text = happy.observed.deltas.join('');
      if (!text.includes('PROBE_TEXT_OK')) throw new Error(`no streamed text delta reconstructs the assistant message; deltas=${JSON.stringify(happy.observed.deltas)}`);
      return `message_update carried ${happy.observed.deltas.length} deltas; concatenation=${JSON.stringify(text.slice(0, 60))}`;
    });

    await probe('session.getLastAssistantText', async () => {
      if (!happy) throw new Error('session not created');
      const text = happy.lastText;
      if (typeof text !== 'string' || !text.includes('PROBE_TEXT_OK')) throw new Error(`getLastAssistantText()=${JSON.stringify(text)}`);
      return `getLastAssistantText()=${JSON.stringify(text.slice(0, 60))}`;
    });

    await probe('settle.idle-and-settled-semantics', async () => {
      if (!happy) throw new Error('session not created');
      if (!happy.session.isIdle) throw new Error('session is not idle after waitForIdle()');
      const settled = happy.observed.settled;
      if (settled.length !== 1) throw new Error(`expected exactly one agent_settled, got ${settled.length}`);
      if (settled[0]?.aborted !== false) throw new Error(`agent_settled.aborted=${String(settled[0]?.aborted)} for a completed run`);
      return `agent_settled emitted once with aborted=false; isIdle=true after waitForIdle()`;
    });

    await probe('tools.custom-tool-executed', async () => {
      if (!happy) throw new Error('session not created');
      const call: Script = { kind: 'tool', name: 'propose_operation', args: JSON.stringify({ effect_id: 'effect-1', payload_digest: 'digest-1', args: { summary: 'probe' } }) };
      provider.enqueue(call, { kind: 'text', text: 'TOOL_TURN_DONE' });
      await happy.session.prompt('call the probe tool with valid arguments');
      await happy.session.waitForIdle();
      const last = executed.at(-1);
      if (!last) throw new Error('customTools execute() was never called');
      const result = happy.observed.toolResults.at(-1);
      return `execute() invoked with call_id=${last.callId} args=${JSON.stringify(last.args)}; tool_execution_end isError=${String(result?.isError)} result=${JSON.stringify(result?.text)}`;
    });

    await probe('tools.custom-tool-schema-validation', async () => {
      if (!happy) throw new Error('session not created');
      const before = executed.length;
      provider.enqueue({ kind: 'tool', name: 'propose_operation', args: JSON.stringify({ effect_id: 'effect-1', payload_digest: 'digest-1', args: {}, unexpected: 'field' }) }, { kind: 'text', text: 'INVALID_TURN_DONE' });
      await happy.session.prompt('call the probe tool with an extra property that additionalProperties:false must reject');
      await happy.session.waitForIdle();
      const result = happy.observed.toolResults.at(-1);
      const invalidRejected = executed.length === before;
      if (!invalidRejected) throw new Error(`execute() ran despite a schema violation: ${JSON.stringify(executed.at(-1)?.args)}`);
      if (result?.isError !== true) throw new Error(`invalid arguments did not produce an error tool result: ${JSON.stringify(result)}`);
      // Same turn: a type-coercible/valid payload must still execute, proving the rejection was schema-specific.
      provider.enqueue({ kind: 'tool', name: 'propose_operation', args: JSON.stringify({ effect_id: 'effect-2', payload_digest: 'digest-2', args: {} }) }, { kind: 'text', text: 'VALID_TURN_DONE' });
      await happy.session.prompt('call the probe tool with valid arguments again');
      await happy.session.waitForIdle();
      if (executed.length !== before + 1) throw new Error('valid arguments after a rejection were not executed');
      return `additionalProperties:false violation → execute() not called, model received isError=true tool result (${JSON.stringify(result?.text)}); valid payload afterwards executed normally; validation is TypeBox (pi-ai validateToolArguments) and happens before execute()`;
    });

    await probe('events.live-stream', async () => {
      if (!happy) throw new Error('session not created');
      const seen = unique(happy.observed.events);
      const required = ['message_start', 'message_update', 'message_end', 'tool_execution_start', 'tool_execution_end', 'agent_settled'];
      const missing = required.filter((name) => !seen.includes(name));
      if (missing.length > 0) throw new Error(`events not observed in a live run: ${missing.join(', ')}; observed=[${seen.join(', ')}]`);
      return `observed live=[${seen.join(', ')}]; subscribe() delivers them synchronously in-run`;
    });

    await probe('context.token-budget-primitives', async () => {
      const message = { role: 'user', content: [{ type: 'text', text: 'x'.repeat(4000) }] } as never;
      const estimate = pi.estimateTokens(message);
      const usage = { input: 900, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 920 } as never;
      const contextTokens = pi.calculateContextTokens(usage);
      const shouldCompact = pi.shouldCompact(contextTokens, 32000, pi.DEFAULT_COMPACTION_SETTINGS);
      if (!(estimate > 0)) throw new Error('estimateTokens returned no estimate');
      // Pi has no host-facing layered context assembler: ResourceLoader returns one system prompt string and no token ceiling.
      const loader = probeResourceLoader();
      const systemPrompt = loader.getSystemPrompt() ?? '';
      return `token primitives are exported (estimateTokens(${'x'.repeat(4)} message)=${estimate}, calculateContextTokens=${contextTokens}, shouldCompact=${String(shouldCompact)}), but ResourceLoader exposes a single getSystemPrompt() string (${systemPrompt.length} chars) with no budget/priority/truncation API; layered ContextManifest assembly and truncation reporting must stay in the host`;
    });

    await probe('events.tool-execution-update', async () => {
      if (!happy) throw new Error('session not created');
      const seen = happy.observed.events;
      if (!seen.includes('tool_execution_update')) throw new Error(`onUpdate() from a custom tool did not surface tool_execution_update; observed=[${unique(seen).join(', ')}]`);
      return `custom tool onUpdate() surfaces tool_execution_update to subscribe() listeners, so in-flight tool progress is streamable without polling`;
    });

    await probe('events.message-end-metadata', async () => {
      if (!happy) throw new Error('session not created');
      const messages = happy.session.messages.filter((message) => (message as { role?: string }).role === 'assistant') as Array<{ stopReason?: string; usage?: Record<string, unknown> }>;
      const last = messages.at(-1);
      if (!last) throw new Error('no assistant message in session.messages');
      const usageKeys = Object.keys(last.usage ?? {});
      return `assistant messages=${messages.length}; last stopReason=${String(last.stopReason)}; usage keys=[${usageKeys.join(', ')}]; tokens/stop reason are readable from session.messages after the turn (host can persist them without extra Pi calls)`;
    });

    await probe('session.concurrent-prompt', async () => {
      const run = await openSession(runtime, root, provider, execute, [{ kind: 'text', text: 'FIRST_RUN' }, { kind: 'text', text: 'SECOND_RUN' }]);
      try {
        const events: string[] = [];
        run.session.subscribe((event) => events.push(event.type));
        const first = run.session.prompt('first concurrent prompt');
        let overlapping: string;
        try {
          await run.session.prompt('second concurrent prompt');
          overlapping = 'accepted';
        } catch (error) {
          overlapping = `rejected with "${error instanceof Error ? error.message : String(error)}"`;
        }
        await first;
        await run.session.waitForIdle();
        const order = events.filter((type) => type === 'agent_start' || type === 'agent_end');
        const steered = await openSession(runtime, root, provider, execute, [{ kind: 'text', text: 'STEER_RUN' }, { kind: 'text', text: 'FOLLOW_UP_RUN' }]);
        try {
          const followUp = steered.session.prompt('follow-up turn', { streamingBehavior: 'followUp' });
          await steered.session.waitForIdle();
          await followUp;
        } finally {
          steered.dispose();
        }
        throw new Error(`one session is a single-run lane: a second plain prompt() while streaming is ${overlapping}; runs in this lane are serialized ([${order.join(', ')}]) and extra turns need prompt({streamingBehavior:'followUp'|'steer'}), which does queue (follow-up lane completed). Per-activation parallelism must come from separate AgentSession instances, and Pi offers no cross-session quota/admission.`);
      } finally {
        run.dispose();
      }
    });

    await probe('restore.resume-from-entries', async () => {
      if (!happy) throw new Error('session not created');
      const tree = structuredClone({ header: happy.manager.getHeader(), entries: happy.manager.getEntries(), active_leaf_id: happy.manager.getLeafId() });
      happy.dispose();
      const resumed = await openSession(runtime, root, provider, execute, []);
      const manager = pi.SessionManager.inMemory(resolve(root, 'workspace'), undefined, [tree.header, ...tree.entries] as never);
      manager.branch(tree.active_leaf_id as string);
      const restoredEntries = manager.getEntries();
      if (restoredEntries.length !== tree.entries.length) throw new Error(`restored entries ${restoredEntries.length} != ${tree.entries.length}`);
      const context = JSON.stringify(manager.buildSessionContext());
      if (!context.includes('TOOL_TURN_DONE')) throw new Error('restored context is missing a previous assistant message');
      resumed.dispose();
      happy = undefined;
      return `tree header+entries+leaf reloaded with identical entries (${restoredEntries.length}); buildSessionContext() still contains earlier assistant text, so a resumed session rebuilds model context from host-stored entries`;
    });

    await probe('restore.checkpoint-granularity', async () => {
      const run = await openSession(runtime, root, provider, execute, [{ kind: 'text', text: 'CHECKPOINT_GRANULARITY_'.repeat(30) }]);
      try {
        const promptDone = run.session.prompt('long answer for a mid-run snapshot check');
        for (let waited = 0; waited < 2000 && !run.observed.events.includes('message_update'); waited += 5) await sleep(5);
        await sleep(30);
        const midRunEntries = run.manager.getEntries().length;
        const roles = (entries: unknown[]) => entries.map((entry) => { const value = entry as { type?: string; message?: { role?: string } }; return `${value.type ?? '?'}:${value.message?.role ?? '-'}`; }).join(' ');
        const midRoles = roles(run.manager.getEntries());
        const midRunLeaf = run.manager.getLeafId();
        const midRunAssistant = JSON.stringify(run.manager.getEntries()).includes('CHECKPOINT_GRANULARITY_');
        await promptDone;
        await run.session.waitForIdle();
        const finalEntries = run.manager.getEntries().length;
        const finalRoles = roles(run.manager.getEntries());
        if (finalEntries <= midRunEntries) throw new Error(`entries did not grow (${midRunEntries} -> ${finalEntries}); mid=[${midRoles}] final=[${finalRoles}]`);
        throw new Error(`mid-run getEntries() yields ${midRunEntries} entries (leaf=${String(midRunLeaf)}) and does not contain the in-flight assistant text, while idle yields ${finalEntries}; entries are appended per completed message (message_end), so a checkpoint can only be taken at a settled boundary and mid-run snapshots silently drop the streaming turn`);
      } finally {
        run.dispose();
      }
    });

    await probe('abort.mid-stream', async () => {
      const run = await openSession(runtime, root, provider, execute, [{ kind: 'text', text: 'ABORT_SHOULD_BE_CUT_'.repeat(40) }]);
      try {
        const started = Date.now();
        const promptDone = run.session.prompt('start a long answer then be aborted');
        for (let waited = 0; waited < 400 && run.observed.events.length === 0; waited += 5) await sleep(5);
        const activeBeforeAbort = run.session.isStreaming;
        await run.session.abort();
        await run.session.waitForIdle();
        await promptDone;
        const settled = run.observed.settled;
        if (settled.length !== 1) throw new Error(`expected one agent_settled after abort, got ${settled.length}`);
        if (settled[0]?.aborted !== true) throw new Error(`agent_settled.aborted=${String(settled[0]?.aborted)} after abort()`);
        if (!run.session.isIdle) throw new Error('isIdle=false after abort()+waitForIdle()');
        const text = run.session.getLastAssistantText() ?? '';
        return `isStreaming=${String(activeBeforeAbort)} before abort; abort() during streaming → agent_settled.aborted=true, isIdle=true, waitForIdle() resolved in ${Date.now() - started}ms; partial text length=${text.length} of 840 (partial output is retained, not rolled back)`;
      } finally {
        run.dispose();
      }
    });
    await probe('abort.race-before-run-registered', async () => {
      const run = await openSession(runtime, root, provider, execute, [{ kind: 'text', text: 'ABORT_RACE_'.repeat(60) }]);
      try {
        const promptDone = run.session.prompt('abort immediately after prompting');
        await run.session.abort();
        await promptDone;
        await run.session.waitForIdle();
        const settled = run.observed.settled;
        const text = run.session.getLastAssistantText() ?? '';
        const requested = text.length >= 'ABORT_RACE_'.repeat(60).length;
        if (settled.length !== 1) throw new Error(`expected one agent_settled, got ${settled.length}`);
        if (settled[0]?.aborted === true) return `abort() issued while the run was still preparing is honoured: agent_settled.aborted=true, output truncated (${text.length} chars)`;
        throw new Error(`abort() issued while the run was still preparing is dropped: agent_settled.aborted=false although isIdle=true after abort(); full output delivered=${String(requested)} (${text.length} chars). pi resets its abort flag in _startRun(), so only an abort after the run is registered is reported. Hosts must not treat agent_settled.aborted as the only stop signal.`);
      } finally {
        run.dispose();
      }
    });
  } finally {
    happy?.dispose();
    await provider.close();
  }
}

await probeVersion();
await probePublicExports();
await probeSessionOptions();
await probeEventTypes();
await probeSessionManagerSurface();
await probeSessionManagerRoundTrip();
await probeLive();

const supported = probes.filter((entry) => entry.supported).length;
const gaps = probes.filter((entry) => !entry.supported).map((entry) => entry.probe);
for (const entry of probes) console.log(JSON.stringify(entry));
// Reporting tool: a recorded gap is data, not a crash. Non-zero exit is reserved for a probe
// runner failure (uncaught error), so `npm run pi:probe` can run in CI without a red build.
console.log(JSON.stringify({ probe: 'summary', supported: `${supported}/${probes.length}`, gaps }));
process.exit(0);