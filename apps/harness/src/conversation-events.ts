import { EventEmitter } from 'node:events';
import { DomainError, digest, requireRule } from '@harness/domain';
import { id, type Database, type DbRow } from '@harness/db';

export type ConversationMessageRole = 'user' | 'superagent' | 'leader' | 'system';
export type ConversationMessageStatus = 'streaming' | 'complete';
export type ConversationEventKind =
 | 'message.created' | 'message.delta' | 'message.completed' | 'decision.recorded' | 'decision.updated'
 | 'handoff.started' | 'handoff.updated' | 'handoff.ended';

export interface ConversationMessage {
 id: string; seq: number; role: ConversationMessageRole; content: string; status: ConversationMessageStatus;
 client_message_id: string; decision_id: string | null; project_ref: string | null; command_id: string; created_at: string;
 handoff_id: string | null; speaker_member_id: string | null; source_attempt_id: string | null;
 metadata: Record<string, unknown>;
}
export interface ConversationEvent { seq: number; kind: ConversationEventKind; data: unknown; created_at: string }
export interface ConversationActor { tenant: string; id: string }

type Queryable = Pick<Database, 'query'>;

const iso = (value: unknown): string => new Date(String(value)).toISOString();
const nullable = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
/** Rows created before 015 have no metadata column value; they must still render as an empty object. */
const metadataOf = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? value as Record<string, unknown> : {});
export const messageFrom = (row: DbRow): ConversationMessage => ({
 id: String(row.id), seq: Number(row.seq), role: row.role as ConversationMessageRole, content: String(row.content),
 status: (row.status === 'streaming' ? 'streaming' : 'complete') as ConversationMessageStatus,
 client_message_id: String(row.client_message_id), decision_id: nullable(row.decision_id), project_ref: nullable(row.project_ref),
 command_id: String(row.command_id), created_at: iso(row.created_at),
 handoff_id: nullable(row.handoff_id), speaker_member_id: nullable(row.speaker_member_id),
 source_attempt_id: nullable(row.source_attempt_id), metadata: metadataOf(row.metadata),
});
const eventFrom = (row: DbRow): ConversationEvent => ({ seq: Number(row.seq), kind: row.kind as ConversationEventKind, data: row.data, created_at: iso(row.created_at) });

/** Event sequence is per conversation and independent from the message sequence, so allocation takes its own advisory lock. */
async function lockEvents(c: Queryable, tenant: string, conversationId: string): Promise<void> {
 await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify([tenant, `conversation-events:${conversationId}`])]);
}

/** Conversations created before conversation_events keep working: the first write replays their messages as message.created. */
async function backfillMessages(c: Queryable, tenant: string, conversationId: string): Promise<void> {
 const existing = await c.query('SELECT 1 FROM conversation_events WHERE tenant_id=$1 AND conversation_id=$2 LIMIT 1', [tenant, conversationId]);
 if (existing.rows[0]) return;
 const rows = (await c.query('SELECT * FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY seq', [tenant, conversationId])).rows;
 let seq = 0;
 for (const row of rows) await c.query("INSERT INTO conversation_events(tenant_id,conversation_id,seq,kind,data,created_at) VALUES($1,$2,$3,'message.created',$4,$5) ON CONFLICT DO NOTHING", [tenant, conversationId, ++seq, { message: messageFrom(row), backfilled: true }, row.created_at]);
}

/** Establishes the event baseline for a conversation and locks event allocation. Idempotent; safe to call repeatedly. */
export async function prepareConversationEvents(c: Queryable, tenant: string, conversationId: string): Promise<void> {
 await lockEvents(c, tenant, conversationId);
 await backfillMessages(c, tenant, conversationId);
}

/** Wakes every SSE reader of this conversation the instant the row commits; no polling interval needed. */
export const CONVERSATION_STREAM_CHANNEL = 'harness_conversation_stream';
export interface ConversationWakeSignal { tenant: string; conversation_id: string }

