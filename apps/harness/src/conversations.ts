import { DomainError, digest, requireRule } from '@harness/domain';
import { appendOutbox, id, type Database, type DbRow } from '@harness/db';
import type { Actor } from '@harness/contracts';
import { appendConversationEvent, hydrateMessageProjectCards, listConversationEvents, listConversationMessages, messageFrom, prepareConversationEvents, type ConversationActor, type ConversationEvent, type ConversationMessage } from './conversation-events.js';
import { bindAttachmentsToMessageInTx, listPendingConversationAttachments } from './conversation-attachments.js';
import { expireIdleHandoffIfDueInTx, getActiveHandoff, listActiveHandoffsByConversationIds, loadHandoffView, type HandoffView } from './handoff.js';
import { listConversationDecisions } from './decisions.js';

export type { ConversationActor } from './conversation-events.js';
export type { ConversationEvent, ConversationMessage } from './conversation-events.js';
export type { HandoffView } from './handoff.js';
export { listConversationEvents, listConversationMessages };
type DecisionActor = Actor;
interface ConversationSummary {id:string;title:string;created_by:string;created_at:string;updated_at:string}

const iso = (value: unknown): string => new Date(String(value)).toISOString();
const summary = (row: DbRow): ConversationSummary => ({id:String(row.id),title:String(row.title),created_by:String(row.created_by),created_at:iso(row.created_at),updated_at:iso(row.updated_at)});
function cursor(createdAt: unknown, conversationId: string): string { return Buffer.from(JSON.stringify([String(createdAt),conversationId])).toString('base64url'); }
function parseCursor(value: string): [string, string] {
 try {
  const parsed = JSON.parse(Buffer.from(value,'base64url').toString('utf8')) as unknown;
  if(!Array.isArray(parsed)||parsed.length!==2||typeof parsed[0]!=='string'||typeof parsed[1]!=='string'||Number.isNaN(Date.parse(parsed[0])))throw new Error('invalid');
  return [parsed[0],parsed[1]];
 } catch { throw new DomainError('invalid_cursor'); }
}
function commandResponse(conversationId: string, row: DbRow, replayed: boolean) {
 return {command_id:String(row.command_id),status_url:`/v1/conversations/${encodeURIComponent(conversationId)}`,message_id:String(row.id),seq:Number(row.seq),idempotent_replay:replayed};
}
/** Which plane the user's turn was routed to; the API layer surfaces it so the UI can show the right speaker. */
export interface AppendMessageResult {
 command_id: string; status_url: string; message_id: string; seq: number; idempotent_replay: boolean;
 routed_to: 'superagent' | 'leader'; handoff_id: string | null;
}

export async function createConversation(db: Database, actor: ConversationActor, key: string, title: string, clientConversationId: string) {
 const payloadDigest = digest({title,client_conversation_id:clientConversationId});
 const inserted = await db.query('INSERT INTO conversations(tenant_id,id,title,created_by,client_conversation_id,idempotency_key,create_digest) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING *',[actor.tenant,id(),title,actor.id,clientConversationId,key,payloadDigest]);
 if(inserted.rows[0])return {conversation:summary(inserted.rows[0]),idempotent_replay:false};
 const byKey = await db.query('SELECT * FROM conversations WHERE tenant_id=$1 AND created_by=$2 AND idempotency_key=$3',[actor.tenant,actor.id,key]);
 const existing = byKey.rows[0] ? byKey : await db.query('SELECT * FROM conversations WHERE tenant_id=$1 AND created_by=$2 AND client_conversation_id=$3',[actor.tenant,actor.id,clientConversationId]);
 const row = existing.rows[0];requireRule(row&&row.create_digest===payloadDigest,'idempotency_payload_conflict');
 return {conversation:summary(row),idempotent_replay:true};
}

