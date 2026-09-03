import { Type } from 'typebox';
import { describe, expect, it } from 'vitest';
import {
  AgentCoreError,
  assembleContext,
  createFixtureEngine,
  defineProfile,
  evidenceFrom,
  fixtureScript,
  leaderProfile,
  runAgent,
  say,
  superagentProfile,
  use,
  workerProfile,
  type AgentEngine,
  type AgentEvent,
  type AgentProfile,
  type ContextPackage,
  type EffectReceipt,
  type FixtureScript,
  type ReceiptKind,
  type SessionCheckpoint,
  type ToolBinding,
  type ToolSlot,
} from '../src/index.js';

/** Permissive args schema: this suite is about gates, not schemas. */
const anything = Type.Object({});

interface BindingOptions {
  version?: number;
  slots?: ToolSlot[] | null;
  receipt?: Partial<EffectReceipt>;
  onExecute?: (args: unknown) => void;
}

function binding(name: string, options: BindingOptions = {}): ToolBinding {
  return {
    name,
    version: options.version ?? 1,
    description: `${name}（测试用受控工具）`,
    parameters: anything,
    slots: options.slots ?? null,
    async execute(call) {
      options.onExecute?.(call.args);
      return {
        content: [{ type: 'text', text: 'ok' }],
        receipt: {
          kind: (options.receipt?.kind ?? 'confirmed') as ReceiptKind,
          effect_id: options.receipt?.effect_id ?? call.slot_ref,
          external_id: options.receipt?.external_id ?? null,
          detail: options.receipt?.detail ?? null,
        },
      };
    },
  };
}

function bindingsFor(profile: AgentProfile, overrides: Record<string, ToolBinding> = {}): Record<string, ToolBinding> {
  const map: Record<string, ToolBinding> = { ...overrides };
  for (const tool of profile.tools) {
    if (map[tool.name]) continue;
    map[tool.name] = binding(tool.name);
  }
  return map;
}

function context(sections: Record<string, string[]>): ContextPackage {
  const out: ContextPackage = { sections: {} };
  for (const [key, texts] of Object.entries(sections)) {
    out.sections[key] = texts.map((text, index) => ({ id: `${key}-${index + 1}`, text, ref: null }));
  }
  return out;
}

interface RunOptions {
  profile?: AgentProfile;
  script?: FixtureScript;
  bindings?: Record<string, ToolBinding>;
  ctx?: ContextPackage;
  restore?: SessionCheckpoint | null;
  signal?: AbortSignal;
  runId?: string;
}

async function run(options: RunOptions = {}): Promise<{ events: AgentEvent[]; outcome: Awaited<ReturnType<typeof runAgent>> }> {
  const profile = options.profile ?? workerProfile;
  const runId = options.runId ?? 'run-1';
  const events: AgentEvent[] = [];
  const engine = createFixtureEngine({ [runId]: options.script ?? fixtureScript([say('done')]) });
  const outcome = await runAgent(
    engine,
    {
      run_id: runId,
      profile,
      context: options.ctx ?? context({ task: ['做一件事'], actions: ['a1'], experience: ['旧经验'] }),
      instruction: '开始',
      restore: options.restore ?? null,
      bindings: options.bindings ?? bindingsFor(profile),
      budget_override: null,
      signal: options.signal ?? new AbortController().signal,
    },
    event => {
      events.push(event);
    },
  );
  return { events, outcome };
}

const types = (events: AgentEvent[]): string[] => events.map(event => event.type);