/**
 * Low-latency pub/sub hub for live conversation streaming (message deltas, decision cards, handoffs).
 * Mirrors `AttemptStreamHub`: in-process EventEmitter for same-process wakeups plus PostgreSQL
 * LISTEN/NOTIFY for cross-process fan-out. Readers always re-read committed `conversation_events`
 * rows, so a missed notification only ever costs latency, never ordering or completeness.
 */
export class ConversationStreamHub {
 private readonly emitter = new EventEmitter();
 private listeningClient: { release: () => void; on: (ev: string, fn: (msg: { channel: string; payload?: string }) => void) => void; query: (sql: string) => Promise<unknown> } | null = null;
 private closed = false;

 constructor(readonly db?: Database) {
  this.emitter.setMaxListeners(500);
 }

 async startPgListener(): Promise<void> {
  if (!this.db || this.listeningClient || this.closed) return;
  try {
   const client = await this.db.pool.connect();
   this.listeningClient = client as unknown as NonNullable<typeof this.listeningClient>;
   client.on('notification', msg => {
    if (msg.channel !== CONVERSATION_STREAM_CHANNEL || !msg.payload) return;
    try {
     const parsed = JSON.parse(msg.payload) as ConversationWakeSignal;
     this.publishLocal(parsed);
    } catch {
     /* ignore malformed payload */
    }
   });
   client.on('error', () => {
    this.listeningClient = null;
   });
   await client.query(`LISTEN ${CONVERSATION_STREAM_CHANNEL}`);
  } catch {
   this.listeningClient = null;
  }
 }

 async stop(): Promise<void> {
  this.closed = true;
  if (this.listeningClient) {
   try {
    await this.listeningClient.query(`UNLISTEN ${CONVERSATION_STREAM_CHANNEL}`);
   } catch {
    /* ignore */
   }
   this.listeningClient.release();
   this.listeningClient = null;
  }
  this.emitter.removeAllListeners();
 }

 publishLocal(signal: ConversationWakeSignal): void {
  this.emitter.emit('any', signal);
  this.emitter.emit(`conversation:${signal.tenant}:${signal.conversation_id}`, signal);
 }

 onAny(fn: (signal: ConversationWakeSignal) => void): () => void {
  this.emitter.on('any', fn);
  return () => {
   this.emitter.off('any', fn);
  };
 }

 subscribeConversation(tenant: string, conversationId: string, fn: (signal: ConversationWakeSignal) => void): () => void {
  const key = `conversation:${tenant}:${conversationId}`;
  this.emitter.on(key, fn);
  return () => {
   this.emitter.off(key, fn);
  };
 }
}

export const defaultConversationStreamHub = new ConversationStreamHub();

/**
 * Appends one event. The caller must already hold a transaction and have run prepareConversationEvents in it.
 * `pg_notify` is transaction-aware: it is delivered only on COMMIT and silently discarded on ROLLBACK,
 * so an aborted turn can never wake a reader with rows that do not exist.
 */
export async function appendConversationEvent(c: Queryable, tenant: string, conversationId: string, kind: ConversationEventKind, data: unknown): Promise<number> {
 await lockEvents(c, tenant, conversationId);
 const next = (await c.query('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM conversation_events WHERE tenant_id=$1 AND conversation_id=$2', [tenant, conversationId])).rows[0]?.seq;
 const inserted = await c.query('INSERT INTO conversation_events(tenant_id,conversation_id,seq,kind,data) VALUES($1,$2,$3,$4,$5) RETURNING seq', [tenant, conversationId, String(next), kind, data]);
 const signal: ConversationWakeSignal = { tenant, conversation_id: conversationId };
 await c.query(`SELECT pg_notify('${CONVERSATION_STREAM_CHANNEL}', $1)`, [JSON.stringify(signal)]);
 return Number(inserted.rows[0]?.seq);
}

/** SSE wire format shared by the one-shot and the long-lived conversation streams. */
export function formatConversationSseFrames(events: readonly ConversationEvent[]): string {
 return events.map(ev => `id: ${ev.seq}\nevent: ${ev.kind}\ndata: ${JSON.stringify(ev.data)}\n\n`).join('');
}