export async function listConversations(db: Database, actor: ConversationActor, before: string | null, limit: number) {
 const parsed = before ? parseCursor(before) : null;
 const result = await db.query(`SELECT *,created_at::text AS cursor_at FROM conversations WHERE tenant_id=$1 AND created_by=$2${parsed?' AND (created_at,id)<($3::timestamptz,$4)':''} ORDER BY created_at DESC,id DESC LIMIT ${limit+1}`,[actor.tenant,actor.id,...(parsed?[parsed[0],parsed[1]]:[])]);
 const hasMore = result.rows.length > limit, rows = result.rows.slice(0,limit), last = rows.at(-1);
 // One extra query for the whole page: the sidebar badges conversations that a Leader currently holds.
 const activeHandoffs = await listActiveHandoffsByConversationIds(db, actor.tenant, rows.map(row => String(row.id)));
 return {
  items: rows.map(row => ({ ...summary(row), active_handoff: activeHandoffs.get(String(row.id)) ?? null })),
  next_cursor: hasMore&&last?cursor(last.cursor_at,String(last.id)):null,
  has_more: hasMore,
 };
}

export async function getConversation(db: Database, actor: ConversationActor, conversationId: string, limit: number, before: string | null) {
 const conversation = await db.query('SELECT * FROM conversations WHERE tenant_id=$1 AND id=$2 AND created_by=$3',[actor.tenant,conversationId,actor.id]);
 requireRule(conversation.rows[0],'conversation_not_found');
 const result = await db.query(`SELECT * FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2${before===null?'':' AND seq<$3::bigint'} ORDER BY seq DESC LIMIT ${limit+1}`,[actor.tenant,conversationId,...(before===null?[]:[before])]);
 const hasMore = result.rows.length > limit, rows = result.rows.slice(0,limit).reverse(), first = rows[0];
 // The conversation page renders the Leader banner, the decision card, its importable attachments and the handoff state.
 const [activeHandoff, stagedAttachments, decisions] = await Promise.all([
  getActiveHandoff(db, actor.tenant, conversationId),
  listPendingConversationAttachments(db, { tenant: actor.tenant, id: actor.id }, conversationId),
  listConversationDecisions(db, { tenant: actor.tenant, id: actor.id }, conversationId, 50),
 ]);
 const items = rows.map(messageFrom);
 await hydrateMessageProjectCards(db, actor.tenant, items);
 return {
  conversation: summary(conversation.rows[0]),
  messages: { items, next_cursor: hasMore && first ? String(first.seq) : null, has_more: hasMore },
  active_handoff: activeHandoff,
  staged_attachments: stagedAttachments,
  decisions: decisions.items,
 };
}

/**
 * Appends one user turn and routes it to the plane that currently owns the conversation.
 *
 * With an active handoff the Superagent stays asleep: the message is stamped with the handoff id and
 * forwarded into the target project's mailbox (`ForwardLeaderMessage`), never into `ConversationDecision`.
 * Without one the historical path is untouched: a `ConversationDecision` job wakes the Superagent.
 * A due 10 minute idle timeout is settled *inside* this transaction, before routing, so a message that
 * arrives at 10m01s still lands in the Superagent plane (§3.4).
 */
