/**
 * Superagent → Leader "customer-service style" conversation handoff coordinator (design §6.4).
 *
 * One conversation timeline stays authoritative: while a handoff is `active` the Superagent is asleep and
 * every user turn is forwarded into the target project's mailbox (`payload.handoff_id` stamped) so the Leader
 * answers in the same thread. The handoff ends on plan confirmation, on the 10 minute idle timeout of an
 * `in_progress_followup`, on an explicit user exit, or when the project/team is archived — and each ending
 * writes one `role = 'system'` boundary message plus a `handoff.ended` conversation event.
 *
 * Invariants held here (see §3):
 *   1. at most one active handoff per conversation and per project (partial unique indexes, 015);
 *   2. flows back into the conversation only come from sources this handoff itself woke
 *      (`onLeaderAttemptSettled` filters strictly on `payload->>'handoff_id'`);
 *   3. the idle boundary is settled inside the `appendMessage` transaction (`expireIdleHandoffIfDueInTx`)
 *      *and* by the background sweep, so a message arriving at 10m01s still routes to the Superagent.
 */
import { DomainError, digest, redactPublicString, requireRule } from '@harness/domain';
import { id, type Database, type DbRow, type PoolClient } from '@harness/db';
import type { Actor, ProjectProjection } from '@harness/contracts';
import { appendConversationEvent, messageFrom, prepareConversationEvents, type ConversationMessage } from './conversation-events.js';
import { getDecision, type DecisionRecord } from './decisions.js';
import { listDecisionWindowAttachments, materializeConversationAttachmentsToProject, type ConversationAttachmentRecord } from './conversation-attachments.js';
import { provisionSandboxProject } from './sandbox-provision.js';
import { sendProjectLeaderMessage } from './plane-intake.js';
import { planAwaitsConfirmation } from './plan-gate.js';
import { isReservedSystemWorkitem } from './leader/activation.js';
import type { VerifiedObjectRef } from './assets/surface.js';
import type { HarnessService } from './gateway.js';

export const HANDOFF_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/** User-facing Chinese labels for the Leader process trace rendered under the reply bubble. */
const LEADER_TOOL_LABELS: Readonly<Record<string, string>> = {
 read: '读取文件',
 ls: '查看目录',
 find: '查找文件',
 grep: '检索内容',
 anysearch: '联网检索',
 inspect_team_profiles: '查看团队专长与画像',
 propose_plan: '编排任务分工',
 keep_current_plan: '维持既有计划',
 direct_worker: '定向指导成员',
 broadcast_team_notice: '发布团队广播',
 manage_failed_workitem: '故障恢复决策',
};
const PROCESS_STEP_LIMIT = 15;
/** The Leader's reasoning is shown in full: 64K chars never truncates a normal turn, and cutting it mangled the trace. */
const THINKING_SUMMARY_LIMIT = 65536;

/** Mirrors `ProcessStepRecord` in conversation-events so a refreshed page renders the same trace. */
type LeaderProcessStep = { id: string; tool: string; label: string; outcome: string; duration_ms: number; summary: string | null };

export type HandoffMode = 'planning' | 'in_progress_followup';
export type HandoffState = 'active' | 'ended';
export type HandoffEndedReason = 'plan_confirmed' | 'idle_timeout' | 'user_exit' | 'project_closed' | 'superseded_handoff';

export interface HandoffView {
 id: string; conversation_id: string; project_id: string; plane_project_id: string | null;
 team_id: string; team_name: string; leader_member_id: string; leader_display_name: string;
 decision_id: string | null; mode: HandoffMode; state: HandoffState; handoff_summary: string;
 last_activity_at: string; idle_timeout_at: string | null; started_at: string;
 ended_at: string | null; ended_reason: HandoffEndedReason | null;
}

/** Anything that can run parameterized SQL: the pool or an open transaction client. */
type Queryable = Pick<Database, 'query'>;
type SystemMessageInput = {
 clientMessageId: string; idempotencyKey: string; content: string;
 handoffId?: string | null; projectRef?: string | null; metadata: Record<string, unknown>;
};
type HandoffTarget = {
 projectId: string; planeProjectId: string | null; teamId: string; teamName: string;
 leaderMemberId: string; leaderName: string; mode: HandoffMode; idleTimeoutAt: Date | null;
 teamChoice: string; summary: string; materialized: { attachment_id: string; name: string; vfs_path: string; asset_id: string }[];
};

const iso = (value: unknown): string => new Date(String(value)).toISOString();
const isoOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : iso(value));
const nullable = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const textOf = (value: unknown): string => (typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value));
const trimmed = (value: unknown): string | null => {
 if (typeof value !== 'string') return null;
 const value2 = value.trim();
 return value2.length > 0 ? value2 : null;
};
const asRecord = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const teamChoiceOf = (value: unknown): 'reuse' | 'create' | 'fork_member' | null =>
 value === 'reuse' || value === 'create' || value === 'fork_member' ? value : null;
const objectRefOf = (value: unknown): VerifiedObjectRef | null => {
 const raw = asRecord(value);
 if (typeof raw.key !== 'string' || raw.key.length === 0) return null;
 return {
  key: raw.key,
  digest: String(raw.digest ?? ''),
  byte_length: Number(raw.byte_length ?? 0),
  object_version: String(raw.object_version ?? raw.digest ?? ''),
 };
};
/** Staged attachments are read here by id, so the row is mapped with the same shape `conversation-attachments` uses. */
const attachmentRecordOf = (row: DbRow): ConversationAttachmentRecord => ({
 id: String(row.id), tenant_id: String(row.tenant_id), conversation_id: String(row.conversation_id),
 message_id: nullable(row.message_id), decision_id: nullable(row.decision_id), project_id: nullable(row.project_id),
 name: String(row.name), content_type: nullable(row.content_type),
 byte_length: row.byte_length === null || row.byte_length === undefined ? null : Number(row.byte_length),
 digest: nullable(row.digest), object_ref: objectRefOf(row.object_ref),
 state: String(row.state) as ConversationAttachmentRecord['state'], uploaded_by: String(row.uploaded_by),
 created_at: iso(row.created_at),
 materialized_at: row.materialized_at === null || row.materialized_at === undefined ? null : iso(row.materialized_at),
});

/** A leader lane that is currently writable for the project means the leader is thinking: never idle it out. */
const NO_RUNNING_LEADER_ATTEMPT =
 `NOT EXISTS (SELECT 1 FROM attempts a JOIN bindings b
    ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
   WHERE a.tenant_id=h.tenant_id AND b.project_id=h.project_id AND b.role='leader' AND a.writable)`;

