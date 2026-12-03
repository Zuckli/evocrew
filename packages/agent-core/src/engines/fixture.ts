import type { AgentEngine, EngineRequest, EngineResult } from '../engine.js';
import { appendEntry, emptySession } from '../session.js';

/**
 * Deterministic engine. It exercises the core's gates, budget and evidence
 * chain without a model, so a fixture run can never be mistaken for inference:
 * its `mode` is `fixture` and the outcome carries it.
 */

export interface FixtureToolCall {
  name: string;
  args: unknown;
  slot_ref: string | null;
}

export interface FixtureTurn {
  text: string | null;
  tool: FixtureToolCall | null;
}

export interface FixtureScript {
  turns: FixtureTurn[];
}

export const say = (text: string): FixtureTurn => ({ text, tool: null });

export const use = (name: string, args: unknown, slotRef: string | null = null): FixtureTurn => ({
  text: null,
  tool: { name, args, slot_ref: slotRef },
});

export function fixtureScript(turns: FixtureTurn[]): FixtureScript {
  return { turns };
}

export function createFixtureEngine(scripts: Record<string, FixtureScript>): AgentEngine {
  return {
    name: 'fixture',
    version: '1',
    mode: 'fixture',
    async run(request: EngineRequest): Promise<EngineResult> {
      let checkpoint = request.checkpoint ?? emptySession(request.run_id);
      const script = scripts[request.run_id];
      let text = '';

      for (const [index, turn] of (script?.turns ?? []).entries()) {
        if (request.signal.aborted) return { outcome: 'aborted', text, checkpoint, error: null };
        if (!request.guard.beginTurn()) {
          request.emit({ type: 'budget.exhausted', limit: 'max_turns' });
          return { outcome: 'settled', text, checkpoint, error: null };
        }
        const turnNo = index + 1;
        request.emit({ type: 'turn.started', turn: turnNo });
        const at = new Date().toISOString();

        if (turn.text !== null) {
          request.emit({ type: 'text.delta', text: turn.text });
          request.emit({ type: 'message.end', role: 'assistant', text: turn.text });
          text = turn.text;
          checkpoint = appendEntry(checkpoint, {
            id: `fixture-entry-${turnNo}`,
            kind: 'message',
            role: 'assistant',
            text: turn.text,
            at,
          });
        }

        if (turn.tool !== null) {
          const callId = `fixture-call-${turnNo}`;
          const outcome = await request.tools.invoke(
            turn.tool.name,
            turn.tool.args,
            turn.tool.slot_ref,
            callId,
          );
          const summary = outcome.ok
            ? `${outcome.result.receipt.kind}${outcome.result.receipt.effect_id ? `:${outcome.result.receipt.effect_id}` : ''}`
            : `denied:${outcome.reason_code}`;
          request.emit({ type: 'message.end', role: 'tool', text: summary });
          checkpoint = appendEntry(checkpoint, {
            id: `fixture-entry-${turnNo}-tool`,
            kind: 'tool',
            role: 'tool',
            text: summary,
            at,
          });
        }
      }

      return { outcome: 'settled', text, checkpoint, error: null };
    },
  };
}