async function ownedConversation(db: Database, actor: ConversationActor, conversationId: string): Promise<void> {
 const row = await db.query('SELECT 1 FROM conversations WHERE tenant_id=$1 AND id=$2 AND created_by=$3', [actor.tenant, conversationId, actor.id]);
 requireRule(row.rows[0], 'conversation_not_found');
}

const MAX_EVENT_LIMIT = 400;

export async function listConversationEvents(db: Database, actor: ConversationActor, conversationId: string, after: string, limit: number) {
 await ownedConversation(db, actor, conversationId);
 const cap = Math.min(MAX_EVENT_LIMIT, Math.max(1, limit));
 const meta = (await db.query('SELECT count(*)::int AS total,min(seq) AS min_seq,max(seq) AS max_seq FROM conversation_events WHERE tenant_id=$1 AND conversation_id=$2', [actor.tenant, conversationId])).rows[0];
 if (Number(meta?.total ?? 0) === 0) return synthesizedEvents(db, actor, conversationId, after, cap);
 const minSeq = meta?.min_seq === null || meta?.min_seq === undefined ? null : BigInt(String(meta.min_seq));
 if (after !== '0' && (minSeq === null || BigInt(after) < minSeq - 1n)) throw new DomainError('cursor_expired');
 const rows = (await db.query(`SELECT * FROM conversation_events WHERE tenant_id=$1 AND conversation_id=$2 AND seq>$3::bigint ORDER BY seq LIMIT ${cap}`, [actor.tenant, conversationId, after])).rows;
 return { max_seq: Number(meta?.max_seq ?? 0), items: rows.map(eventFrom) };
}

/** Read-only compatibility path: no events stored yet, so replay stored messages with synthetic 1..n event ids. */
async function synthesizedEvents(db: Database, actor: ConversationActor, conversationId: string, after: string, cap: number) {
 const rows = (await db.query('SELECT *,row_number() OVER (ORDER BY seq) AS event_seq FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY seq', [actor.tenant, conversationId])).rows;
 const events: ConversationEvent[] = rows.map(row => ({ seq: Number(row.event_seq), kind: 'message.created' as const, data: { message: messageFrom(row), backfilled: true }, created_at: iso(row.created_at) }));
 const cursor = BigInt(after);
 return { max_seq: events.length, items: events.filter(item => BigInt(item.seq) > cursor).slice(0, cap) };
}

/**
 * Hydrates historical `metadata.project_cards` whose `plane_project_id` was `null` when the message was
 * persisted (for example while Plane project creation was still catching up). One indexed query runs only
 * when at least one card lacks a `plane_project_id`, so normal conversations pay zero extra DB round-trips.
 */
export async function hydrateMessageProjectCards(db: Database, tenant: string, messages: ConversationMessage[]): Promise<void> {
 const missingIds = new Set<string>();
 for (const msg of messages) {
  const cards = msg.metadata?.project_cards;
  if (!Array.isArray(cards)) continue;
  for (const raw of cards) {
   if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
   const card = raw as Record<string, unknown>;
   if (typeof card.project_id === 'string' && card.project_id && (card.plane_project_id === null || card.plane_project_id === undefined || card.plane_project_id === '')) {
    missingIds.add(card.project_id);
   }
  }
 }
 if (missingIds.size === 0) return;
 const linked = await db.query(
  'SELECT id, plane_project_id FROM project_projections WHERE tenant_id=$1 AND id=ANY($2::text[]) AND plane_project_id IS NOT NULL',
  [tenant, [...missingIds]],
 );
 if (linked.rows.length === 0) return;
 const map = new Map<string, string>();
 for (const row of linked.rows) {
  if (typeof row.plane_project_id === 'string' && row.plane_project_id) {
   map.set(String(row.id), row.plane_project_id);
  }
 }
 if (map.size === 0) return;
 for (const msg of messages) {
  const cards = msg.metadata?.project_cards;
  if (!Array.isArray(cards)) continue;
  let changed = false;
  const nextCards = cards.map(raw => {
   if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
   const card = raw as Record<string, unknown>;
   if (typeof card.project_id !== 'string' || (card.plane_project_id !== null && card.plane_project_id !== undefined && card.plane_project_id !== '')) return raw;
   const planeId = map.get(card.project_id);
   if (!planeId) return raw;
   changed = true;
   return {
    ...card,
    plane_project_id: planeId,
    ...(card.plane_sync ? { plane_sync: { status: 'synced', reason: null, pending: 0 } } : {}),
   };
  });
  if (changed && msg.metadata) {
   msg.metadata = { ...msg.metadata, project_cards: nextCards };
  }
 }
}