const idleTimeoutText = (view: HandoffView): string =>
 `10 分钟内未收到新消息，与「${view.team_name} · ${view.leader_display_name}」的对话已自动结束，后续消息将继续发给 Superagent。`;
const supersededText = '你已在另一对话中接管了该项目的对接，本对话已回到 Superagent。';

/** Enriches a raw `conversation_handoffs` row with the display data the conversation timeline renders. */
export async function loadHandoffView(q: Queryable, tenant: string, row: DbRow): Promise<HandoffView> {
 const enriched = (await q.query(
  `SELECT h.*, t.name AS team_name, COALESCE(mp.display_name, h.leader_member_id) AS leader_display_name, p.plane_project_id
   FROM conversation_handoffs h
   LEFT JOIN teams t ON t.tenant_id=h.tenant_id AND t.id=h.team_id
   LEFT JOIN member_profiles mp ON mp.tenant_id=h.tenant_id AND mp.member_id=h.leader_member_id
   LEFT JOIN project_projections p ON p.tenant_id=h.tenant_id AND p.id=h.project_id
   WHERE h.tenant_id=$1 AND h.id=$2`,
  [tenant, String(row.id)],
 )).rows[0] ?? row;
 return {
  id: String(enriched.id), conversation_id: String(enriched.conversation_id), project_id: String(enriched.project_id),
  plane_project_id: nullable(enriched.plane_project_id),
  team_id: String(enriched.team_id), team_name: trimmed(enriched.team_name) ?? String(enriched.team_id),
  leader_member_id: String(enriched.leader_member_id),
  leader_display_name: trimmed(enriched.leader_display_name) ?? String(enriched.leader_member_id),
  decision_id: nullable(enriched.decision_id),
  mode: String(enriched.mode) === 'planning' ? 'planning' : 'in_progress_followup',
  state: String(enriched.state) === 'ended' ? 'ended' : 'active',
  handoff_summary: textOf(enriched.handoff_summary),
  last_activity_at: iso(enriched.last_activity_at), idle_timeout_at: isoOrNull(enriched.idle_timeout_at),
  started_at: iso(enriched.started_at), ended_at: isoOrNull(enriched.ended_at),
  ended_reason: nullable(enriched.ended_reason) as HandoffEndedReason | null,
 };
}

export async function getActiveHandoff(db: Database, tenant: string, conversationId: string): Promise<HandoffView | null> {
 const row = (await db.query(
  "SELECT * FROM conversation_handoffs WHERE tenant_id=$1 AND conversation_id=$2 AND state='active' ORDER BY started_at DESC, id DESC LIMIT 1",
  [tenant, conversationId],
 )).rows[0];
 return row ? loadHandoffView(db, tenant, row) : null;
}

/** One query for a conversation page; the per-row enrichment is bounded by the page size. */
export async function listActiveHandoffsByConversationIds(
 db: Database,
 tenant: string,
 conversationIds: readonly string[],
): Promise<Map<string, HandoffView>> {
 const out = new Map<string, HandoffView>();
 if (!conversationIds.length) return out;
 const rows = (await db.query(
  "SELECT * FROM conversation_handoffs WHERE tenant_id=$1 AND conversation_id = ANY($2::text[]) AND state='active'",
  [tenant, [...conversationIds]],
 )).rows;
 for (const row of rows) {
  const view = await loadHandoffView(db, tenant, row);
  out.set(view.conversation_id, view);
 }
 return out;
}

/** Conversation-level system bubbles still need a `conversation_commands` row (015 keeps the FK NOT NULL). */
async function ensureConversationCommand(
 c: Queryable, tenant: string, conversationId: string, actorId: string, idempotencyKey: string, payload: unknown,
): Promise<DbRow> {
 const payloadDigest = digest(payload);
 const inserted = (await c.query(
  `INSERT INTO conversation_commands(tenant_id,id,conversation_id,actor_id,idempotency_key,payload_digest,status)
   VALUES($1,$2,$3,$4,$5,$6,'confirmed')
   ON CONFLICT(tenant_id,conversation_id,actor_id,idempotency_key) DO NOTHING RETURNING *`,
  [tenant, id(), conversationId, actorId, idempotencyKey, payloadDigest],
 )).rows[0];
 if (inserted) return inserted;
 const existing = (await c.query(
  'SELECT * FROM conversation_commands WHERE tenant_id=$1 AND conversation_id=$2 AND actor_id=$3 AND idempotency_key=$4',
  [tenant, conversationId, actorId, idempotencyKey],
 )).rows[0];
 requireRule(existing, 'conversation_command_not_found');
 return existing!;
}

/**
 * Inserts one `role = 'system'` timeline bubble. Idempotent on `(tenant_id, conversation_id, client_message_id)`,
 * so a redelivered outbox job, a retried API call or a double sweep can never duplicate a boundary divider.
 */
async function insertSystemConversationMessageInTx(
 c: Queryable, tenant: string, conversationId: string, actorId: string, input: SystemMessageInput,
): Promise<{ message: ConversationMessage; message_id: string; replay: boolean }> {
 const existing = (await c.query(
  'SELECT * FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND client_message_id=$3',
  [tenant, conversationId, input.clientMessageId],
 )).rows[0];
 if (existing) return { message: messageFrom(existing), message_id: String(existing.id), replay: true };
 const command = await ensureConversationCommand(c, tenant, conversationId, actorId, input.idempotencyKey, {
  client_message_id: input.clientMessageId, content: input.content, metadata: input.metadata,
 });
 const payloadDigest = digest({ client_message_id: input.clientMessageId, content: input.content, metadata: input.metadata });
 await prepareConversationEvents(c, tenant, conversationId);
 const seq = (await c.query('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2', [tenant, conversationId])).rows[0]?.seq;
 const inserted = (await c.query(
  `INSERT INTO conversation_messages(tenant_id,id,conversation_id,seq,role,content,status,client_message_id,decision_id,project_ref,command_id,idempotency_key,payload_digest,handoff_id,metadata)
   VALUES($1,$2,$3,$4,'system',$5,'complete',$6,NULL,$7,$8,$9,$10,$11,$12) RETURNING *`,
  [tenant, id(), conversationId, String(seq), input.content, input.clientMessageId, input.projectRef ?? null,
   String(command.id), input.idempotencyKey, payloadDigest, input.handoffId ?? null, input.metadata],
 )).rows[0]!;
 const message = messageFrom(inserted);
 await appendConversationEvent(c, tenant, conversationId, 'message.created', { message });
 await c.query('UPDATE conversations SET updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2', [tenant, conversationId]);
 return { message, message_id: String(inserted.id), replay: false };
}

