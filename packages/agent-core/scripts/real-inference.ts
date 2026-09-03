/**
 * A9 — real inference through the core.
 *
 * Proves the product's own adapter works against a real provider: resolve the
 * operator's Pi model config by path (the engine reads the secret itself), call
 * one host-issued tool, and settle. Exit codes: 0 pass, 1 fail, 2 unverified
 * (no model config on this machine).
 *
 * Run: npx tsx packages/agent-core/scripts/real-inference.ts
 */
import { Type } from 'typebox';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  createPiEngine,
  defineProfile,
  runAgent,
  type AgentEvent,
  type ContextPackage,
  type RunOutcome,
  type ToolBinding,
} from '../src/index.js';

const PROVIDER = process.env['AGENT_CORE_PROVIDER'] ?? 'litellm';
const MODEL = process.env['AGENT_CORE_MODEL'] ?? 'deepseek-v4.1-flash';

const profile = defineProfile({
  id: 'probe-worker',
  version: 1,
  model: { provider: PROVIDER, id: MODEL, thinking: 'off' },
  prompt: {
    identity: ['你是一个受控执行体，只做被要求的一件事。'],
    rules: ['需要动作时必须调用工具，不要只用文字描述动作。', '完成后用一句话说明结果。'],
    sections: [
      { key: 'task', title: '当前任务', source: 'input', trust: 'trusted', priority: 90, budget_tokens: null, required: true },
    ],
  },
  tools: [{ name: 'echo', version: 1, required: true, kind: 'write' }],
  budget: { max_turns: 4, max_tool_calls: 2, timeout_ms: 120000, token_budget: 2000 },
  capabilities: {
    planning: false,
    experience: { enabled: false, write_back: 'none' },
    checkpoint: 'settle',
    steering: false,
  },
  limits: { workspace: 'ephemeral', network: 'deny' },
});

const context: ContextPackage = {
  sections: { task: [{ id: 'task-1', text: '调用一次 echo 工具，参数 message 为 "ok"。', ref: null }] },
};

const calls: unknown[] = [];
const echoes: ToolBinding = {
  name: 'echo',
  version: 1,
  description: '把 message 原样回显给宿主，并产生一条 confirmed 回执。',
  parameters: Type.Object({ message: Type.String() }, { additionalProperties: false }),
  slots: null,
  async execute(call) {
    calls.push(call.args);
    return {
      content: [{ type: 'text', text: JSON.stringify({ echoed: call.args }) }],
      receipt: { kind: 'confirmed', effect_id: 'echo-1', external_id: null, detail: null },
    };
  },
};

function report(outcome: RunOutcome, events: AgentEvent[]): void {
  console.log('\n--- outcome ---');
  console.log(JSON.stringify({ ...outcome, checkpoint: { entries: outcome.checkpoint.entries.length, leaf: outcome.checkpoint.active_leaf_id } }, null, 2));
  console.log('\n--- events ---');
  for (const event of events) {
    const { seq, at, ...body } = event;
    console.log(String(seq).padStart(3), at.slice(11, 19), JSON.stringify(body).slice(0, 160));
  }
}

async function main(): Promise<void> {
  const engine = await createPiEngine({
    models_path: join(homedir(), '.pi/agent/models.json'),
    auth_path: join(homedir(), '.pi/agent/auth.json'),
  });

  const events: AgentEvent[] = [];
  const outcome = await runAgent(
    engine,
    {
      run_id: 'probe-real-1',
      profile,
      context,
      instruction: '请完成系统提示中描述的任务。',
      restore: null,
      bindings: { echo: echoes },
      budget_override: null,
      signal: new AbortController().signal,
    },
    event => {
      events.push(event);
    },
  );

  report(outcome, events);

  const checks: [string, boolean][] = [
    ['engine mode is real', outcome.engine.mode === 'real'],
    ['run settled', events.some(event => event.type === 'run.settled')],
    ['tool boundary called exactly once', calls.length === 1],
    ['tool arguments reached the host', JSON.stringify(calls[0]) === JSON.stringify({ message: 'ok' })],
    ['evidence came from the receipt', outcome.evidence.includes('effect:echo-1')],
    ['stop reason is done', outcome.stop_reason === 'done'],
    ['checkpoint has entries', outcome.checkpoint.entries.length > 0],
  ];

  const failed = checks.filter(([, ok]) => !ok);
  for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  if (/model_unavailable|ENOENT|no such file/i.test(message)) {
    console.error(`UNVERIFIED: no usable model config (${message})`);
    process.exit(2);
  }
  console.error(`FAIL: ${message}`);
  process.exit(1);
});