export async function listConversationMessages(db: Database, actor: ConversationActor, conversationId: string, after: string, limit: number) {
 await ownedConversation(db, actor, conversationId);
 const cap = Math.min(MAX_EVENT_LIMIT, Math.max(1, limit));
 const meta = (await db.query('SELECT min(seq) AS min_seq,max(seq) AS max_seq FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2', [actor.tenant, conversationId])).rows[0];
 const minSeq = meta?.min_seq === null || meta?.min_seq === undefined ? null : BigInt(String(meta.min_seq));
 if (after !== '0' && (minSeq === null || BigInt(after) < minSeq - 1n)) throw new DomainError('cursor_expired');
 const rows = (await db.query(`SELECT * FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND seq>$3::bigint ORDER BY seq LIMIT ${cap}`, [actor.tenant, conversationId, after])).rows;
 const items = rows.map(messageFrom);
 await hydrateMessageProjectCards(db, actor.tenant, items);
 return { max_seq: meta?.max_seq === null || meta?.max_seq === undefined ? 0 : Number(meta.max_seq), items };
}

export interface DeltaThrottleOptions { intervalMs?: number; maxChars?: number; now?: () => number }
export interface DeltaThrottle { push(delta: string): void; drain(): Promise<number> }

/**
 * Coalesces token deltas so one model reply never becomes one SSE event per token.
 * The first token of a reply is always flushed immediately (`last === 0`), so time-to-first-token
 * is 0ms; afterwards a 40ms / 8-character window keeps the event count (and DB write count) tiny.
 */
export function createDeltaThrottle(write: (delta: string) => Promise<unknown>, options: DeltaThrottleOptions = {}): DeltaThrottle {
 const intervalMs = options.intervalMs ?? 40, maxChars = options.maxChars ?? 8, now = options.now ?? Date.now;
 let buffer = '', last = 0, flushed = 0, chain: Promise<unknown> = Promise.resolve();
 const flush = (): void => {
  if (!buffer) return;
  const chunk = buffer; buffer = ''; last = now(); flushed += 1;
  chain = chain.then(() => write(chunk)).catch(() => {});
 };
 // `last === 0` means the reply has not emitted anything yet: never make the user wait for it.
 const ready = (): boolean => last === 0 || buffer.length >= maxChars || now() - last >= intervalMs;
 return {
  push(delta: string): void { if (!delta) return; buffer += delta; if (ready()) flush(); },
  async drain(): Promise<number> { flush(); await chain.catch(() => {}); return flushed; },
 };
}

/** One user-visible step of the Superagent's work, persisted so it survives a page refresh. */
export interface ProcessStepRecord {
 id: string; tool: string; label: string; outcome: string;
 duration_ms?: number | null; summary?: string | null;
}

export interface StreamingToolStart { toolCallId: string; tool: string; label: string; summary?: string | null }
export interface StreamingToolEnd {
 toolCallId: string; tool: string; label: string;
 outcome: 'ok' | 'rejected' | 'ignored' | 'error'; durationMs?: number; summary?: string | null;
}

export interface StreamingReply {
 messageId: string; replay: boolean;
 push(delta: string): void;
 /** Reasoning tokens; coalesced separately and never carries a `delta` field, so legacy readers ignore it. */
 pushThinking(delta: string): void;
 pushToolStart(step: StreamingToolStart): void;
 pushToolEnd(step: StreamingToolEnd): void;
 getProcessSteps(): ProcessStepRecord[];
 getThinkingSummary(): string | null;
 drain(): Promise<number>;
}

/**
 * Thinking is shown to the user in full: 64K chars is far beyond any single turn's reasoning, so the
 * excerpt is in practice never truncated — cutting it only ever mangled the beginning of a real trace.
 */