/**
 * Closes an active handoff and writes the conversation-visible boundary: one `handoff_ended` system bubble
 * (`handoff_id = NULL`, so it divides the timeline instead of joining the Leader thread) plus `handoff.ended`.
 * Returns `null` when the row was already ended, which makes every caller naturally idempotent.
 */
async function endHandoffInTx(
 c: Queryable, tenant: string, handoffRow: DbRow, reason: HandoffEndedReason, systemContent: string,
 extraMeta: Record<string, unknown> = {}, now?: Date,
): Promise<HandoffView | null> {
 const ended = (await c.query(
  `UPDATE conversation_handoffs SET state='ended', ended_at=COALESCE($4::timestamptz, clock_timestamp()),
     ended_reason=$3, revision=revision+1
   WHERE tenant_id=$1 AND id=$2 AND state='active' RETURNING *`,
  [tenant, String(handoffRow.id), reason, now ?? null],
 )).rows[0];
 if (!ended) return null;
 const view = await loadHandoffView(c, tenant, ended);
 await insertSystemConversationMessageInTx(c, tenant, String(ended.conversation_id), String(ended.created_by), {
  clientMessageId: `handoff-ended:${view.id}:${reason}`,
  idempotencyKey: `handoff-ended:${view.id}:${reason}`,
  content: systemContent,
  handoffId: null,
  projectRef: view.project_id,
  metadata: {
   kind: 'handoff_ended', reason, handoff_id: view.id, project_id: view.project_id,
   plane_project_id: view.plane_project_id, team_id: view.team_id, team_name: view.team_name,
   leader_member_id: view.leader_member_id, leader_name: view.leader_display_name,
   ...extraMeta,
  },
 });
 await appendConversationEvent(c, tenant, view.conversation_id, 'handoff.ended', { handoff: view, reason });
 return view;
}

/**
 * Atomic idle boundary for `appendMessage` (§3.4). The caller already holds the `conversations` row lock, so a
 * message arriving after the deadline settles the timeout *before* it is routed to the Superagent.
 */
export async function expireIdleHandoffIfDueInTx(
 c: PoolClient, tenant: string, conversationId: string, now?: Date,
): Promise<HandoffView | null> {
 const due = (await c.query(
  `SELECT * FROM conversation_handoffs
   WHERE tenant_id=$1 AND conversation_id=$2 AND state='active' AND idle_timeout_at IS NOT NULL
     AND idle_timeout_at <= COALESCE($3::timestamptz, clock_timestamp())
   FOR UPDATE`,
  [tenant, conversationId, now ?? null],
 )).rows[0];
 if (!due) return null;
 const view = await loadHandoffView(c, tenant, due);
 return endHandoffInTx(c, tenant, due, 'idle_timeout', idleTimeoutText(view), {}, now);
}

async function leaderDisplayName(q: Queryable, tenant: string, memberId: string): Promise<string> {
 const row = (await q.query('SELECT display_name FROM member_profiles WHERE tenant_id=$1 AND member_id=$2', [tenant, memberId])).rows[0];
 return trimmed(row?.display_name) ?? memberId;
}

