/**
 * Layer 0 — one agent runtime, driven by a declarative profile.
 *
 * The core knows: profile, run, context section, tool binding, event, outcome.
 * It does not know the product's nouns; those arrive as opaque ids and
 * host-supplied bindings. Keep it that way.
 */

export { AgentCoreError, CORE_CODES, isCoreError, type CoreCode } from './errors.js';
export { canonical, digestOf, sha256, shortDigest } from './hash.js';

export {
  agentProfileSchema,
  budgetSchema,
  capabilitiesSchema,
  declaredTools,
  defineProfile,
  effectiveBudget,
  profileToolSchema,
  sectionSpecSchema,
  type AgentProfile,
  type AgentProfileInput,
  type Budget,
  type Capabilities,
  type ProfileTool,
  type SectionSpec,
} from './profile.js';

export {
  assembleContext,
  defaultEstimateTokens,
  type AssembledContext,
  type ContextItem,
  type ContextOptions,
  type ContextPackage,
} from './context.js';

export {
  collectSink,
  EventSequencer,
  type AgentEvent,
  type AgentEventBody,
  type ContextReport,
  type ContextSectionReport,
  type EmitFn,
  type ReceiptKind,
  type SessionCheckpoint,
  type StopReason,
} from './events.js';

export {
  BudgetGuard,
  evidenceFrom,
  requireBindings,
  ToolRuntime,
  type DenialCode,
  type EffectReceipt,
  type ToolBinding,
  type ToolCall,
  type ToolInvocation,
  type ToolResult,
  type ToolRuntimeOptions,
  type ToolSlot,
} from './tools.js';

export {
  appendEntry,
  checkpointId,
  emptySession,
  entryCount,
  leafId,
  SESSION_FORMAT_VERSION,
  type CoreSessionEntry,
} from './session.js';

export type { AgentEngine, EngineRequest, EngineResult } from './engine.js';

export { runAgent, type RunOptions, type RunOutcome, type RunRequest } from './run.js';

export {
  createFixtureEngine,
  fixtureScript,
  say,
  use,
  type FixtureScript,
  type FixtureToolCall,
  type FixtureTurn,
} from './engines/fixture.js';

export { createPiEngine, type PiEngineOptions } from './engines/pi.js';

export { THREE_LAYERS, leaderProfile, superagentProfile, workerProfile } from './profiles/three-layers.js';