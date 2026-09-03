import { Value } from 'typebox/value';
import { Type, type TSchema } from 'typebox';
import { AgentCoreError } from './errors.js';
import { digestOf } from './hash.js';
import type { EmitFn, ReceiptKind } from './events.js';
import type { Budget, ProfileTool } from './profile.js';

/**
 * Tools are the only place a side effect can happen, and the core performs none
 * itself: every tool is a host-supplied binding. No binding, no tool.
 */

export interface ToolSlot {
  effect_id: string;
  payload_digest: string;
  args: Record<string, unknown>;
}

export interface ToolCall {
  call_id: string;
  tool: string;
  args: unknown;
  /** Which pre-issued slot this call refers to; null when the tool needs none. */
  slot_ref: string | null;
}

export interface EffectReceipt {
  kind: ReceiptKind;
  effect_id: string | null;
  external_id: string | null;
  detail: string | null;
}

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  receipt: EffectReceipt;
}

export interface ToolBinding {
  name: string;
  version: number;
  /** Shown to the model; a tool nobody can describe should not be exposed. */
  description: string;
  /** Structural schema checked at the boundary, before `execute` runs. */
  parameters: TSchema;
  /** null = this tool takes free arguments; otherwise args must match an issued slot. */
  slots: ToolSlot[] | null;
  execute(call: ToolCall, signal: AbortSignal): Promise<ToolResult>;
}

export type DenialCode =
  | 'tool_unbound'
  | 'tool_args_invalid'
  | 'tool_slot_required'
  | 'tool_slot_unknown'
  | 'tool_slot_args_mismatch'
  | 'budget_exhausted';

export type ToolInvocation =
  | { ok: true; result: ToolResult }
  | { ok: false; reason_code: DenialCode; detail: Record<string, unknown> };

/** Budget counters. Exhaustion is a return value, never a thrown string. */
export class BudgetGuard {
  readonly used = { turns: 0, tool_calls: 0 };
  exhausted: 'max_turns' | 'max_tool_calls' | 'timeout' | null = null;

  constructor(readonly budget: Budget) {}

  beginTurn(): boolean {
    this.used.turns += 1;
    if (this.budget.max_turns > 0 && this.used.turns > this.budget.max_turns) {
      this.exhausted ??= 'max_turns';
      return false;
    }
    return true;
  }

  beginToolCall(): boolean {
    this.used.tool_calls += 1;
    if (this.budget.max_tool_calls > 0 && this.used.tool_calls > this.budget.max_tool_calls) {
      this.exhausted ??= 'max_tool_calls';
      return false;
    }
    return true;
  }

  markTimeout(): void {
    this.exhausted ??= 'timeout';
  }
}

export interface ToolRuntimeOptions {
  profileTools: readonly ProfileTool[];
  bindings: Record<string, ToolBinding>;
  guard: BudgetGuard;
  emit: EmitFn;
  signal: AbortSignal;
}

export class ToolRuntime {
  private readonly tools: Map<string, ProfileTool>;
  private readonly bindings: Map<string, ToolBinding>;
  private readonly receipts: EffectReceipt[] = [];
  private readonly guard: BudgetGuard;
  private readonly emit: EmitFn;
  private readonly signal: AbortSignal;

  constructor(options: ToolRuntimeOptions) {
    this.tools = new Map(options.profileTools.map(tool => [tool.name, tool]));
    this.bindings = new Map(Object.entries(options.bindings));
    this.guard = options.guard;
    this.emit = options.emit;
    this.signal = options.signal;
  }

  /** Declared names — what the model may attempt, independent of what exists. */
  get declared(): string[] {
    return [...this.tools.keys()];
  }

  /** The host implementation behind a name, if one is bound at the declared version. */
  binding(name: string): ToolBinding | null {
    const declared = this.tools.get(name);
    const binding = this.bindings.get(name);
    if (!declared || !binding || binding.version !== declared.version) return null;
    return binding;
  }

  /** Names that are declared *and* bound: the actually reachable surface. */
  get available(): string[] {
    return [...this.tools.values()]
      .filter(tool => this.bindings.get(tool.name)?.version === tool.version)
      .map(tool => tool.name);
  }

  /** Every receipt produced so far, in call order. */
  get collected(): readonly EffectReceipt[] {
    return this.receipts;
  }

  /**
   * Only `required` tools must be bound. An optional tool that is declared but
   * unbound stays attemptable and is denied at call time — that is deliberate:
   * a run should not fail because a nicety is missing, but the model must not
   * silently get it either.
   */
  missingBindings(): string[] {
    const missing: string[] = [];
    for (const tool of this.tools.values()) {
      if (!tool.required) continue;
      const binding = this.bindings.get(tool.name);
      if (!binding || binding.version !== tool.version) missing.push(`${tool.name}@${tool.version}`);
    }
    return missing;
  }