const THINKING_EXCERPT_MAX = 65536;

/** Insert the empty 'streaming' superagent bubble up front so clients can render "generating" before any delta. */
export async function startStreamingReply(
 db: Database,
 actor: ConversationActor,
 input: { conversationId: string; userMessageId: string },
 options: DeltaThrottleOptions = {},
): Promise<StreamingReply> {
 const clientMessageId = `superagent:${input.userMessageId}`;
 const prepared = await db.transaction(async c => {
  const conversation = await c.query('SELECT id FROM conversations WHERE tenant_id=$1 AND id=$2 AND created_by=$3 FOR UPDATE', [actor.tenant, input.conversationId, actor.id]);
  requireRule(conversation.rows[0], 'conversation_not_found');
  const existing = (await c.query('SELECT * FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND client_message_id=$3', [actor.tenant, input.conversationId, clientMessageId])).rows[0];
  if (existing) return { messageId: String(existing.id), replay: true };
  const key = `superagent-stream:${input.userMessageId}`, payloadDigest = digest({ stream: input.userMessageId });
  const command = (await c.query(`INSERT INTO conversation_commands(tenant_id,id,conversation_id,actor_id,idempotency_key,payload_digest,status)
   VALUES($1,$2,$3,$4,$5,$6,'confirmed') ON CONFLICT(tenant_id,conversation_id,actor_id,idempotency_key) DO NOTHING RETURNING *`, [actor.tenant, id(), input.conversationId, actor.id, key, payloadDigest])).rows[0]
   ?? (await c.query('SELECT * FROM conversation_commands WHERE tenant_id=$1 AND conversation_id=$2 AND actor_id=$3 AND idempotency_key=$4', [actor.tenant, input.conversationId, actor.id, key])).rows[0];
  requireRule(command, 'conversation_command_not_found');
  const seq = (await c.query('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2', [actor.tenant, input.conversationId])).rows[0]?.seq;
  await prepareConversationEvents(c, actor.tenant, input.conversationId);
  const inserted = (await c.query(`INSERT INTO conversation_messages(tenant_id,id,conversation_id,seq,role,content,status,client_message_id,decision_id,project_ref,command_id,idempotency_key,payload_digest)
   VALUES($1,$2,$3,$4,'superagent','','streaming',$5,NULL,NULL,$6,$7,$8) RETURNING *`, [actor.tenant, id(), input.conversationId, String(seq), clientMessageId, String(command.id), key, payloadDigest])).rows[0]!;
  await appendConversationEvent(c, actor.tenant, input.conversationId, 'message.created', { message: messageFrom(inserted) });
  await c.query('UPDATE conversations SET updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2', [actor.tenant, input.conversationId]);
  return { messageId: String(inserted.id), replay: false };
 });
 const messageId = prepared.messageId;
 const append = (data: Record<string, unknown>) => db.transaction(async c => {
  await prepareConversationEvents(c, actor.tenant, input.conversationId);
  return appendConversationEvent(c, actor.tenant, input.conversationId, 'message.delta', data);
 });
 // `stream_kind: 'text'` is additive: any reader that only looks at `data.delta` keeps working.
 const textThrottle = createDeltaThrottle(delta => append({ message_id: messageId, delta, stream_kind: 'text' }), options);
 const thinkingThrottle = createDeltaThrottle(
  chunk => append({ message_id: messageId, stream_kind: 'thinking', thinking_delta: chunk }),
  { intervalMs: 80, maxChars: 24 },
 );
 const steps: ProcessStepRecord[] = [];
 let thinking = '', toolChain: Promise<unknown> = Promise.resolve();
 const queue = (task: () => Promise<unknown>): void => { toolChain = toolChain.then(task).catch(() => {}); };
 return {
  messageId, replay: prepared.replay,
  push: delta => textThrottle.push(delta),
  pushThinking(delta: string): void {
   if (!delta) return;
   // Raw whitespace/newlines are part of the reasoning: never trim per token. Only cap the tail of an
   // absurdly long turn, and keep the beginning (where the model states what it is about to do).
   const next = `${thinking}${delta}`;
   thinking = next.length > THINKING_EXCERPT_MAX ? next.slice(0, THINKING_EXCERPT_MAX) : next;
   thinkingThrottle.push(delta);
  },
  pushToolStart(step: StreamingToolStart): void {
   queue(() => append({
    message_id: messageId, stream_kind: 'tool_start', tool_call_id: step.toolCallId,
    tool: step.tool, label: step.label, ...(step.summary ? { summary: step.summary } : {}),
   }));
  },
  pushToolEnd(step: StreamingToolEnd): void {
   steps.push({
    id: step.toolCallId, tool: step.tool, label: step.label, outcome: step.outcome,
    duration_ms: step.durationMs ?? null, summary: step.summary ?? null,
   });
   queue(() => append({
    message_id: messageId, stream_kind: 'tool_end', tool_call_id: step.toolCallId,
    tool: step.tool, label: step.label, outcome: step.outcome,
    ...(step.durationMs !== undefined ? { duration_ms: step.durationMs } : {}),
    ...(step.summary ? { summary: step.summary } : {}),
   }));
  },
  getProcessSteps: () => steps.map(step => ({ ...step })),
  getThinkingSummary: () => (thinking.trim() ? thinking : null),
  async drain(): Promise<number> {
   const flushed = await Promise.all([textThrottle.drain(), thinkingThrottle.drain()]);
   await toolChain.catch(() => {});
   return flushed[0] + flushed[1];
  },
 };
}

