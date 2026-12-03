import {
  Agent,
  type AgentEvent as PiEvent,
  type AgentMessage,
  type AgentTool,
  type StreamFn,
} from '@earendil-works/pi-agent-core';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { AgentEngine, EngineRequest, EngineResult } from '../engine.js';
import { AgentCoreError } from '../errors.js';
import { appendEntry, emptySession, type CoreSessionEntry } from '../session.js';
import { declaredParameters, splitCall, type ToolBinding } from '../tools.js';

/**
 * The real engine: Pi's agent loop, hosted by our core.
 *
 * Pi owns the model/tool loop; the core owns gating, budget, evidence and the
 * event stream. Nothing from Pi's CLI world (TUI, skills, extensions, resource
 * discovery) is loaded — tools come only from bindings the host supplied.
 */

export interface PiEngineOptions {
  /** Pre-built runtime; when omitted we create one from the operator's files. */
  model_runtime?: ModelRuntime;
  models_path?: string;
  auth_path?: string;
  version?: string;
}

export async function createPiEngine(options: PiEngineOptions = {}): Promise<AgentEngine> {
  const runtime =
    options.model_runtime ??
    (await ModelRuntime.create({
      ...(options.auth_path ? { authPath: options.auth_path } : {}),
      modelsPath: options.models_path ?? null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    }));

  return {
    name: 'pi',
    version: options.version ?? '1.4.0',
    mode: 'real',
    async run(request: EngineRequest): Promise<EngineResult> {
      const { profile } = request;
      const model = runtime.getModel(profile.model.provider, profile.model.id);
      if (!model) {
        throw new AgentCoreError('engine_error', {
          reason: 'model_unavailable',
          provider: profile.model.provider,
          id: profile.model.id,
        });
      }

      const piTools: AgentTool[] = [];
      for (const name of request.tools.declared) {
        const binding = request.tools.binding(name);
        if (!binding) continue; // declared but unbound: unreachable by construction
        piTools.push(toAgentTool(name, binding, request));
      }

      const messages = restoreMessages(request.checkpoint);
      const agent = new Agent({
        initialState: {
          model,
          thinkingLevel: profile.model.thinking,
          systemPrompt: request.assembled.system_prompt,
          tools: piTools,
          messages,
        },
        streamFn: ((model_, context, streamOptions) =>
          runtime.streamSimple(model_ as never, context as never, streamOptions as never)) as StreamFn,
        convertToLlm: input => input.filter(message => isLlmMessage(message)) as never,
      });

      let overBudget = false;
      let lastText = '';
      const unsubscribe = agent.subscribe((event: PiEvent) => {
        if (event.type === 'turn_start') {
          if (!request.guard.beginTurn()) {
            overBudget = true;
            request.emit({ type: 'budget.exhausted', limit: 'max_turns' });
            void agent.abort();
            return;
          }
          request.emit({ type: 'turn.started', turn: request.guard.used.turns });
        }
        if (event.type === 'message_update') {
          const delta = textDelta(event.assistantMessageEvent);
          if (delta) request.emit({ type: 'text.delta', text: delta });
        }
        if (event.type === 'message_end') {
          const message = event.message as { role?: string; content?: unknown };
          const text = messageText(message.content);
          if (message.role === 'assistant' && text) lastText = text;
          // A tool-only assistant turn has no prose to report; the tool events already carry it.
          if (message.role === 'assistant' && !text) return;
          request.emit({ type: 'message.end', role: message.role ?? 'unknown', text });
        }
      });

      const abortFromCore = (): void => {
        void agent.abort();
      };
      request.signal.addEventListener('abort', abortFromCore, { once: true });

      let error: EngineResult['error'] = null;
      let outcome: EngineResult['outcome'] = 'settled';
      try {
        await agent.prompt(request.instruction);
      } catch (cause) {
        const aborted = request.signal.aborted || overBudget;
        outcome = aborted ? 'aborted' : 'error';
        if (!aborted) {
          error = { code: 'engine_error', detail: { message: cause instanceof Error ? cause.message : String(cause) } };
          request.emit({ type: 'engine.warning', code: 'engine_error', detail: error.detail });
        }
      } finally {
        request.signal.removeEventListener('abort', abortFromCore);
        unsubscribe();
      }

      if (overBudget) outcome = 'settled';
      const checkpoint = toCheckpoint(request, agent.state.messages, lastText);
      return { outcome, text: lastText, checkpoint, error };
    },
  };
}

function toAgentTool(name: string, binding: ToolBinding, request: EngineRequest): AgentTool {
  return {
    name,
    label: name,
    description: binding.description,
    parameters: declaredParameters(binding),
    executionMode: 'sequential',
    execute: async (toolCallId, params) => {
      const call = splitCall(binding, params);
      const result = await request.tools.invoke(name, call.args, call.slot_ref, toolCallId);
      if (!result.ok) {
        return {
          content: [{ type: 'text', text: `denied:${result.reason_code}` }],
          details: { denied: result.reason_code, ...result.detail },
          isError: true,
        };
      }
      return {
        content: result.result.content,
        details: {
          receipt_kind: result.result.receipt.kind,
          effect_id: result.result.receipt.effect_id,
          external_id: result.result.receipt.external_id,
        },
      };
    },
  } as AgentTool;
}

function isLlmMessage(message: AgentMessage): boolean {
  const role = (message as { role?: string }).role;
  return role === 'system' || role === 'user' || role === 'assistant' || role === 'toolResult';
}

function textDelta(event: unknown): string {
  const shaped = event as { type?: string; delta?: unknown };
  return shaped.type === 'text_delta' && typeof shaped.delta === 'string' ? shaped.delta : '';
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(part => (part && typeof part === 'object' && (part as { type?: string }).type === 'text' ? String((part as { text?: unknown }).text ?? '') : ''))
    .join('');
}

function restoreMessages(checkpoint: EngineRequest['checkpoint']): AgentMessage[] {
  if (!checkpoint) return [];
  const messages: AgentMessage[] = [];
  for (const raw of checkpoint.entries) {
    const entry = raw as Partial<CoreSessionEntry>;
    if (entry.kind !== 'message' || !entry.role || !entry.text) continue;
    if (entry.role !== 'user' && entry.role !== 'assistant') continue;
    messages.push({
      role: entry.role,
      content: [{ type: 'text', text: entry.text }],
      timestamp: Date.parse(entry.at ?? '') || Date.now(),
    } as unknown as AgentMessage);
  }
  return messages;
}

function toCheckpoint(request: EngineRequest, messages: AgentMessage[], lastText: string): EngineResult['checkpoint'] {
  let checkpoint = request.checkpoint ?? emptySession(request.run_id);
  const known = new Set(checkpoint.entries.map(entry => (entry as Partial<CoreSessionEntry>).id));
  const at = new Date().toISOString();
  let index = checkpoint.entries.length;
  for (const message of messages) {
    const shaped = message as { role?: string; content?: unknown };
    if (!shaped.role || shaped.role === 'system') continue;
    index += 1;
    const id = `pi-entry-${index}`;
    if (known.has(id)) continue;
    checkpoint = appendEntry(checkpoint, {
      id,
      kind: 'message',
      role: shaped.role,
      text: messageText(shaped.content) || (shaped.role === 'assistant' ? lastText : null),
      at,
    });
  }
  return checkpoint;
}