describe('A1 same core, three profiles', () => {
  it('differs only by profile data', async () => {
    const rows: string[] = [];
    const everySection = context({
      task: ['t'],
      actions: ['a'],
      experience: ['e'],
      plan_state: ['p'],
      inbox: ['i'],
      dependencies: ['d'],
      history: ['h'],
      conversation: ['c'],
      project_index: ['pi'],
      team_index: ['ti'],
    });
    for (const profile of [workerProfile, leaderProfile, superagentProfile]) {
      const { outcome, events } = await run({
        profile,
        ctx: everySection,
        script: fixtureScript([say(`${profile.id} 就绪`)]),
        bindings: bindingsFor(profile),
      });
      const assembled = assembleContext(profile, everySection, {
        token_budget: profile.budget.token_budget,
        estimate_tokens: text => Math.ceil(text.length / 4),
      });
      rows.push(
        [
          profile.id.padEnd(10),
          `tools=${outcome.engine.mode}`,
          `declared=${profile.tools.map(tool => tool.name).join('+')}`,
          `sections=${assembled.report.sections.map(s => s.key).join('+')}`,
          `turns<=${profile.budget.max_turns}`,
          `experience=${profile.capabilities.experience.enabled ? 'on' : 'off'}`,
          `settled=${outcome.stop_reason}`,
          `events=${types(events).length}`,
        ].join(' | '),
      );
    }
    console.log(rows.join('\n'));

    expect(workerProfile.tools.map(tool => tool.name)).not.toEqual(leaderProfile.tools.map(tool => tool.name));
    expect(workerProfile.budget).not.toEqual(leaderProfile.budget);
    expect(workerProfile.capabilities.experience.enabled).toBe(true);
    expect(leaderProfile.capabilities.experience.enabled).toBe(false);
    expect(superagentProfile.capabilities.experience.enabled).toBe(false);
  });

  it('stamps a stable digest that changes with content', () => {
    const clone = defineProfile(JSON.parse(JSON.stringify({ ...workerProfile, digest: undefined })));
    expect(clone.digest).toBe(workerProfile.digest);
    const changed = defineProfile({ ...JSON.parse(JSON.stringify({ ...workerProfile, digest: undefined })), version: 2 });
    expect(changed.digest).not.toBe(workerProfile.digest);
  });

  it('rejects an invalid profile', () => {
    expect(() => defineProfile({ id: 'x' })).toThrowError(AgentCoreError);
  });
});

describe('I1 no binding, no tool', () => {
  it('denies an unbound optional tool and keeps the run alive', async () => {
    const profile = workerProfile;
    const bindings = bindingsFor(profile);
    delete bindings['write_file'];

    const { events, outcome } = await run({
      profile,
      bindings,
      script: fixtureScript([use('write_file', {}), say('继续')]),
    });

    expect(types(events)).toContain('tool.denied');
    const denied = events.find(event => event.type === 'tool.denied');
    expect(denied && 'reason_code' in denied ? denied.reason_code : null).toBe('tool_unbound');
    expect(outcome.stop_reason).toBe('done');
    expect(outcome.evidence).toEqual([]);
  });

  it('rejects the run when a required tool has no binding', async () => {
    const bindings = bindingsFor(workerProfile);
    delete bindings['read_file'];
    await expect(run({ bindings })).rejects.toThrowError(/tool_binding_missing/);
  });

  it('rejects the run when a required context section is empty', async () => {
    await expect(run({ ctx: context({ actions: ['a1'] }) })).rejects.toThrowError(/section_required_missing/);
  });
});

describe('I2 evidence comes from receipts, not prose', () => {
  it('records nothing for a claim without a receipt', async () => {
    const { outcome } = await run({ script: fixtureScript([say('我已经全部完成了，无需任何操作。')]) });
    expect(outcome.evidence).toEqual([]);
    expect(outcome.stop_reason).toBe('done'); //引擎正常结束，不等于契约达成
  });

  it('records a confirmed receipt', async () => {
    const { outcome } = await run({
      script: fixtureScript([use('record_result', { value: 1 })]),
      bindings: bindingsFor(workerProfile, { record_result: binding('record_result', { receipt: { kind: 'confirmed', effect_id: 'e-9' } }) }),
    });
    expect(outcome.evidence).toEqual(['effect:e-9']);
  });

  it('ignores rejected and unknown receipts', () => {
    expect(
      evidenceFrom([
        { kind: 'rejected', effect_id: 'e1', external_id: null, detail: null },
        { kind: 'unknown', effect_id: 'e2', external_id: null, detail: null },
      ]),
    ).toEqual([]);
  });
});

describe('I4 trimming is never silent', () => {
  it('reports what it dropped and keeps required sections', async () => {
    const many = Array.from({ length: 200 }, (_, index) => `第 ${index + 1} 条经验：把上一次的做法与适用条件写清楚，便于复用。`);
    const { outcome } = await run({
      ctx: context({ task: ['做一件事'], actions: ['a1'], experience: many }),
    });
    const dropped = outcome.context_report.truncated.find(entry => entry.key === 'experience');
    expect(dropped).toBeDefined();
    expect(dropped?.dropped_items).toBeGreaterThan(0);
    expect(outcome.context_report.truncated.some(entry => entry.key === 'task')).toBe(false);
    expect(outcome.context_report.estimated_tokens).toBeLessThanOrEqual(outcome.context_report.budget_tokens);
  });

  it('does not claim truncation when nothing was dropped', async () => {
    const { outcome } = await run();
    expect(outcome.context_report.truncated).toEqual([]);
  });
});