/**
 * Finalize the bubble with the complete text plus one message.completed carrying the decision id.
 * `metadata` is merged into the message row so `process_steps`, `thinking_summary` and `project_cards`
 * survive a page refresh (the delta events are not replayed into the bubble).
 */
export async function completeStreamingReply(
 c: Queryable,
 input: { tenant: string; conversationId: string; messageId: string; content: string; decisionId: string | null; projectRef: string | null; fallbackReason?: string | null; metadata?: Record<string, unknown> | null },
): Promise<ConversationMessage> {
 const metadata = input.metadata && Object.keys(input.metadata).length > 0 ? JSON.stringify(input.metadata) : null;
 const updated = (await c.query("UPDATE conversation_messages SET content=$3,status='complete',decision_id=$4,project_ref=$5,metadata=CASE WHEN $6::jsonb IS NULL THEN metadata ELSE metadata || $6::jsonb END WHERE tenant_id=$1 AND id=$2 RETURNING *", [input.tenant, input.messageId, input.content, input.decisionId, input.projectRef, metadata])).rows[0];
 requireRule(updated, 'conversation_message_not_found');
 const message = messageFrom(updated);
 // Outbox redelivery can re-run the completion; only the first one emits the terminal event.
 const alreadyCompleted = (await c.query("SELECT 1 FROM conversation_events WHERE tenant_id=$1 AND conversation_id=$2 AND kind='message.completed' AND data->'message'->>'id'=$3 LIMIT 1", [input.tenant, input.conversationId, input.messageId])).rows[0];
 if (alreadyCompleted) return message;
 await appendConversationEvent(c, input.tenant, input.conversationId, 'message.completed', { message, decision_id: input.decisionId, fallback_reason: input.fallbackReason ?? null });
 return message;
}

export const REPLY_FALLBACK_TEXT = '自动归属没有完成，需要你确认项目后再继续，我不会擅自改动现有项目。';

/** A failure after the bubble exists must not leave it stuck in 'streaming'. */
export async function failStreamingReply(db: Database, input: { tenant: string; conversationId: string; messageId: string; fallbackReason: string }): Promise<void> {
 await db.transaction(async c => {
  const current = (await c.query('SELECT status FROM conversation_messages WHERE tenant_id=$1 AND id=$2', [input.tenant, input.messageId])).rows[0];
  if (!current || current.status === 'complete') return;
  await prepareConversationEvents(c, input.tenant, input.conversationId);
  await completeStreamingReply(c, { ...input, content: REPLY_FALLBACK_TEXT, decisionId: null, projectRef: null, fallbackReason: input.fallbackReason });
 });
}