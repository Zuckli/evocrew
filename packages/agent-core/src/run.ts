import { assembleContext, defaultEstimateTokens, type ContextPackage } from './context.js';
import type { AgentEngine, EngineResult } from './engine.js';
import { AgentCoreError } from './errors.js';
import {
  EventSequencer,
  type AgentEvent,
  type ContextReport,
  type EmitFn,
  type SessionCheckpoint,
  type StopReason,
} from './events.js';
import { effectiveBudget, type AgentProfile, type Budget } from './profile.js';
import { checkpointId, emptySession } from './session.js';
import { BudgetGuard, ToolRuntime, evidenceFrom, requireBindings, type ToolBinding } from './tools.js';

export interface RunRequest {
  /** Opaque to the core: any host string. */
  run_id: string;
  profile: AgentProfile;
  context: ContextPackage;
  /** The task for this attempt, delivered as a user message, not as a prompt section. */
  instruction: string;
  restore: SessionCheckpoint | null;
  bindings: Record<string, ToolBinding>;
  /** May tighten; never widen. */
  budget_override: Budget | null;
  signal: AbortSignal;
}

export interface RunOutcome {
  stop_reason: StopReason;
  evidence: string[];
  checkpoint: SessionCheckpoint;
  usage: { turns: number; tool_calls: number };
  context_report: ContextReport;
  profile_digest: string;
  engine: { name: string; version: string; mode: 'fixture' | 'real' };
  text: string;
  /** Present when the engine failed; a run that started always settles. */
  error: { code: string; detail: Record<string, unknown> } | null;
}

export interface RunOptions {
  estimate_tokens?: (text: string) => number;
}

/**
 * One agent run. Same implementation for every layer; only the profile differs.
 *
 * Order is fixed: validate bindings → assemble context → admit → run → settle.
 * A rejected run emits `run.rejected` and throws; it never emits `run.settled`,
 * because it never ran.
 */
export async function runAgent(
  engine: AgentEngine,
  request: RunRequest,
  sink: (event: AgentEvent) => void,
  options: RunOptions = {},
): Promise<RunOutcome> {
  const sequencer = new EventSequencer();
  const emit: EmitFn = body => {
    sequencer.emit(sink, body);
  };

  if (request.signal.aborted) {
    emit({ type: 'run.rejected', reason_code: 'run_aborted', detail: { stage: 'admission' } });
    throw new AgentCoreError('run_aborted', { stage: 'admission' });
  }

  const budget = effectiveBudget(request.profile, request.budget_override);
  const guard = new BudgetGuard(budget);

  // 1. Every declared tool must have a host binding of the same version.
  const preflight = new ToolRuntime({
    profileTools: request.profile.tools,
    bindings: request.bindings,
    guard,
    emit,
    signal: request.signal,
  });
  try {
    requireBindings(preflight);
  } catch (error) {
    const missing = error instanceof AgentCoreError ? (error.detail.missing as string[]) : [];
    emit({ type: 'run.rejected', reason_code: 'tool_binding_missing', detail: { missing } });
    throw error;
  }

  // 2. Context assembly is visible: the report goes into the outcome and the stream.
  const assembled = assembleContext(request.profile, request.context, {
    token_budget: budget.token_budget,
    estimate_tokens: options.estimate_tokens ?? defaultEstimateTokens,
  });
  if (assembled.missing_required.length) {
    emit({
      type: 'run.rejected',
      reason_code: 'section_required_missing',
      detail: { sections: assembled.missing_required },
    });
    throw new AgentCoreError('section_required_missing', { sections: assembled.missing_required });
  }

  emit({
    type: 'run.started',
    run_id: request.run_id,
    profile_digest: request.profile.digest,
    engine: `${engine.name}@${engine.version}/${engine.mode}`,
  });
  emit({ type: 'context.assembled', report: assembled.report });

  // 3. Timeout is a budget, not an exception path.
  const controller = new AbortController();
  const abortFromParent = (): void => controller.abort();
  request.signal.addEventListener('abort', abortFromParent, { once: true });
  const deadline = setTimeout(() => {
    guard.markTimeout();
    emit({ type: 'budget.exhausted', limit: 'timeout' });
    controller.abort();
  }, budget.timeout_ms);

  let result: EngineResult;
  try {
    result = await engine.run({
      run_id: request.run_id,
      profile: request.profile,
      budget,
      assembled,
      instruction: request.instruction,
      checkpoint: request.restore,
      tools: preflight,
      guard,
      signal: controller.signal,
      emit,
    });
  } catch (cause) {
    // A run that admitted and started must settle, even when the engine failed.
    const detail = { message: cause instanceof Error ? cause.message : String(cause) };
    emit({ type: 'engine.warning', code: 'engine_error', detail });
    result = {
      outcome: 'error',
      text: '',
      checkpoint: request.restore ?? emptySession(request.run_id),
      error: { code: 'engine_error', detail },
    };
  } finally {
    clearTimeout(deadline);
    request.signal.removeEventListener('abort', abortFromParent);
  }

  // 4. Settlement: evidence from receipts, stop reason from facts.
  const stopReason = settle(guard.exhausted, result.outcome);
  const checkpoint = result.checkpoint;
  emit({ type: 'checkpoint.saved', checkpoint_id: checkpointId(checkpoint), leaf_id: checkpoint.active_leaf_id });
  emit({ type: 'run.settled', stop_reason: stopReason });

  return {
    stop_reason: stopReason,
    evidence: evidenceFrom(preflight.collected),
    checkpoint,
    usage: { turns: guard.used.turns, tool_calls: guard.used.tool_calls },
    context_report: assembled.report,
    profile_digest: request.profile.digest,
    engine: { name: engine.name, version: engine.version, mode: engine.mode },
    text: result.text,
    error: result.error,
  };
}

function settle(exhausted: BudgetGuard['exhausted'], outcome: 'settled' | 'aborted' | 'error'): StopReason {
  if (outcome === 'error') return 'error';
  if (exhausted !== null) return 'budget';
  if (outcome === 'aborted') return 'aborted';
  return 'done';
}