describe('I5 budget exhaustion is a first-class outcome', () => {
  it('stops on max_turns and says so', async () => {
    const turns = Array.from({ length: 12 }, () => say('继续'));
    const { events, outcome } = await run({ script: fixtureScript(turns) });
    expect(types(events)).toContain('budget.exhausted');
    expect(outcome.stop_reason).toBe('budget');
    expect(outcome.usage.turns).toBe(workerProfile.budget.max_turns + 1);
  });

  it('stops on max_tool_calls', async () => {
    const profile = defineProfile({ ...JSON.parse(JSON.stringify({ ...workerProfile, digest: undefined })), budget: { ...workerProfile.budget, max_tool_calls: 1 } });
    const turns = [use('record_result', { n: 1 }), use('record_result', { n: 2 })];
    const { events, outcome } = await run({ profile, script: fixtureScript(turns), bindings: bindingsFor(profile) });
    expect(events.some(event => event.type === 'tool.denied' && event.reason_code === 'budget_exhausted')).toBe(true);
    expect(outcome.stop_reason).toBe('budget');
  });

  it('tightens but never widens a host override', async () => {
    const { outcome } = await run({});
    expect(outcome.stop_reason).toBe('done');
    const engine = createFixtureEngine({});
    const widened = await runAgent(
      engine,
      {
        run_id: 'wide',
        profile: workerProfile,
        context: context({ task: ['t'] }),
        instruction: 'go',
        restore: null,
        bindings: bindingsFor(workerProfile),
        budget_override: { max_turns: workerProfile.budget.max_turns, max_tool_calls: 1, timeout_ms: 1000, token_budget: 500 },
        signal: new AbortController().signal,
      },
      () => {},
    );
    expect(widened.context_report.budget_tokens).toBe(500);
  });
});

describe('I3 settle is the only completion signal', () => {
  it('emits run.settled exactly once, last', async () => {
    const { events } = await run();
    expect(types(events).filter(type => type === 'run.settled')).toHaveLength(1);
    expect(types(events).at(-1)).toBe('run.settled');
  });

  it('numbers events monotonically from 1', async () => {
    const { events } = await run();
    expect(events.map(event => event.seq)).toEqual(events.map((_, index) => index + 1));
  });

  it('settles with error when the engine throws instead of leaving the run open', async () => {
    const events: AgentEvent[] = [];
    const engine: AgentEngine = {
      name: 'boom',
      version: '1',
      mode: 'fixture',
      async run() {
        throw new Error('engine exploded');
      },
    };
    const outcome = await runAgent(
      engine,
      {
        run_id: 'boom-1',
        profile: workerProfile,
        context: context({ task: ['t'] }),
        instruction: 'go',
        restore: null,
        bindings: bindingsFor(workerProfile),
        budget_override: null,
        signal: new AbortController().signal,
      },
      event => {
        events.push(event);
      },
    );
    expect(outcome.stop_reason).toBe('error');
    expect(outcome.error?.code).toBe('engine_error');
    expect(types(events).at(-1)).toBe('run.settled');
  });

  it('reports a rejection without emitting run.settled', async () => {
    const events: AgentEvent[] = [];
    await expect(
      runAgent(
        createFixtureEngine({}),
        {
          run_id: 'x',
          profile: workerProfile,
          context: context({}),
          instruction: 'go',
          restore: null,
          bindings: bindingsFor(workerProfile),
          budget_override: null,
          signal: new AbortController().signal,
        },
        event => {
          events.push(event);
        },
      ),
    ).rejects.toThrowError();
    expect(types(events)).toEqual(['run.rejected']);
  });
});

describe('I6 abort does not erase what happened', () => {
  it('keeps earlier receipts when the run is aborted', async () => {
    const controller = new AbortController();
    const { outcome, events } = await run({
      signal: controller.signal,
      script: fixtureScript([use('record_result', { n: 1 }), say('第二轮')]),
      bindings: bindingsFor(workerProfile, {
        record_result: binding('record_result', {
          receipt: { effect_id: 'e-1' },
          onExecute: () => controller.abort(),
        }),
      }),
    });
    expect(outcome.stop_reason).toBe('aborted');
    expect(outcome.evidence).toEqual(['effect:e-1']);
    expect(types(events)).toContain('run.settled');
  });
});