/** Ends the same user's handoff in another conversation so the single-active-handoff-per-project index holds. */
async function endSupersededHandoff(service: HarnessService, tenant: string, conflict: DbRow): Promise<void> {
 await service.db.transaction(async c => {
  const conversation = (await c.query('SELECT id FROM conversations WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenant, String(conflict.conversation_id)])).rows[0];
  if (!conversation) return;
  const locked = (await c.query(
   "SELECT * FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2 AND state='active' FOR UPDATE",
   [tenant, String(conflict.id)],
  )).rows[0];
  if (!locked) return;
  await endHandoffInTx(c, tenant, locked, 'superseded_handoff', supersededText);
 });
}

export interface ConfirmDecisionOptions { projectName?: string | null }
export interface ConfirmDecisionResult {
 decision: DecisionRecord; handoff: HandoffView; project_id: string; plane_project_id: string | null; idempotent_replay: boolean;
}

/**
 * Option C confirmation: the user accepted the Superagent's arrangement, so the project is provisioned (or the
 * existing one is attached), the handoff row is created and the Leader takes the floor in this same conversation.
 */
export async function confirmDecision(
 service: HarnessService,
 actor: Actor,
 decisionId: string,
 idempotencyKey: string,
 options: ConfirmDecisionOptions = {},
): Promise<ConfirmDecisionResult> {
 const tenant = actor.tenant;
 // Fixed lock order (§6.4.1): conversations row first, decisions row second, never the other way round.
 const prepared = await service.db.transaction(async c => {
  const located = (await c.query('SELECT conversation_id FROM decisions WHERE tenant_id=$1 AND id=$2', [tenant, decisionId])).rows[0];
  requireRule(located, 'decision_not_found');
  const conversationId = String(located.conversation_id);
  const conversation = (await c.query('SELECT id FROM conversations WHERE tenant_id=$1 AND id=$2 AND created_by=$3 FOR UPDATE', [tenant, conversationId, actor.id])).rows[0];
  requireRule(conversation, 'conversation_not_found');
  const decision = (await c.query('SELECT * FROM decisions WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenant, decisionId])).rows[0];
  requireRule(decision, 'decision_not_found');
  const userMessage = (await c.query('SELECT content FROM conversation_messages WHERE tenant_id=$1 AND id=$2', [tenant, String(decision!.message_id)])).rows[0];
  const userMessageText = textOf(userMessage?.content).trim();
  if (decision!.status === 'accepted' && decision!.confirm_key === idempotencyKey) {
   const landed = (await c.query(
    'SELECT * FROM conversation_handoffs WHERE tenant_id=$1 AND decision_id=$2 ORDER BY started_at DESC, id DESC LIMIT 1',
    [tenant, decisionId],
   )).rows[0];
   requireRule(landed, 'handoff_not_found');
   return { replay: landed as DbRow | null, decisionRow: decision!, conversationId, userMessageText };
  }
  requireRule(decision!.status === 'proposed' || decision!.status === 'overridden', 'decision_not_confirmable');
  requireRule(decision!.command_id === null || decision!.command_id === undefined, 'decision_not_confirmable');
  requireRule(String(decision!.decision) !== 'ask_user', 'decision_not_confirmable');
  // A due idle handoff is settled first; only a *live* handoff blocks the confirmation.
  await expireIdleHandoffIfDueInTx(c, tenant, conversationId);
  const active = (await c.query("SELECT 1 FROM conversation_handoffs WHERE tenant_id=$1 AND conversation_id=$2 AND state='active'", [tenant, conversationId])).rows[0];
  requireRule(!active, 'conversation_handoff_active');
  return { replay: null as DbRow | null, decisionRow: decision!, conversationId, userMessageText };
 });
 const decisionRow = prepared.decisionRow;
 const conversationId = prepared.conversationId;
 const kind = String(decisionRow.decision);

 if (prepared.replay) {
  const handoff = await loadHandoffView(service.db, tenant, prepared.replay);
  const decision = await getDecision(service.db, { tenant, id: actor.id }, decisionId);
  return { decision, handoff, project_id: handoff.project_id, plane_project_id: handoff.plane_project_id, idempotent_replay: true };
 }

 // Attachments staged in this decision window ride along into the project VFS (§6.4.1).
 const stagedAttachments: ConversationAttachmentRecord[] = await listDecisionWindowAttachments(
  service.db, { tenant: actor.tenant, id: actor.id }, conversationId,
 );
 const handoffId = `handoff-${id()}`;
 const summaryOf = (fallback: string | null): string => (trimmed(decisionRow.handoff_summary) ?? fallback ?? '').slice(0, 800);
 let target: HandoffTarget;

 if (kind === 'new_project') {
  const brief = asRecord(decisionRow.project_brief);
  const briefName = trimmed(brief.name) ?? trimmed(decisionRow.proposed_project_name) ?? '新项目';
  const name = (trimmed(options.projectName) ?? briefName).slice(0, 200);
  const description = trimmed(brief.description) ?? prepared.userMessageText;
  const constraints = Array.isArray(brief.constraints)
   ? brief.constraints.map(String)
   : trimmed(brief.constraints) ? [String(brief.constraints)] : [];
  const provisionInput = {
   project_id: nullable(decisionRow.project_id) ?? `conversation-${String(decisionRow.id)}`,
   name,
   description,
   constraints,
   preferred_team_id: nullable(decisionRow.team_id),
   team_choice: teamChoiceOf(decisionRow.team_choice),
   proposed_team_name: `${name.slice(0, 20)}团队`,
   auto_start_planning: true,
   handoff_id: handoffId,
   attachments: stagedAttachments,
   decision_id: String(decisionRow.id),
  };
  const provisioned = await provisionSandboxProject(
   service, actor, provisionInput, `confirm-decision:${String(decisionRow.id)}`,
  );
  target = {
   projectId: provisioned.project_id,
   planeProjectId: provisioned.plane_project_id ?? null,
   teamId: provisioned.team_id,
   teamName: provisioned.team_name,
   leaderMemberId: provisioned.leader_member_id,
   leaderName: await leaderDisplayName(service.db, tenant, provisioned.leader_member_id),
   // A freshly created project always starts in the planning handoff: no idle timeout while the user reviews the DAG.
   mode: 'planning',
   idleTimeoutAt: null,
   teamChoice: nullable(decisionRow.team_choice) ?? (provisioned.auto_created_team ? 'create' : 'reuse'),
   summary: summaryOf(description || prepared.userMessageText),
   materialized: provisioned.materialized_attachments ?? [],
  };
 } else if (kind === 'attach_to_existing') {
  const projectId = nullable(decisionRow.project_id);
  requireRule(projectId, 'project_id_required');
  const projRow = (await service.db.query('SELECT data, team_id, plane_project_id FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0];
  requireRule(projRow?.data, 'project_not_found');
  const projData = projRow!.data as ProjectProjection;
  requireRule(String(projData.lifecycle ?? 'active') === 'active', 'project_not_active');
  const teamId = String(projRow!.team_id);
  const teamRow = (await service.db.query('SELECT id, name, leader_id, lifecycle FROM teams WHERE tenant_id=$1 AND id=$2', [tenant, teamId])).rows[0];
  requireRule(teamRow, 'team_not_found');
  requireRule(String(teamRow!.lifecycle) === 'active', 'team_not_active');
  const conflict = (await service.db.query("SELECT * FROM conversation_handoffs WHERE tenant_id=$1 AND project_id=$2 AND state='active'", [tenant, projectId])).rows[0];
  if (conflict) {
   requireRule(String(conflict.created_by) === actor.id, 'project_handoff_busy');
   await endSupersededHandoff(service, tenant, conflict);
  }
  // Mode decides the whole follow-up semantics (§6.4.1): an unconfirmed plan resumes in `planning` (no steering, no idle-out).
  const business = (projData.workitems ?? []).filter(w => !isReservedSystemWorkitem(String(w.id)) && w.state !== 'cancelled' && w.state !== 'superseded');
  const confirmedRevision = Number(projData.plan_confirmed_revision ?? 0);
  const mode: HandoffMode = business.length === 0 || confirmedRevision === 0 ? 'planning' : 'in_progress_followup';
  const materialized = stagedAttachments.length
   ? (await materializeConversationAttachmentsToProject(service, actor, projectId, stagedAttachments, { decisionId: String(decisionRow.id) })).materialized
   : [];
  target = {
   projectId,
   planeProjectId: nullable(projRow!.plane_project_id),
   teamId,
   teamName: String(teamRow!.name),
   leaderMemberId: String(teamRow!.leader_id),
   leaderName: await leaderDisplayName(service.db, tenant, String(teamRow!.leader_id)),
   mode,
   idleTimeoutAt: mode === 'in_progress_followup' ? new Date(Date.now() + HANDOFF_IDLE_TIMEOUT_MS) : null,
   teamChoice: 'reuse',
   summary: summaryOf(prepared.userMessageText),
   materialized,
  };
 } else {
  throw new DomainError('decision_not_confirmable');
 }

 const handoff = await service.db.transaction(async c => {
  const conversation = (await c.query('SELECT id FROM conversations WHERE tenant_id=$1 AND id=$2 AND created_by=$3 FOR UPDATE', [tenant, conversationId, actor.id])).rows[0];
  requireRule(conversation, 'conversation_not_found');
  const activeInConversation = (await c.query("SELECT id FROM conversation_handoffs WHERE tenant_id=$1 AND conversation_id=$2 AND state='active' FOR UPDATE", [tenant, conversationId])).rows[0];
  requireRule(!activeInConversation, 'conversation_handoff_active');
  // Re-check the project conflict reached in the earlier step; resolve it atomically right before inserting.
  const projectConflict = (await c.query("SELECT * FROM conversation_handoffs WHERE tenant_id=$1 AND project_id=$2 AND state='active' FOR UPDATE", [tenant, target.projectId])).rows[0];
  if (projectConflict) {
   requireRule(String(projectConflict.created_by) === actor.id, 'project_handoff_busy');
   await endHandoffInTx(c, tenant, projectConflict, 'superseded_handoff', supersededText);
  }
  const inserted = (await c.query(
   `INSERT INTO conversation_handoffs(tenant_id,id,conversation_id,project_id,team_id,leader_member_id,decision_id,mode,state,handoff_summary,last_activity_at,idle_timeout_at,created_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'active',$9,clock_timestamp(),$10,$11) RETURNING *`,
   [tenant, handoffId, conversationId, target.projectId, target.teamId, target.leaderMemberId, String(decisionRow.id),
    target.mode, target.summary, target.idleTimeoutAt, actor.id],
  )).rows[0]!;
  const view = await loadHandoffView(c, tenant, inserted);
  await c.query(
   `UPDATE decisions SET status='accepted', project_id=$3, team_id=$4, team_choice=$5, confirm_key=$6,
     updated_at=clock_timestamp(), revision=revision+1
    WHERE tenant_id=$1 AND id=$2`,
   [tenant, decisionId, target.projectId, target.teamId, target.teamChoice, idempotencyKey],
  );
  // Every other unconfirmed proposal in this conversation is now stale: the user made a choice.
  await c.query(
   `UPDATE decisions SET status='superseded', superseded_by=$3, updated_at=clock_timestamp(), revision=revision+1
    WHERE tenant_id=$1 AND conversation_id=$2 AND id<>$3 AND status IN ('proposed','overridden')`,
   [tenant, conversationId, decisionId],
  );
  await c.query('UPDATE conversation_messages SET project_ref=$3 WHERE tenant_id=$1 AND id=$2', [tenant, String(decisionRow.message_id), target.projectId]);
  const systemText = target.mode === 'planning'
   ? `已转接至「${view.team_name} · ${view.leader_display_name}（统筹官）」为您规划项目（Superagent 已休眠）。`
   : `已转接至「${view.team_name} · ${view.leader_display_name}（统筹官）」为您对接项目进展（Superagent 已休眠；10 分钟无新消息将自动返回）。`;
  await insertSystemConversationMessageInTx(c, tenant, conversationId, actor.id, {
   clientMessageId: `handoff-started:${handoffId}`,
   idempotencyKey: `handoff-started:${handoffId}`,
   content: systemText,
   handoffId: null,
   projectRef: target.projectId,
   metadata: {
    kind: 'handoff_started', handoff_id: handoffId, mode: target.mode, project_id: target.projectId,
    plane_project_id: view.plane_project_id, team_id: target.teamId, team_name: view.team_name,
    leader_member_id: target.leaderMemberId, leader_name: view.leader_display_name,
   },
  });
  await appendConversationEvent(c, tenant, conversationId, 'decision.updated', {
   decision_id: decisionId, status: 'accepted', decision: kind, project_id: target.projectId,
   team_id: target.teamId, team_choice: target.teamChoice, handoff_id: handoffId,
  });
  await appendConversationEvent(c, tenant, conversationId, 'handoff.started', { handoff: view });
  return view;
 });

 // Attach-to-existing needs one extra nudge *after* the handoff row exists: the Leader wake carries only the
 // summary of this turn's request (never the Superagent chat history) and is stamped with the handoff id.
 if (kind === 'attach_to_existing') {
  const attached = target.materialized.map(m => (trimmed(m.vfs_path) ? `- ${trimmed(m.vfs_path)}` : `- inputs/${m.name}`));
  const base = trimmed(decisionRow.handoff_summary) ?? prepared.userMessageText.slice(0, 800);
  const wakeText = attached.length ? `${base}\n\n本轮新导入附件：\n${attached.join('\n')}` : base;
  await sendProjectLeaderMessage(service, actor, target.projectId, wakeText, `handoff-wake:${handoffId}`, { handoffId });
  await service.tickLeaderAttempts('superagent-handoff').catch(() => {});
 }

 const decision = await getDecision(service.db, { tenant, id: actor.id }, decisionId);
 return { decision, handoff, project_id: target.projectId, plane_project_id: handoff.plane_project_id, idempotent_replay: false };
}

/** Routes one user turn of an active handoff into the target project's mailbox (Superagent stays asleep). */
export async function forwardUserMessageToLeader(
 service: HarnessService,
 actor: Actor,
 input: { conversationId: string; messageId: string; handoffId: string; projectId: string; text: string; attachmentIds?: readonly string[] },
): Promise<{ command_id: string }> {
 let forwardedText = input.text;
 const attachmentIds = input.attachmentIds ?? [];
 if (attachmentIds.length) {
  const rows = (await service.db.query(
   "SELECT * FROM conversation_attachments WHERE tenant_id=$1 AND id = ANY($2::text[]) AND state='staged'",
   [actor.tenant, [...attachmentIds]],
  )).rows;
  if (rows.length) {
   const materialized = await materializeConversationAttachmentsToProject(
    service, actor, input.projectId, rows.map(attachmentRecordOf),
   );
   const lines = materialized.materialized.map(m => `- ${m.vfs_path}`);
   if (lines.length) forwardedText = `${forwardedText.trim()}\n\n已附上文件：\n${lines.join('\n')}`;
  }
 }
 const sent = await sendProjectLeaderMessage(service, actor, input.projectId, forwardedText, `conv-msg:${input.messageId}`, { handoffId: input.handoffId });
 await service.tickLeaderAttempts('superagent-handoff').catch(() => {});
 return { command_id: sent.command_id };
}

/**
 * Rebuilds the Leader's process trace from the attempt's worker events: the ordered tool chain (capped at
 * `PROCESS_STEP_LIMIT`, `reply_user` excluded because the bubble already carries that text) plus a condensed
 * tail of the model's reasoning. Both are persisted in the message metadata so a refresh keeps the trace.
 */
const leaderTraceFrom = (rows: readonly DbRow[]): { processSteps: LeaderProcessStep[]; thinkingSummary: string | null } => {
 const steps = new Map<string, LeaderProcessStep>();
 let thinking = '';
 for (const row of rows) {
  const kind = String(row.kind);
  const payload = asRecord(row.payload);
  if (kind === 'assistant.thinking_delta') {
   // 绝不 trim 单片 token：推理里的换行、缩进、列表空格都是内容的一部分，逐片 trim 会把整段思考
   // 碾成一长串（“先看状态再核对交付物”），用户明确要求原样展示。只在整个字符串末尾做一次收口。
   const delta = typeof payload.delta === 'string' ? payload.delta : '';
   if (delta) thinking += delta;
   continue;
  }
  const tool = trimmed(payload.tool);
  if (!tool || tool === 'reply_user') continue;
  const label = LEADER_TOOL_LABELS[tool] ?? tool;
  const callId = trimmed(payload.tool_call_id) ?? tool;
  if (kind === 'tool.started') {
   if (!steps.has(callId)) steps.set(callId, { id: callId, tool, label, outcome: 'ok', duration_ms: 0, summary: null });
   continue;
  }
  if (kind !== 'tool.finished') continue;
  const outcome = trimmed(payload.outcome) ?? 'unknown';
  const duration = Number(payload.duration_ms ?? 0);
  const summary = trimmed(payload.summary);
  const step = steps.get(callId) ?? { id: callId, tool, label, outcome, duration_ms: 0, summary: null };
  step.outcome = outcome;
  step.duration_ms = Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0;
  step.summary = summary ? redactPublicString(summary, 240) : null;
  steps.set(callId, step);
 }
 const condensed = thinking.trim();
 return { processSteps: [...steps.values()].slice(-PROCESS_STEP_LIMIT), thinkingSummary: condensed ? condensed.slice(0, THINKING_SUMMARY_LIMIT) : null };
};

/**
 * Flows one settled Leader turn back into the conversation that owns the handoff (§6.4.3).
 *
 * Origin isolation is strict: only mailbox entries this attempt consumed and that carry `payload.handoff_id`
 * count, so a `LiveAgentDock` side chat, another user's action or an autonomous `WorkerFailureReported` turn
 * never appears in the main timeline and never refreshes the 10 minute idle clock.
 */
export async function onLeaderAttemptSettled(
 service: HarnessService,
 tenant: string,
 projectId: string,
 attemptId: string,
 mailboxInputIds: readonly string[],
 outcome: { status: 'applied' | 'failed'; errorCode?: string | null; errorReason?: string | null },
): Promise<void> {
 if (!mailboxInputIds.length) return;
 const tagged = (await service.db.query(
  `SELECT DISTINCT payload->>'handoff_id' AS handoff_id FROM mailbox
   WHERE tenant_id=$1 AND project_id=$2 AND id = ANY($3::text[]) AND payload->>'handoff_id' IS NOT NULL`,
  [tenant, projectId, [...mailboxInputIds]],
 )).rows;
 const handoffIds = tagged.map(row => trimmed(row.handoff_id)).filter((value): value is string => value !== null);
 if (!handoffIds.length) return;
 const activeRows = (await service.db.query(
  "SELECT * FROM conversation_handoffs WHERE tenant_id=$1 AND id = ANY($2::text[]) AND state='active'",
  [tenant, handoffIds],
 )).rows;
 if (!activeRows.length) return;

 for (const row of activeRows) {
  const handoff = await loadHandoffView(service.db, tenant, row);

  if (outcome.status === 'failed') {
   const code = trimmed(outcome.errorCode) ?? 'leader_plan_failed';
   const reason = trimmed(outcome.errorReason);
   await service.db.transaction(async c => {
    const conversation = (await c.query('SELECT id FROM conversations WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenant, handoff.conversation_id])).rows[0];
    if (!conversation) return;
    await insertSystemConversationMessageInTx(c, tenant, handoff.conversation_id, String(row.created_by), {
     clientMessageId: `leader-err:${attemptId}`,
     idempotencyKey: `leader-err:${attemptId}`,
     content: `统筹官本轮处理暂时失败（${code}），系统将自动重试，你也可以补充说明或点击退出对接。`,
     handoffId: handoff.id,
     projectRef: projectId,
     metadata: { kind: 'leader_turn_error', attempt_id: attemptId, code, ...(reason ? { reason } : {}) },
    });
   });
   continue;
  }

  const replyPayload = asRecord((await service.db.query(
   "SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='leader.replied' ORDER BY local_seq DESC LIMIT 1",
   [tenant, attemptId],
  )).rows[0]?.payload);
  // One extra read of the same table rebuilds the Leader's process trace (tool chain + condensed thinking)
  // so a page refresh keeps showing "what the Leader did", not just the final answer.
  const traceRows = (await service.db.query(
   `SELECT kind, payload FROM worker_events
    WHERE tenant_id=$1 AND attempt_id=$2 AND kind IN ('tool.started','tool.finished','assistant.thinking_delta')
    ORDER BY local_seq ASC`,
   [tenant, attemptId],
  )).rows;
  const { processSteps, thinkingSummary } = leaderTraceFrom(traceRows);
  const directiveRows = (await service.db.query(
   "SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='worker_directive.issued' ORDER BY local_seq ASC",
   [tenant, attemptId],
  )).rows;
  const broadcastRows = (await service.db.query(
   "SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='team_broadcast.published' ORDER BY local_seq ASC",
   [tenant, attemptId],
  )).rows;
  const planRow = (await service.db.query(
   "SELECT data FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind='plan.recorded' AND data->>'source_attempt_id'=$3 ORDER BY seq DESC LIMIT 1",
   [tenant, projectId, attemptId],
  )).rows[0];
  const appliedRow = (await service.db.query(
   "SELECT data FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind='leader_plan_applied' AND data->>'attempt_id'=$3 ORDER BY seq DESC LIMIT 1",
   [tenant, projectId, attemptId],
  )).rows[0];
  const projRow = (await service.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0];
  const projData = asRecord(projRow?.data) as unknown as ProjectProjection;
  const workitems = Array.isArray(projData.workitems) ? projData.workitems : [];

  // Latest assigned member per workitem: the receipt must name the worker the user sees on the board.
  const workerRows = (await service.db.query(
   `SELECT DISTINCT ON (b.workitem_id) b.workitem_id, b.member_id, COALESCE(mp.display_name, b.member_id) AS display_name
    FROM bindings b
    LEFT JOIN member_profiles mp ON mp.tenant_id=b.tenant_id AND mp.member_id=b.member_id
    WHERE b.tenant_id=$1 AND b.project_id=$2 AND b.role='member'
    ORDER BY b.workitem_id, b.created_at DESC, b.id DESC`,
   [tenant, projectId],
  )).rows;
  const workerByWork = new Map(workerRows.map(w => [String(w.workitem_id), {
   memberId: String(w.member_id), name: trimmed(w.display_name) ?? String(w.member_id),
  }]));

  const directiveByWork = new Map<string, { workitem_id: string; instruction: string; reason: string; workitem_title: string; worker_member_id: string | null; worker_name: string | null }>();
  for (const directive of directiveRows) {
   const payload = asRecord(directive.payload);
   const workitemId = trimmed(payload.workitem_id);
   const instruction = trimmed(payload.instruction);
   if (!workitemId || !instruction) continue;
   const worker = workerByWork.get(workitemId);
   const workitem = workitems.find(w => String(w.id) === workitemId);
   directiveByWork.set(workitemId, {
    workitem_id: workitemId,
    instruction: instruction.slice(0, 4000),
    reason: (trimmed(payload.reason) ?? '').slice(0, 1000),
    workitem_title: trimmed(workitem?.title) ?? workitemId,
    worker_member_id: worker?.memberId ?? null,
    worker_name: worker?.name ?? null,
   });
  }
  const directives = [...directiveByWork.values()];
  const lastBroadcast = broadcastRows.map(row => asRecord(row.payload)).filter(payload => trimmed(payload.notice) !== null).pop() ?? null;
  const appliedData = asRecord(appliedRow?.data);
  const broadcast = lastBroadcast ? {
   notice: String(trimmed(lastBroadcast.notice)),
   scope_summary: trimmed(lastBroadcast.scope_summary) ?? '',
   broadcast_id: nullable(appliedData.broadcast_id),
   steered_count: Number(appliedData.steered_attempts ?? 0),
   reopened_count: Number(appliedData.reopened_workitems ?? 0),
  } : null;

  const planData = asRecord(planRow?.data);
  const rawPlanItems = Array.isArray(planData.workitems) ? planData.workitems : [];
  const planSummary = planRow ? {
   workitem_count: Number(planData.planned_workitem_count ?? (rawPlanItems.length || Number(planData.workitem_count ?? 0))),
   plan_revision: Number(planData.plan_revision ?? projData.plan_revision ?? 0),
   rationale: (trimmed(planData.rationale) ?? '').slice(0, 1000),
   workitems: rawPlanItems.slice(0, 50).map(item => {
    const entry = asRecord(item);
    const workitemId = trimmed(entry.id) ?? '';
    const live = workitems.find(w => String(w.id) === workitemId);
    return { id: workitemId, title: trimmed(entry.title) ?? trimmed(live?.title) ?? workitemId };
   }),
  } : null;

  const replyMessage = trimmed(replyPayload.message);
  const replyMode = trimmed(replyPayload.mode) ?? (planSummary ? 'plan' : 'discussion');
  const questions = Array.isArray(replyPayload.questions) ? replyPayload.questions.map(String).filter(value => value.trim().length > 0) : [];
  const suggestedDefaults = trimmed(replyPayload.suggested_defaults);

  let content: string;
  if (replyMessage) content = replyMessage.slice(0, 4000);
  else if (planSummary) {
   content = `已更新项目计划：共 ${planSummary.workitem_count} 个工作项${planSummary.rationale ? `。规划思路：${planSummary.rationale.slice(0, 300)}` : ''}，请查看上方计划卡并确认执行。`;
  } else {
   const lines: string[] = [];
   if (broadcast) {
    lines.push(`已向团队全体发布广播通知（${broadcast.steered_count} 名在途成员实时收到${broadcast.reopened_count > 0 ? `，${broadcast.reopened_count} 项已完成任务将自检` : ''}）。`);
   }
   for (const directive of directives) {
    lines.push(directive.worker_name
     ? `已向「${directive.worker_name}」（${directive.workitem_title}）发出定向指导。`
     : `已向负责「${directive.workitem_title}」的成员发出定向指导。`);
   }
   content = lines.length ? lines.join('\n') : '已完成处理并同步项目状态。';
  }

  const metadata: Record<string, unknown> = {
   kind: 'leader_reply',
   attempt_id: attemptId,
   handoff_id: handoff.id,
   project_id: projectId,
   plane_project_id: handoff.plane_project_id,
   leader_name: handoff.leader_display_name,
   team_name: handoff.team_name,
   reply_mode: replyMode,
   questions,
   suggested_defaults: suggestedDefaults,
   plan: planSummary,
   awaiting_plan_confirmation: planAwaitsConfirmation(projData),
   directives,
   broadcast,
   ...(processSteps.length ? { process_steps: processSteps } : {}),
   ...(thinkingSummary ? { thinking_summary: thinkingSummary } : {}),
  };

  await service.db.transaction(async c => {
   const conversation = (await c.query('SELECT id FROM conversations WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenant, handoff.conversation_id])).rows[0];
   if (!conversation) return;
   // Re-settling the same attempt (retry / outbox redelivery) must never insert a second Leader bubble.
   const settled = (await c.query(
    "SELECT 1 FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='leader' AND source_attempt_id=$3",
    [tenant, handoff.conversation_id, attemptId],
   )).rows[0];
   if (settled) return;
   const command = await ensureConversationCommand(c, tenant, handoff.conversation_id, String(row.created_by), `leader-reply:${attemptId}`, {
    attempt_id: attemptId, content, metadata,
   });
   const payloadDigest = digest({ attempt_id: attemptId, content, metadata });
   await prepareConversationEvents(c, tenant, handoff.conversation_id);
   const seq = (await c.query('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2', [tenant, handoff.conversation_id])).rows[0]?.seq;
   const inserted = (await c.query(
    `INSERT INTO conversation_messages(tenant_id,id,conversation_id,seq,role,content,status,client_message_id,decision_id,project_ref,command_id,idempotency_key,payload_digest,handoff_id,speaker_member_id,source_attempt_id,metadata)
     VALUES($1,$2,$3,$4,'leader',$5,'complete',$6,NULL,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [tenant, id(), handoff.conversation_id, String(seq), content, `leader:${attemptId}`, projectId, String(command.id),
     `leader-reply:${attemptId}`, payloadDigest, handoff.id, handoff.leader_member_id, attemptId, metadata],
   )).rows[0]!;
   await appendConversationEvent(c, tenant, handoff.conversation_id, 'message.created', { message: messageFrom(inserted) });
   await c.query('UPDATE conversations SET updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2', [tenant, handoff.conversation_id]);
   // The idle clock restarts when the Leader *finishes* answering, so thinking time is never deducted (§7.1.7).
   if (handoff.mode === 'in_progress_followup') {
    const refreshed = (await c.query(
     `UPDATE conversation_handoffs
      SET last_activity_at=clock_timestamp(),
          idle_timeout_at=clock_timestamp() + ($3::int * interval '1 millisecond'),
          revision=revision+1
      WHERE tenant_id=$1 AND id=$2 AND state='active' RETURNING *`,
     [tenant, handoff.id, HANDOFF_IDLE_TIMEOUT_MS],
    )).rows[0];
    if (refreshed) {
     const view = await loadHandoffView(c, tenant, refreshed);
     await appendConversationEvent(c, tenant, handoff.conversation_id, 'handoff.updated', { handoff: view });
    }
   }
  });
 }
}

/** §3.5: a plan confirmation from *any* surface (main conversation or the project plan card) closes the handoff. */
export async function onProjectPlanConfirmed(
 service: HarnessService,
 tenant: string,
 projectId: string,
 result: { workitem_count: number; dispatched_count: number; plan_revision?: number },
): Promise<void> {
 const rows = (await service.db.query(
  "SELECT * FROM conversation_handoffs WHERE tenant_id=$1 AND project_id=$2 AND state='active'",
  [tenant, projectId],
 )).rows;
 for (const row of rows) {
  await service.db.transaction(async c => {
   const conversation = (await c.query('SELECT id FROM conversations WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenant, String(row.conversation_id)])).rows[0];
   if (!conversation) return;
   const locked = (await c.query(
    "SELECT * FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2 AND state='active' FOR UPDATE",
    [tenant, String(row.id)],
   )).rows[0];
   if (!locked) return;
   const view = await loadHandoffView(c, tenant, locked);
   await endHandoffInTx(
    c, tenant, locked, 'plan_confirmed',
    `项目规划已确认并启动执行，与「${view.team_name} · ${view.leader_display_name}」的对话已结束，后续消息将继续发给 Superagent。`,
    { workitem_count: result.workitem_count, dispatched_count: result.dispatched_count, plan_revision: result.plan_revision ?? null },
   );
  });
 }
}

/** Project accepted/cancelled/archived or its team archived: the handoff can no longer talk to anyone. */
export async function onProjectOrTeamClosed(
 service: HarnessService,
 tenant: string,
 projectIds: readonly string[],
 reasonText?: string,
): Promise<void> {
 if (!projectIds.length) return;
 const rows = (await service.db.query(
  "SELECT * FROM conversation_handoffs WHERE tenant_id=$1 AND project_id = ANY($2::text[]) AND state='active'",
  [tenant, [...projectIds]],
 )).rows;
 for (const row of rows) {
  await service.db.transaction(async c => {
   const conversation = (await c.query('SELECT id FROM conversations WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenant, String(row.conversation_id)])).rows[0];
   if (!conversation) return;
   const locked = (await c.query(
    "SELECT * FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2 AND state='active' FOR UPDATE",
    [tenant, String(row.id)],
   )).rows[0];
   if (!locked) return;
   const view = await loadHandoffView(c, tenant, locked);
   await endHandoffInTx(
    c, tenant, locked, 'project_closed',
    `该项目已结束或所属团队已归档，与「${view.team_name} · ${view.leader_display_name}」的对话已关闭，后续消息将继续发给 Superagent。`,
    { reason_text: reasonText ?? null },
   );
  });
 }
}

/** Explicit "退出对接" from the conversation header. Idempotent: a repeated call returns the ended handoff. */
export async function exitConversationHandoff(
 service: HarnessService,
 actor: Actor,
 conversationId: string,
 idempotencyKey: string,
): Promise<{ handoff: HandoffView; exited: boolean }> {
 return service.db.transaction(async c => {
  const conversation = (await c.query('SELECT id FROM conversations WHERE tenant_id=$1 AND id=$2 AND created_by=$3 FOR UPDATE', [actor.tenant, conversationId, actor.id])).rows[0];
  requireRule(conversation, 'conversation_not_found');
  const active = (await c.query(
   "SELECT * FROM conversation_handoffs WHERE tenant_id=$1 AND conversation_id=$2 AND state='active' FOR UPDATE",
   [actor.tenant, conversationId],
  )).rows[0];
  if (!active) {
   const latest = (await c.query(
    'SELECT * FROM conversation_handoffs WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY started_at DESC, id DESC LIMIT 1',
    [actor.tenant, conversationId],
   )).rows[0];
   if (latest && String(latest.state) === 'ended' && String(latest.ended_reason) === 'user_exit') {
    return { handoff: await loadHandoffView(c, actor.tenant, latest), exited: false };
   }
   throw new DomainError('handoff_not_active');
  }
  const view = await loadHandoffView(c, actor.tenant, active);
  const ended = await endHandoffInTx(
   c, actor.tenant, active, 'user_exit',
   `已退出与「${view.team_name} · ${view.leader_display_name}」的对话，后续消息将继续发给 Superagent。`,
   { request_key: idempotencyKey },
  );
  requireRule(ended, 'handoff_not_active');
  return { handoff: ended!, exited: true };
 });
}

/**
 * Background idle sweep (§6.4.5): settles due `in_progress_followup` handoffs whose Leader lane is not
 * currently running. Returns how many were closed, so the control loop can log a meaningful number.
 */
export async function sweepExpiredHandoffs(db: Database, now?: Date): Promise<number> {
 const due = (await db.query(
  `SELECT h.* FROM conversation_handoffs h
   WHERE h.state='active' AND h.idle_timeout_at IS NOT NULL
     AND h.idle_timeout_at <= COALESCE($1::timestamptz, clock_timestamp())
     AND ${NO_RUNNING_LEADER_ATTEMPT}
   ORDER BY h.idle_timeout_at ASC
   LIMIT 50`,
  [now ?? null],
 )).rows;
 let expired = 0;
 for (const row of due) {
  const tenant = String(row.tenant_id);
  const closed = await db.transaction(async c => {
   // Same lock order as every other writer: conversations row first, handoff row second.
   const conversation = (await c.query('SELECT id FROM conversations WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenant, String(row.conversation_id)])).rows[0];
   if (!conversation) return null;
   const locked = (await c.query(
    `SELECT h.* FROM conversation_handoffs h
     WHERE h.tenant_id=$1 AND h.id=$2 AND h.state='active' AND h.idle_timeout_at IS NOT NULL
       AND h.idle_timeout_at <= COALESCE($3::timestamptz, clock_timestamp())
       AND ${NO_RUNNING_LEADER_ATTEMPT}
     FOR UPDATE`,
    [tenant, String(row.id), now ?? null],
   )).rows[0];
   if (!locked) return null;
   const view = await loadHandoffView(c, tenant, locked);
   return endHandoffInTx(c, tenant, locked, 'idle_timeout', idleTimeoutText(view), {}, now);
  });
  if (closed) expired += 1;
 }
 return expired;
}