  async invoke(tool: string, args: unknown, slotRef: string | null, callId: string): Promise<ToolInvocation> {
    const declared = this.tools.get(tool);
    const binding = this.bindings.get(tool);
    if (!declared || !binding || binding.version !== declared.version) {
      return this.deny(callId, tool, 'tool_unbound', { declared: Boolean(declared) });
    }

    const slotCheck = this.checkSlot(binding, args, slotRef);
    if (!slotCheck.ok) return this.deny(callId, tool, slotCheck.reason_code, slotCheck.detail);

    if (!Value.Check(binding.parameters, args)) {
      const errors = [...Value.Errors(binding.parameters, args)]
        .slice(0, 10)
        .map(error => `${error.instancePath || '/'}: ${error.message}`);
      return this.deny(callId, tool, 'tool_args_invalid', { errors });
    }

    if (!this.guard.beginToolCall()) {
      this.emit({ type: 'budget.exhausted', limit: 'max_tool_calls' });
      return this.deny(callId, tool, 'budget_exhausted', { limit: 'max_tool_calls' });
    }

    const argsDigest = digestOf(args);
    this.emit({ type: 'tool.started', call_id: callId, tool, args_digest: argsDigest });
    const startedAt = Date.now();
    try {
      const result = await binding.execute({ call_id: callId, tool, args, slot_ref: slotRef }, this.signal);
      this.receipts.push(result.receipt);
      this.emit({
        type: 'tool.finished',
        call_id: callId,
        tool,
        outcome: result.receipt.kind,
        duration_ms: Date.now() - startedAt,
      });
      return { ok: true, result };
    } catch (error) {
      this.emit({
        type: 'tool.finished',
        call_id: callId,
        tool,
        outcome: 'error',
        duration_ms: Date.now() - startedAt,
      });
      throw error;
    }
  }

  private checkSlot(
    binding: ToolBinding,
    args: unknown,
    slotRef: string | null,
  ): { ok: true } | { ok: false; reason_code: DenialCode; detail: Record<string, unknown> } {
    if (binding.slots === null) return { ok: true };
    if (!slotRef) return { ok: false, reason_code: 'tool_slot_required', detail: { slots: binding.slots.length } };
    const slot = binding.slots.find(candidate => candidate.effect_id === slotRef);
    if (!slot) return { ok: false, reason_code: 'tool_slot_unknown', detail: { slot_ref: slotRef } };
    if (digestOf(args) !== digestOf(slot.args)) {
      return { ok: false, reason_code: 'tool_slot_args_mismatch', detail: { slot_ref: slotRef } };
    }
    return { ok: true };
  }

  private deny(callId: string, tool: string, code: DenialCode, detail: Record<string, unknown>): ToolInvocation {
    this.emit({ type: 'tool.denied', call_id: callId, tool, reason_code: code });
    return { ok: false, reason_code: code, detail };
  }
}

/**
 * Evidence is derived from receipts only. Model prose never enters this list.
 */
export function evidenceFrom(receipts: readonly EffectReceipt[]): string[] {
  const evidence: string[] = [];
  for (const receipt of receipts) {
    if (receipt.kind !== 'confirmed' && receipt.kind !== 'existing') continue;
    if (receipt.effect_id) evidence.push(`effect:${receipt.effect_id}`);
    else if (receipt.external_id) evidence.push(`external:${receipt.external_id}`);
  }
  return [...new Set(evidence)];
}

export function requireBindings(runtime: ToolRuntime): void {
  const missing = runtime.missingBindings();
  if (missing.length) throw new AgentCoreError('tool_binding_missing', { missing });
}

/**
 * What the model sees for a tool.
 *
 * A slot-bound tool is declared as `{ slot_ref, args }` so the model can only
 * point at a pre-issued action and fill in its data — it never invents an
 * effect id, and it never rewrites an argument the host already fixed.
 */
export function declaredParameters(binding: ToolBinding): TSchema {
  if (binding.slots === null) return binding.parameters;
  return Type.Object({ slot_ref: Type.String(), args: binding.parameters }, { additionalProperties: false });
}

export function splitCall(
  binding: ToolBinding,
  params: unknown,
): { args: unknown; slot_ref: string | null } {
  if (binding.slots === null) return { args: params, slot_ref: null };
  const shaped = params as { slot_ref?: unknown; args?: unknown };
  return {
    args: shaped.args,
    slot_ref: typeof shaped.slot_ref === 'string' ? shaped.slot_ref : null,
  };
}