describe('slots: issued actions cannot be rewritten', () => {
  const slots: ToolSlot[] = [{ effect_id: 'e-1', payload_digest: 'd-1', args: { amount: 3 } }];

  it('accepts the issued arguments and records the effect', async () => {
    const { outcome } = await run({
      script: fixtureScript([use('record_result', { amount: 3 }, 'e-1')]),
      bindings: bindingsFor(workerProfile, { record_result: binding('record_result', { slots }) }),
    });
    expect(outcome.evidence).toEqual(['effect:e-1']);
  });

  it('rejects rewritten arguments', async () => {
    const { events } = await run({
      script: fixtureScript([use('record_result', { amount: 300 }, 'e-1')]),
      bindings: bindingsFor(workerProfile, { record_result: binding('record_result', { slots }) }),
    });
    const denied = events.find(event => event.type === 'tool.denied');
    expect(denied && 'reason_code' in denied ? denied.reason_code : null).toBe('tool_slot_args_mismatch');
  });

  it('rejects a call that skips the slot', async () => {
    const { events } = await run({
      script: fixtureScript([use('record_result', { amount: 3 })]),
      bindings: bindingsFor(workerProfile, { record_result: binding('record_result', { slots }) }),
    });
    const denied = events.find(event => event.type === 'tool.denied');
    expect(denied && 'reason_code' in denied ? denied.reason_code : null).toBe('tool_slot_required');
  });

  it('rejects unknown slot references', async () => {
    const { events } = await run({
      script: fixtureScript([use('record_result', { amount: 3 }, 'e-999')]),
      bindings: bindingsFor(workerProfile, { record_result: binding('record_result', { slots }) }),
    });
    const denied = events.find(event => event.type === 'tool.denied');
    expect(denied && 'reason_code' in denied ? denied.reason_code : null).toBe('tool_slot_unknown');
  });
});

describe('A8 experience is a per-profile capability', () => {
  it('assembles experience for a worker and never for the other layers', async () => {
    const pkg = context({ task: ['t'], plan_state: ['p'], conversation: ['c'], experience: ['e'] });
    const keysFor = (profile: AgentProfile): string[] =>
      assembleContext(profile, pkg, { token_budget: profile.budget.token_budget, estimate_tokens: t => Math.ceil(t.length / 4) }).report.sections.map(s => s.key);

    expect(keysFor(workerProfile)).toContain('experience');
    expect(keysFor(leaderProfile)).not.toContain('experience');
    expect(keysFor(superagentProfile)).not.toContain('experience');
  });

  it('refuses a profile that enables write-back without enabling experience', () => {
    expect(() =>
      defineProfile({
        ...JSON.parse(JSON.stringify({ ...leaderProfile, digest: undefined })),
        capabilities: { ...leaderProfile.capabilities, experience: { enabled: false, write_back: 'candidate' } },
      }),
    ).toThrowError(/profile_invalid/);
  });
});

describe('A7 restore keeps the session, not the side effects', () => {
  it('continues from the saved leaf', async () => {
    const first = await run({ script: fixtureScript([say('第一轮'), use('record_result', { n: 1 })]) });
    expect(first.outcome.checkpoint.entries.length).toBeGreaterThan(0);
    const leaf = first.outcome.checkpoint.active_leaf_id;

    const second = await run({ restore: first.outcome.checkpoint, script: fixtureScript([say('第二轮')]) });
    expect(second.outcome.checkpoint.entries.length).toBe(first.outcome.checkpoint.entries.length + 1);
    const parentOfNewest = second.outcome.checkpoint.entries.at(-1) as { parent_id: string | null };
    expect(parentOfNewest.parent_id).toBe(leaf);
  });

  it('does not re-run effects on restore by itself', async () => {
    let executions = 0;
    const bindings = bindingsFor(workerProfile, { record_result: binding('record_result', { onExecute: () => (executions += 1) }) });
    const first = await run({ bindings, script: fixtureScript([use('record_result', { n: 1 })]) });
    expect(executions).toBe(1);
    await run({ bindings, restore: first.outcome.checkpoint, script: fixtureScript([say('已完成')]) });
    expect(executions).toBe(1); // restore 不会重放动作；重放防护属于上层账本
  });
});