export async function appendMessage(
 db: Database,
 actor: DecisionActor,
 conversationId: string,
 input: {key:string;clientMessageId:string;text:string;projectRef:string|null;attachmentIds?:readonly string[]},
): Promise<AppendMessageResult> {
 const attachmentIds = [...new Set((input.attachmentIds ?? []).map(String))];
 // Attachments only enter the digest when present, so every pre-015 caller keeps its exact digest.
 const payloadDigest = digest({
  client_message_id: input.clientMessageId,
  text: input.text,
  project_ref: input.projectRef,
  ...(attachmentIds.length ? { attachment_ids: attachmentIds } : {}),
 });
 return db.transaction(async c => {
  const conversation = await c.query('SELECT * FROM conversations WHERE tenant_id=$1 AND id=$2 AND created_by=$3 FOR UPDATE',[actor.tenant,conversationId,actor.id]);
  requireRule(conversation.rows[0],'conversation_not_found');
  const routed = (row: DbRow, replayed: boolean): AppendMessageResult => {
   const handoffId = row.handoff_id === null || row.handoff_id === undefined ? null : String(row.handoff_id);
   return { ...commandResponse(conversationId, row, replayed), routed_to: handoffId ? 'leader' : 'superagent', handoff_id: handoffId };
  };
  const byClient = await c.query('SELECT * FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND client_message_id=$3',[actor.tenant,conversationId,input.clientMessageId]);
  if(byClient.rows[0]){requireRule(byClient.rows[0].payload_digest===payloadDigest,'idempotency_payload_conflict');return routed(byClient.rows[0],true);}
  const byKey = await c.query('SELECT * FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND idempotency_key=$3',[actor.tenant,conversationId,input.key]);
  if(byKey.rows[0]){requireRule(byKey.rows[0].payload_digest===payloadDigest,'idempotency_payload_conflict');return routed(byKey.rows[0],true);}
  // Atomic timeout boundary: settle a due handoff before deciding who answers this turn.
  await expireIdleHandoffIfDueInTx(c, actor.tenant, conversationId);
  const activeHandoff = (await c.query("SELECT * FROM conversation_handoffs WHERE tenant_id=$1 AND conversation_id=$2 AND state='active' FOR UPDATE",[actor.tenant,conversationId])).rows[0];
  if(input.projectRef!==null){const project=await c.query('SELECT 1 FROM project_projections WHERE tenant_id=$1 AND id=$2',[actor.tenant,input.projectRef]);requireRule(project.rows[0],'project_not_found');}
  const next = await c.query('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2',[actor.tenant,conversationId]);
  const commandId = id(), messageId = id(), seq = String(next.rows[0]?.seq);
  const handoffId = activeHandoff ? String(activeHandoff.id) : null;
  // The Leader plane owns the project reference: the client cannot point a forwarded turn elsewhere.
  const projectRef = activeHandoff ? String(activeHandoff.project_id) : input.projectRef;
  const bound = attachmentIds.length
   ? await bindAttachmentsToMessageInTx(c, { tenant: actor.tenant, id: actor.id }, conversationId, messageId, attachmentIds)
   : [];
  const metadata = bound.length
   ? { attachments: bound.map(attachment => ({ id: attachment.id, name: attachment.name, byte_length: attachment.byte_length, content_type: attachment.content_type })) }
   : {};
  await prepareConversationEvents(c,actor.tenant,conversationId);
  await c.query('INSERT INTO conversation_commands(tenant_id,id,conversation_id,actor_id,idempotency_key,payload_digest,status) VALUES($1,$2,$3,$4,$5,$6,$7)',[actor.tenant,commandId,conversationId,actor.id,input.key,payloadDigest,'accepted']);
  const inserted = await c.query("INSERT INTO conversation_messages(tenant_id,id,conversation_id,seq,role,content,client_message_id,project_ref,command_id,idempotency_key,payload_digest,handoff_id,metadata) VALUES($1,$2,$3,$4,'user',$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *",[actor.tenant,messageId,conversationId,seq,input.text,input.clientMessageId,projectRef,commandId,input.key,payloadDigest,handoffId,metadata]);
  await appendConversationEvent(c,actor.tenant,conversationId,'message.created',{message:messageFrom(inserted.rows[0]!)});
  await c.query('UPDATE conversations SET updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2',[actor.tenant,conversationId]);
  const outboxActor = {tenant:actor.tenant,actor:actor.id,correlation:commandId};
  if (!activeHandoff) {
   await appendOutbox(c,outboxActor,conversationId,Number(seq),'ConversationDecision',{conversation_id:conversationId,message_id:messageId,actor});
   return routed(inserted.rows[0]!,false);
  }
  // A user turn is activity: an in-progress follow-up restarts the 10 minute clock (§6.4.2).
  if (String(activeHandoff.mode) === 'in_progress_followup') {
   const refreshed = await c.query(
    `UPDATE conversation_handoffs
     SET last_activity_at=clock_timestamp(), idle_timeout_at=clock_timestamp() + interval '10 minutes', revision=revision+1
     WHERE tenant_id=$1 AND id=$2 AND state='active' RETURNING *`,
    [actor.tenant, handoffId],
   );
   if (refreshed.rows[0]) {
    const view = await loadHandoffView(c, actor.tenant, refreshed.rows[0]);
    await appendConversationEvent(c,actor.tenant,conversationId,'handoff.updated',{handoff:view});
   }
  }
  await appendOutbox(c,outboxActor,conversationId,Number(seq),'ForwardLeaderMessage',{
   conversation_id:conversationId,
   message_id:messageId,
   handoff_id:handoffId,
   project_id:String(activeHandoff.project_id),
   text:input.text,
   attachment_ids:bound.map(attachment => attachment.id),
   actor,
  });
  return routed(inserted.rows[0]!,false);
 });
}