import type { AssembledContext } from './context.js';
import type { EmitFn, SessionCheckpoint } from './events.js';
import type { AgentProfile, Budget } from './profile.js';
import type { BudgetGuard, ToolRuntime } from './tools.js';

/**
 * The engine is the model loop. Everything a role cares about — gating, budget,
 * evidence, events — stays in the core; the engine only turns context into
 * turns and asks the core's ToolRuntime to perform calls.
 */

export interface EngineRequest {
  run_id: string;
  profile: AgentProfile;
  budget: Budget;
  assembled: AssembledContext;
  instruction: string;
  checkpoint: SessionCheckpoint | null;
  tools: ToolRuntime;
  guard: BudgetGuard;
  signal: AbortSignal;
  emit: EmitFn;
}

export interface EngineResult {
  outcome: 'settled' | 'aborted' | 'error';
  text: string;
  checkpoint: SessionCheckpoint;
  error: { code: string; detail: Record<string, unknown> } | null;
}

export interface AgentEngine {
  readonly name: string;
  readonly version: string;
  readonly mode: 'fixture' | 'real';
  run(request: EngineRequest): Promise<EngineResult>;
}