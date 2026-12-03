/**
 * AgentEvent: the ordered facts of one run.
 *
 * `text.delta` is the only droppable type. Everything else must survive to the
 * host, because it is what the host reconciles against. `run.settled` is the
 * only completion signal.
 */

export type ReceiptKind = 'confirmed' | 'existing' | 'rejected' | 'unknown';

export type StopReason = 'done' | 'aborted' | 'budget' | 'contract_unmet' | 'error';

export interface ContextSectionReport {
  key: string;
  items: number;
  included: number;
  tokens: number;
  required_missing: boolean;
}

export interface ContextReport {
  estimated_tokens: number;
  budget_tokens: number;
  sections: ContextSectionReport[];
  /** Empty means nothing was dropped. Non-empty is the proof that trimming was visible. */
  truncated: { key: string; dropped_items: number }[];
}

export interface SessionCheckpoint {
  format_version: number;
  header: Record<string, unknown>;
  entries: unknown[];
  active_leaf_id: string | null;
}

export type AgentEvent =
  | { seq: number; at: string; type: 'run.started'; run_id: string; profile_digest: string; engine: string }
  | { seq: number; at: string; type: 'context.assembled'; report: ContextReport }
  | { seq: number; at: string; type: 'turn.started'; turn: number }
  | { seq: number; at: string; type: 'text.delta'; text: string }
  | { seq: number; at: string; type: 'message.end'; role: string; text: string }
  | { seq: number; at: string; type: 'tool.started'; call_id: string; tool: string; args_digest: string }
  | {
      seq: number;
      at: string;
      type: 'tool.finished';
      call_id: string;
      tool: string;
      outcome: ReceiptKind | 'error';
      duration_ms: number;
    }
  | { seq: number; at: string; type: 'tool.denied'; call_id: string; tool: string; reason_code: string }
  | { seq: number; at: string; type: 'checkpoint.saved'; checkpoint_id: string; leaf_id: string | null }
  | { seq: number; at: string; type: 'budget.exhausted'; limit: 'max_turns' | 'max_tool_calls' | 'timeout' }
  | { seq: number; at: string; type: 'run.rejected'; reason_code: string; detail: Record<string, unknown> }
  | { seq: number; at: string; type: 'engine.warning'; code: string; detail: Record<string, unknown> }
  | { seq: number; at: string; type: 'run.settled'; stop_reason: StopReason };

export type AgentEventBody = AgentEvent extends infer T
  ? T extends { seq: number; at: string }
    ? Omit<T, 'seq' | 'at'>
    : never
  : never;

export type EmitFn = (event: AgentEventBody) => void;

/** Monotonic sequencer. The host owns durability; the core owns ordering. */
export class EventSequencer {
  private next = 1;

  emit(sink: (event: AgentEvent) => void, body: AgentEventBody): AgentEvent {
    const event = { ...body, seq: this.next, at: new Date().toISOString() } as AgentEvent;
    this.next += 1;
    sink(event);
    return event;
  }
}

export function collectSink(target: AgentEvent[]): (event: AgentEvent) => void {
  return event => {
    target.push(event);
  };
}