/**
 * Superagent → Leader conversation handoff (design §8.1) on a real PostgreSQL schema.
 *
 * Everything here runs against `packages/db` migrations (including `015`) and the real
 * `handoff.ts` coordinator: migration invariants, the Option C proposal → revision → confirm path,
 * context/origin isolation, plan-confirmation return, the in-progress follow-up (summary-only wake,
 * steering receipts, single-project exclusivity) and both halves of the 10 minute idle timeout
 * (background sweep *and* the atomic `appendMessage` boundary), plus user exit and project closure.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { Actor } from '@harness/contracts';
import { createHarnessFixture, fixtureWork, settle } from './testing.js';
import { HarnessService } from './gateway.js';
import { appendMessage, createConversation } from './conversations.js';
import {
  HANDOFF_IDLE_TIMEOUT_MS,
  confirmDecision,
  exitConversationHandoff,
  getActiveHandoff,
  onLeaderAttemptSettled,
  sweepExpiredHandoffs,
} from './handoff.js';
import { createConversationAttachmentIntent, uploadConversationAttachmentBytes } from './conversation-attachments.js';
import { confirmProjectPlan } from './plane-intake.js';
import type { DecisionProposal } from './decisions.js';
import type { SuperagentContext, SuperagentRunner } from './superagent.js';

const tenant = 'tenant';
const OWNER = 'handoff-test';
const sha256 = (bytes: Uint8Array): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

let f: Awaited<ReturnType<typeof createHarnessFixture>>;
let service: HarnessService;
/** Each case owns a throwaway VFS root so provisioning tests never accumulate project forks in `.data`. */
let vfsRoot: string;
let previousVfsRoot: string | undefined;

beforeEach(async () => {
  previousVfsRoot = process.env.VFS_ROOT;
  vfsRoot = join(tmpdir(), `harness-handoff-vfs-${randomUUID()}`);
  process.env.VFS_ROOT = vfsRoot;
  f = await createHarnessFixture();
  service = f.service;
});
afterEach(async () => {
  await f.service.drainDecisions().catch(() => {});
  await f.close();
  await rm(vfsRoot, { recursive: true, force: true }).catch(() => {});
  if (previousVfsRoot === undefined) delete process.env.VFS_ROOT;
  else process.env.VFS_ROOT = previousVfsRoot;
});

async function conversationOf(actor: Actor = f.actor, title = '转接会话'): Promise<string> {
  const created = await createConversation(f.db, { tenant: actor.tenant, id: actor.id }, `conversation-${randomUUID()}`, title, randomUUID());
  return created.conversation.id;
}

/**
 * The control loop's own Leader activation tick has no model in these tests; retire whatever lane it
 * opened so each scenario drives Leader turns explicitly and deterministically.
 */
async function quiesceLeaderLane(): Promise<void> {
  await f.db.query("UPDATE attempts SET writable=false, phase='cancelled', revision=revision+1 WHERE tenant_id=$1 AND writable", [tenant]);
  await f.db.query('UPDATE leader_sessions SET holder=NULL, lease_deadline=NULL, revision=revision+1 WHERE tenant_id=$1', [tenant]);
  await f.db.query("UPDATE outbox SET state='done', claim_until=NULL WHERE tenant_id=$1 AND state IN ('pending','claimed')", [tenant]);
}

async function say(conversationId: string, text: string, actor: Actor = f.actor, attachmentIds?: string[]) {
  const sent = await appendMessage(f.db, actor, conversationId, {
    key: `message-${randomUUID()}`,
    clientMessageId: randomUUID(),
    text,
    projectRef: null,
    ...(attachmentIds && attachmentIds.length ? { attachmentIds } : {}),
  });
  await settle(service, OWNER);
  await quiesceLeaderLane();
  return sent;
}

async function latestDecision(conversationId: string): Promise<Record<string, unknown>> {
  return (await f.db.query('SELECT * FROM decisions WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY created_at DESC,id DESC LIMIT 1', [tenant, conversationId])).rows[0]!;
}
const decisionCount = async (conversationId: string): Promise<number> =>
  Number((await f.db.query('SELECT count(*)::int AS n FROM decisions WHERE tenant_id=$1 AND conversation_id=$2', [tenant, conversationId])).rows[0]?.n);
const projectCount = async (): Promise<number> =>
  Number((await f.db.query('SELECT count(*)::int AS n FROM project_projections WHERE tenant_id=$1', [tenant])).rows[0]?.n);
const timelineCount = async (conversationId: string): Promise<number> =>
  Number((await f.db.query('SELECT count(*)::int AS n FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2', [tenant, conversationId])).rows[0]?.n);
const leaderBubbleCount = async (conversationId: string): Promise<number> =>
  Number((await f.db.query("SELECT count(*)::int AS n FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='leader'", [tenant, conversationId])).rows[0]?.n);
const conversationEventKinds = async (conversationId: string): Promise<string[]> =>
  (await f.db.query('SELECT kind FROM conversation_events WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY seq', [tenant, conversationId])).rows.map(row => String(row.kind));

/** The browser's 2-step direct upload: intent JSON, then the bytes with a verified SHA-256. */
async function stageAttachment(conversationId: string, name: string, bytes: Uint8Array): Promise<{ id: string; state: string }> {
  const intent = await createConversationAttachmentIntent(f.db, { tenant, id: f.actor.id }, conversationId, {
    name, content_type: 'text/csv', byte_length: bytes.byteLength, digest: sha256(bytes),
  });
  const uploaded = await uploadConversationAttachmentBytes(f.db, f.objects, { tenant, id: f.actor.id }, conversationId, intent.attachment.id, bytes);
  return { id: uploaded.attachment.id, state: uploaded.attachment.state };
}

/** Inserts one project mailbox entry that carries no `handoff_id` (a project-page side chat). */
async function insertMailbox(projectId: string, payload: Record<string, unknown>, source = 'project_page'): Promise<string> {
  const mailboxId = `mb-${randomUUID()}`;
  await f.db.query(
    `INSERT INTO mailbox(tenant_id,id,project_id,kind,payload,source,source_message_id,actor_id,correlation_id)
     VALUES($1,$2,$3,'UserCommandAccepted',$4,$5,$6,'other','test')`,
    [tenant, mailboxId, projectId, JSON.stringify(payload), source, `src-${mailboxId}`],
  );
  return mailboxId;
}

/** A Leader lane binding + attempt; `onLeaderAttemptSettled` only needs the attempt identity. */
async function leaderAttempt(projectId: string, leaderMemberId: string, options: { writable?: boolean } = {}): Promise<{ bindingId: string; attemptId: string }> {
  const bindingId = `lb-${randomUUID()}`;
  await f.db.query(
    `INSERT INTO bindings(tenant_id,id,generation,member_id,project_id,workitem_id,work_revision,role,state,actor_id,correlation_id)
     VALUES($1,$2,1,$3,$4,$5,1,'leader','active','test','test')`,
    [tenant, bindingId, leaderMemberId, projectId, `probe-${randomUUID()}`],
  );
  const attemptId = `la-${randomUUID()}`;
  await f.db.query(
    `INSERT INTO attempts(tenant_id,id,binding_id,binding_generation,epoch,authority_epoch,assigned_by_leader_epoch,phase,writable,actor_id,correlation_id)
     VALUES($1,$2,$3,1,1,'1',1,$4,$5,'test','test')`,
    [tenant, attemptId, bindingId, options.writable ? 'running' : 'succeeded', options.writable ?? false],
  );
  return { bindingId, attemptId };
}

async function workerEvent(attemptId: string, localSeq: number, kind: string, payload: Record<string, unknown>): Promise<void> {
  await f.db.query(
    "INSERT INTO worker_events(tenant_id,attempt_id,local_seq,batch_id,payload_digest,kind,payload) VALUES($1,$2,$3,$4,'digest',$5,$6)",
    [tenant, attemptId, localSeq, `batch-${attemptId}`, kind, JSON.stringify(payload)],
  );
}

async function projectEvent(projectId: string, kind: string, data: Record<string, unknown>): Promise<void> {
  await f.db.query(
    "INSERT INTO project_events(tenant_id,project_id,kind,data,actor_id,correlation_id) VALUES($1,$2,$3,$4,'leader','test')",
    [tenant, projectId, kind, JSON.stringify(data)],
  );
}

/** A Superagent runner double that records the exact context (prompt history) the model would see. */
function capturingRunner(): { last: SuperagentContext | null; runner: SuperagentRunner } {
  const capture: { last: SuperagentContext | null; runner: SuperagentRunner } = { last: null, runner: undefined as never };
  capture.runner = {
    async decide(ctx: SuperagentContext) {
      capture.last = ctx;
      const project = ctx.projects[0];
      const proposal: DecisionProposal = project
        ? {
          intent: 'change_requirement', decision: 'attach_to_existing', project_id: project.id, team_choice: 'reuse', team_id: project.team_id,
          proposed_project_name: null, rationale: '这条消息延续现有项目，我建议继续该项目并沿用原团队。', confidence: 0.8,
          requires_user_confirm: true, alternatives: [], handoff_summary: ctx.text.trim().slice(0, 800),
        }
        : {
          intent: 'deliver_project', decision: 'new_project', project_id: null, team_choice: 'create', team_id: null,
          proposed_project_name: '新项目', rationale: '这是一个新目标，我新建项目并组建新团队承接。', confidence: 0.7,
          requires_user_confirm: true, alternatives: [], project_brief: { name: '新项目', description: ctx.text },
        };
      return { proposal, assistantText: null, traces: [], degradeReason: null, attempts: 1 as const };
    },
  };
  return capture;
}

test('migration 015 enforces one active handoff per conversation and per project, plus Leader-bubble dedup', async () => {
  const indexes = (await f.db.query(
    "SELECT indexname,indexdef FROM pg_indexes WHERE schemaname=$1 AND tablename IN ('conversation_handoffs','conversation_messages','conversation_attachments')",
    [f.db.schema],
  )).rows;
  const byName = new Map(indexes.map(row => [String(row.indexname), String(row.indexdef)]));
  // Single active handoff per conversation / per project are partial unique indexes, not just conventions.
  expect(byName.get('conversation_handoffs_one_active')).toContain("UNIQUE INDEX");
  expect(byName.get('conversation_handoffs_one_active')).toContain("state = 'active'");
  expect(byName.get('conversation_handoffs_one_active_project')).toContain('project_id');
  expect(byName.get('conversation_handoffs_one_active_project')).toContain("state = 'active'");
  expect(byName.get('conversation_handoffs_idle_due')).toContain('idle_timeout_at');
  expect(byName.get('conversation_messages_leader_attempt_unique')).toContain('source_attempt_id');
  expect(byName.get('conversation_messages_superagent_ctx')).toContain('handoff_id IS NULL');
  expect(byName.get('conversation_attachments_conv')).toContain('conversation_id');

  const conversationA = await conversationOf();
  const conversationB = await conversationOf();
  type HandoffSeed = { state?: string; mode?: string; idle?: string | null; endedReason?: string | null };
  const insertHandoff = (id: string, conversationId: string, projectId: string, seed: HandoffSeed = {}) =>
    f.db.query(
      `INSERT INTO conversation_handoffs(tenant_id,id,conversation_id,project_id,team_id,leader_member_id,mode,state,handoff_summary,idle_timeout_at,ended_reason,created_by)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'summary',$9,$10,'user')`,
      [tenant, id, conversationId, projectId, f.team.teamId, f.team.leaderId, seed.mode ?? 'planning', seed.state ?? 'active', seed.idle ?? null, seed.endedReason ?? null],
    );
  await insertHandoff('handoff-a1', conversationA, f.projectId);
  await expect(insertHandoff('handoff-a2', conversationA, 'another-project')).rejects.toMatchObject({ code: '23505' });
  await expect(insertHandoff('handoff-b1', conversationB, f.projectId)).rejects.toMatchObject({ code: '23505' });
  await insertHandoff('handoff-b2', conversationB, 'another-project');
  // An ended row never collides: the partial index only covers `state = 'active'`.
  await insertHandoff('handoff-a3', conversationA, f.projectId, { state: 'ended', endedReason: 'user_exit' });
  // The narrow domains from 015 reject anything outside the documented state machine.
  await expect(insertHandoff('handoff-a4', conversationA, 'third-project', { mode: 'idle_chat' })).rejects.toMatchObject({ code: '23514' });
  await expect(insertHandoff('handoff-a5', conversationA, 'fourth-project', { endedReason: 'gave_up' })).rejects.toMatchObject({ code: '23514' });

  // One Leader bubble per attempt: a redelivered settlement can never duplicate the reply.
  const commandId = `cmd-${randomUUID()}`;
  await f.db.query(
    "INSERT INTO conversation_commands(tenant_id,id,conversation_id,actor_id,idempotency_key,payload_digest,status) VALUES($1,$2,$3,'user',$4,'digest','confirmed')",
    [tenant, commandId, conversationA, `cmd-key-${randomUUID()}`],
  );
  const insertLeaderBubble = (id: string, seq: number, attemptId: string) => f.db.query(
    `INSERT INTO conversation_messages(tenant_id,id,conversation_id,seq,role,content,client_message_id,command_id,idempotency_key,payload_digest,handoff_id,speaker_member_id,source_attempt_id,metadata)
     VALUES($1,$2,$3,$4,'leader','规划好了',$5,$6,$5,'digest','handoff-a1',$7,$8,'{}')`,
    [tenant, id, conversationA, seq, `client-${id}`, commandId, f.team.leaderId, attemptId],
  );
  await insertLeaderBubble('msg-l1', 1, 'attempt-1');
  await expect(insertLeaderBubble('msg-l2', 2, 'attempt-1')).rejects.toMatchObject({ code: '23505' });
  await insertLeaderBubble('msg-l3', 3, 'attempt-2');
});

test('option C: a revision supersedes the pending proposal, and only the confirmation provisions the project + planning handoff', async () => {
  const conversationId = await conversationOf();
  const first = await say(conversationId, '请帮我分析这批实验，给我复现实验报告');
  expect(first).toMatchObject({ routed_to: 'superagent', handoff_id: null });
  const proposal1 = await latestDecision(conversationId);
  // Option C: the proposal is the entire outcome; nothing is provisioned before the user confirms.
  expect(proposal1).toMatchObject({ decision: 'new_project', status: 'proposed', project_id: null, requires_user_confirm: true, command_id: null });
  expect(await projectCount()).toBe(1);
  expect((await f.db.query('SELECT applied_at FROM decisions WHERE tenant_id=$1 AND id=$2', [tenant, String(proposal1.id)])).rows[0]?.applied_at).toBeNull();

  const bytes = new TextEncoder().encode('group,value\ncontrol,42\n');
  const attachment = await stageAttachment(conversationId, '实验数据.csv', bytes);
  expect(attachment.state).toBe('staged');

  const second = await say(conversationId, '新的项目：自动化实验复现流水线', f.actor, [attachment.id]);
  expect(second).toMatchObject({ routed_to: 'superagent', handoff_id: null });
  const proposal2 = await latestDecision(conversationId);
  expect(proposal2).toMatchObject({ decision: 'new_project', status: 'proposed', project_id: null });
  expect(String(proposal2.id)).not.toBe(String(proposal1.id));
  // Natural-language revision: the older proposal is superseded with a pointer and an SSE event.
  expect((await f.db.query('SELECT status,superseded_by FROM decisions WHERE tenant_id=$1 AND id=$2', [tenant, String(proposal1.id)])).rows[0]).toEqual({ status: 'superseded', superseded_by: String(proposal2.id) });
  expect(await conversationEventKinds(conversationId)).toContain('decision.updated');
  expect(await projectCount()).toBe(1);

  const confirmed = await confirmDecision(service, f.actor, String(proposal2.id), 'confirm-1', { projectName: '实验复现基线' });
  expect(confirmed.idempotent_replay).toBe(false);
  expect(confirmed.decision).toMatchObject({ status: 'accepted', confirm_key: 'confirm-1', project_id: confirmed.project_id });
  expect(confirmed.plane_project_id).toBeNull();
  // A fresh project always starts in `planning`: no idle clock while the user reviews the DAG.
  expect(confirmed.handoff).toMatchObject({ mode: 'planning', state: 'active', idle_timeout_at: null, decision_id: String(proposal2.id) });
  expect(confirmed.handoff.last_activity_at).toEqual(expect.any(String));

  const project = (await f.db.query('SELECT data,team_id,plane_project_id FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, confirmed.project_id])).rows[0]!;
  expect(project.data).toMatchObject({ name: '实验复现基线', workspace_mode: 'sandbox_v1' });
  expect(project.plane_project_id).toBeNull();
  expect((await f.db.query('SELECT mode FROM policy_projections WHERE tenant_id=$1 AND scope=$2', [tenant, confirmed.project_id])).rows[0]?.mode).toBe('request_approval');
  const projectTeam = (await f.db.query('SELECT lifecycle,leader_id FROM teams WHERE tenant_id=$1 AND id=$2', [tenant, String(project.team_id)])).rows[0]!;
  expect(projectTeam.lifecycle).toBe('active');
  // The handoff is addressed to that team's fixed Leader, which is who renders the bubbles.
  expect(confirmed.handoff.leader_member_id).toBe(String(projectTeam.leader_id));
  expect(confirmed.handoff.team_id).toBe(String(project.team_id));
  const workers = (await f.db.query(
    `SELECT count(*)::int AS n FROM members m JOIN member_profiles mp ON mp.tenant_id=m.tenant_id AND mp.member_id=m.id
     WHERE m.tenant_id=$1 AND m.team_id=$2 AND m.role='member' AND m.lifecycle='active' AND mp.is_blank_slate`,
    [tenant, String(project.team_id)],
  )).rows[0]!;
  expect(Number(workers.n)).toBeGreaterThanOrEqual(3);

  // VFS: `rev-1` holds PROJECT_BRIEF.md, and the uploaded attachment is materialized under inputs/.
  const manifest = await service.vfs.readManifest(tenant, confirmed.project_id);
  expect(manifest).not.toBeNull();
  expect(Object.keys(manifest!.revisions['1']!.files)).toContain('PROJECT_BRIEF.md');
  expect(await readFile(join(service.vfs.revisionPath(tenant, confirmed.project_id, 1), 'PROJECT_BRIEF.md'), 'utf8')).toContain('实验复现基线');
  const currentRevision = manifest!.current_revision;
  expect(Object.keys(manifest!.revisions[String(currentRevision)]!.files)).toContain('inputs/实验数据.csv');
  expect(Buffer.from(await readFile(join(service.vfs.revisionPath(tenant, confirmed.project_id, currentRevision), 'inputs', '实验数据.csv'))).equals(Buffer.from(bytes))).toBe(true);
  const attachmentRow = (await f.db.query('SELECT state,project_id,decision_id,materialized_at FROM conversation_attachments WHERE tenant_id=$1 AND id=$2', [tenant, attachment.id])).rows[0]!;
  expect(attachmentRow).toMatchObject({ state: 'materialized', project_id: confirmed.project_id, decision_id: String(proposal2.id) });
  expect(attachmentRow.materialized_at).toBeInstanceOf(Date);
  expect((await f.db.query("SELECT 1 FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind='project_context_ready' AND data->>'handoff_id'=$3", [tenant, confirmed.project_id, confirmed.handoff.id])).rowCount).toBe(1);

  // The system divider + SSE events landed, and the Leader wake carries the brief and the handoff tag.
  const started = (await f.db.query("SELECT content,metadata FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='system' AND metadata->>'kind'='handoff_started'", [tenant, conversationId])).rows[0]!;
  expect(String(started.content)).toContain('已转接至');
  expect(String(started.content)).toContain('Superagent 已休眠');
  expect(started.metadata).toMatchObject({ handoff_id: confirmed.handoff.id, mode: 'planning', project_id: confirmed.project_id });
  expect(await conversationEventKinds(conversationId)).toEqual(expect.arrayContaining(['decision.recorded', 'decision.updated', 'handoff.started']));
  const wake = (await f.db.query("SELECT payload FROM mailbox WHERE tenant_id=$1 AND project_id=$2 AND payload->>'handoff_id'=$3 ORDER BY seq ASC LIMIT 1", [tenant, confirmed.project_id, confirmed.handoff.id])).rows[0]!;
  const wakeText = String((wake.payload as { text?: unknown }).text ?? '');
  expect(wakeText).toContain('PROJECT_BRIEF.md');
  expect(wakeText).toContain('实验数据.csv');

  // The confirm is idempotent: same key, same project, still exactly one handoff.
  const replay = await confirmDecision(service, f.actor, String(proposal2.id), 'confirm-1', { projectName: '实验复现基线' });
  expect(replay).toMatchObject({ idempotent_replay: true, project_id: confirmed.project_id });
  expect(replay.handoff.id).toBe(confirmed.handoff.id);
  expect(await projectCount()).toBe(2);
});

test('isolation and return: only handoff-woken Leader turns flow back, and a plan confirmation hands the floor to the Superagent', async () => {
  const conversationId = await conversationOf();
  await say(conversationId, '请帮我分析这批实验，给我复现实验报告');
  const proposal = await latestDecision(conversationId);
  const confirmed = await confirmDecision(service, f.actor, String(proposal.id), 'confirm-iso', { projectName: '实验复现基线' });
  const handoffId = confirmed.handoff.id;
  const projectId = confirmed.project_id;

  // 1. A user turn during the handoff is tagged, forwarded into the mailbox, and never wakes the Superagent.
  const decisionsBefore = await decisionCount(conversationId);
  const during = await say(conversationId, '请把第一步拆得更细一些，先给我看数据口径');
  expect(during).toMatchObject({ routed_to: 'leader', handoff_id: handoffId });
  expect(await decisionCount(conversationId)).toBe(decisionsBefore);
  const forwarded = (await f.db.query(
    "SELECT id,payload FROM mailbox WHERE tenant_id=$1 AND project_id=$2 AND payload->>'handoff_id'=$3 AND payload->>'text'=$4",
    [tenant, projectId, handoffId, '请把第一步拆得更细一些，先给我看数据口径'],
  )).rows[0]!;
  expect(forwarded).toBeTruthy();
  const forwardedMailboxId = String(forwarded.id);
  expect((await f.db.query('SELECT role,handoff_id,project_ref FROM conversation_messages WHERE tenant_id=$1 AND id=$2', [tenant, during.message_id])).rows[0]).toMatchObject({ role: 'user', handoff_id: handoffId, project_ref: projectId });
  const outboxKinds = (await f.db.query("SELECT kind FROM outbox WHERE tenant_id=$1 AND payload->>'message_id'=$2 ORDER BY kind", [tenant, during.message_id])).rows.map(row => String(row.kind));
  expect(outboxKinds).toEqual(['ForwardLeaderMessage']);
  expect(outboxKinds).not.toContain('ConversationDecision');

  // 2. Origin isolation: an attempt woken by a project-page side chat must not touch this timeline.
  const messagesBefore = await timelineCount(conversationId);
  const laneBefore = (await f.db.query('SELECT last_activity_at,idle_timeout_at,revision FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2', [tenant, handoffId])).rows[0]!;
  const dockMailbox = await insertMailbox(projectId, { command_id: 'dock-1', kind: 'Message', text: '项目页旁的侧边对话，不属于本次转接' });
  const dockAttempt = await leaderAttempt(projectId, confirmed.handoff.leader_member_id);
  await onLeaderAttemptSettled(service, tenant, projectId, dockAttempt.attemptId, [dockMailbox], { status: 'applied' });
  expect(await timelineCount(conversationId)).toBe(messagesBefore);
  expect(await leaderBubbleCount(conversationId)).toBe(0);
  expect((await f.db.query('SELECT last_activity_at,idle_timeout_at,revision FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2', [tenant, handoffId])).rows[0]).toEqual(laneBefore);

  // 3. A turn woken by *this* handoff's mailbox does flow back, exactly once, with the plan card data.
  const planAttempt = await leaderAttempt(projectId, confirmed.handoff.leader_member_id);
  await workerEvent(planAttempt.attemptId, 1, 'leader.replied', { message: '我先按数据口径拆成三步。', mode: 'plan', questions: [], suggested_defaults: '按推荐默认口径直接规划' });
  await f.command({ kind: 'RevisePlan', payload: { workitems: [
    { ...fixtureWork, id: 'w1', title: '梳理实验数据口径' },
    { ...fixtureWork, id: 'w2', title: '复现实验脚本', dependencies: ['w1'] },
  ] } }, projectId);
  await projectEvent(projectId, 'plan.recorded', { source_attempt_id: planAttempt.attemptId, plan_revision: 2, workitem_count: 2, planned_workitem_count: 2, rationale: '先统一口径再复现', workitems: [{ id: 'w1', title: '梳理实验数据口径' }, { id: 'w2', title: '复现实验脚本' }] });
  await onLeaderAttemptSettled(service, tenant, projectId, planAttempt.attemptId, [forwardedMailboxId], { status: 'applied' });
  const bubbles = (await f.db.query("SELECT * FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='leader'", [tenant, conversationId])).rows;
  expect(bubbles).toHaveLength(1);
  expect(bubbles[0]).toMatchObject({ handoff_id: handoffId, speaker_member_id: confirmed.handoff.leader_member_id, source_attempt_id: planAttempt.attemptId });
  const metadata = bubbles[0]!.metadata as { kind: string; awaiting_plan_confirmation: boolean; reply_mode: string; plan: { workitem_count: number; workitems: { id: string; title: string }[] } };
  expect(metadata.kind).toBe('leader_reply');
  expect(String(bubbles[0]!.content)).toBe('我先按数据口径拆成三步。');
  expect(metadata.awaiting_plan_confirmation).toBe(true);
  expect(metadata.plan.workitem_count).toBe(2);
  expect(metadata.plan.workitems.map(item => item.id)).toEqual(['w1', 'w2']);
  // Re-settling the same attempt (outbox redelivery / retry) is strictly idempotent.
  await onLeaderAttemptSettled(service, tenant, projectId, planAttempt.attemptId, [forwardedMailboxId], { status: 'applied' });
  expect(await leaderBubbleCount(conversationId)).toBe(1);

  // 4. Confirming the plan from the project page ends the handoff and writes the Chinese divider.
  const confirmedPlan = await confirmProjectPlan(service, f.actor, projectId, 'plan-confirm-1');
  expect(confirmedPlan.workitem_count).toBe(2);
  const ended = (await f.db.query('SELECT state,ended_at,ended_reason FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2', [tenant, handoffId])).rows[0]!;
  expect(ended).toMatchObject({ state: 'ended', ended_reason: 'plan_confirmed' });
  expect(ended.ended_at).toBeInstanceOf(Date);
  expect(await getActiveHandoff(f.db, tenant, conversationId)).toBeNull();
  const notice = (await f.db.query("SELECT content FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='system' AND metadata->>'kind'='handoff_ended'", [tenant, conversationId])).rows[0]!;
  expect(String(notice.content)).toContain('项目规划已确认并启动执行');
  expect(String(notice.content)).toContain('后续消息将继续发给 Superagent');
  expect((await f.db.query("SELECT 1 FROM conversation_events WHERE tenant_id=$1 AND conversation_id=$2 AND kind='handoff.ended'", [tenant, conversationId])).rowCount).toBe(1);

  // 5. Context isolation after returning: the next Superagent turn sees ZERO Leader-phase messages.
  const capture = capturingRunner();
  const piService = new HarnessService({ db: f.db, pm: f.pm, tools: f.tools, objects: f.objects, superagent: { engine: 'pi', runner: capture.runner } });
  const after = await appendMessage(f.db, f.actor, conversationId, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text: '继续实验复现基线，补一份结论摘要', projectRef: null });
  expect(after).toMatchObject({ routed_to: 'superagent', handoff_id: null });
  await settle(piService, 'handoff-context');
  const captured = capture.last;
  expect(captured).not.toBeNull();
  const history = captured!.recentMessages;
  expect(history.length).toBeGreaterThan(0);
  expect(history.every(message => message.role === 'user' || message.role === 'superagent')).toBe(true);
  const texts = history.map(message => message.content);
  expect(texts.some(text => text.includes('请把第一步拆得更细一些'))).toBe(false);
  expect(texts.some(text => text.includes('我先按数据口径拆成三步'))).toBe(false);
  expect(texts.some(text => text.includes('项目规划已确认并启动执行'))).toBe(false);
  expect(texts.some(text => text.includes('继续实验复现基线'))).toBe(true);
});

test('in-progress follow-up: summary-only wake, single-project exclusivity, steering receipts, idle timeout on both paths, exit and project closure', async () => {
  // A running project: one business workitem, already plan-confirmed.
  await f.command({ kind: 'RevisePlan', payload: { workitems: [{ ...fixtureWork }], plan_confirmed_revision: 1 } });
  const teamRow = (await f.db.query('SELECT team_id FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, f.projectId])).rows[0]!;
  const leaderRow = (await f.db.query('SELECT leader_id FROM teams WHERE tenant_id=$1 AND id=$2', [tenant, String(teamRow.team_id)])).rows[0]!;
  const projectId = f.projectId;
  const leaderId = String(leaderRow.leader_id);

  const conversationId = await conversationOf();
  await say(conversationId, '继续上次那个实验复现项目，补充对照组');
  const proposal = await latestDecision(conversationId);
  expect(proposal).toMatchObject({ decision: 'attach_to_existing', status: 'proposed', project_id: projectId, requires_user_confirm: true });
  const superagentHistory = (await f.db.query("SELECT content FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='superagent'", [tenant, conversationId])).rows.map(row => String(row.content));
  expect(superagentHistory.length).toBeGreaterThan(0);

  const confirmed = await confirmDecision(service, f.actor, String(proposal.id), 'confirm-inprogress');
  expect(confirmed.handoff).toMatchObject({ mode: 'in_progress_followup', state: 'active', project_id: projectId });
  const idleAt = new Date(String(confirmed.handoff.idle_timeout_at)).getTime();
  expect(idleAt - Date.now()).toBeGreaterThan(HANDOFF_IDLE_TIMEOUT_MS - 60_000);
  expect(idleAt - Date.now()).toBeLessThanOrEqual(HANDOFF_IDLE_TIMEOUT_MS + 60_000);
  // Only this turn's summary crosses over — never the Superagent chat history.
  const wake = (await f.db.query("SELECT payload FROM mailbox WHERE tenant_id=$1 AND project_id=$2 AND payload->>'handoff_id'=$3 ORDER BY seq DESC LIMIT 1", [tenant, projectId, confirmed.handoff.id])).rows[0]!;
  const wakePayload = wake.payload as { text: string; handoff_id: string };
  expect(wakePayload.text).toBe(String(proposal.handoff_summary));
  expect(Object.keys(wakePayload).sort()).toEqual(['command_id', 'handoff_id', 'kind', 'text']);
  for (const reply of superagentHistory) expect(wakePayload.text).not.toContain(reply.split('\n')[0]!);

  // Single active handoff per project: the same user taking the project over in another conversation
  // closes the first conversation's handoff with a visible reason.
  const secondConversation = await conversationOf();
  await say(secondConversation, '继续上次那个实验复现项目，调整验收标准');
  const secondProposal = await latestDecision(secondConversation);
  const second = await confirmDecision(service, f.actor, String(secondProposal.id), 'confirm-inprogress-2');
  expect(second.handoff.mode).toBe('in_progress_followup');
  expect((await f.db.query('SELECT state,ended_reason FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2', [tenant, confirmed.handoff.id])).rows[0]).toMatchObject({ state: 'ended', ended_reason: 'superseded_handoff' });
  const supersededNotice = (await f.db.query("SELECT content FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='system' AND metadata->>'kind'='handoff_ended' AND metadata->>'reason'='superseded_handoff'", [tenant, conversationId])).rows[0]!;
  expect(String(supersededNotice.content)).toContain('你已在另一对话中接管了该项目的对接');
  expect((await f.db.query("SELECT 1 FROM conversation_events WHERE tenant_id=$1 AND conversation_id=$2 AND kind='handoff.ended'", [tenant, conversationId])).rowCount).toBe(1);

  // A different user is refused instead of silently stealing the thread.
  const other: Actor = { tenant, id: 'other-user', role: 'user', projects: ['*'], canApprove: true };
  const otherConversation = await conversationOf(other, '其他用户会话');
  await say(otherConversation, '继续上次那个实验复现项目，改一下数据集', other);
  const otherProposal = await latestDecision(otherConversation);
  await expect(confirmDecision(service, other, String(otherProposal.id), 'confirm-other')).rejects.toThrow('project_handoff_busy');
  expect((await f.db.query('SELECT state FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2', [tenant, second.handoff.id])).rows[0]?.state).toBe('active');

  // Origin isolation on the live follow-up: a project-page attempt never refreshes the idle clock.
  const activeId = second.handoff.id;
  const laneBefore = (await f.db.query('SELECT idle_timeout_at,revision FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2', [tenant, activeId])).rows[0]!;
  const messagesBefore = await timelineCount(secondConversation);
  const dockMailbox = await insertMailbox(projectId, { command_id: 'dock-2', kind: 'Message', text: '项目页旁路对话' });
  const dockAttempt = await leaderAttempt(projectId, leaderId);
  await onLeaderAttemptSettled(service, tenant, projectId, dockAttempt.attemptId, [dockMailbox], { status: 'applied' });
  expect(await timelineCount(secondConversation)).toBe(messagesBefore);
  expect((await f.db.query('SELECT idle_timeout_at,revision FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2', [tenant, activeId])).rows[0]).toEqual(laneBefore);

  // Steering receipts: direct_worker + broadcast_team_notice flow back as a structured Leader bubble.
  await f.db.query(
    "INSERT INTO bindings(tenant_id,id,generation,member_id,project_id,workitem_id,work_revision,role,state,actor_id,correlation_id) VALUES($1,$2,1,$3,$4,'work',1,'member','active','test','test')",
    [tenant, `mbind-${randomUUID()}`, f.team.memberId, projectId],
  );
  const turn = await say(secondConversation, '把结论口径统一成中文');
  expect(turn).toMatchObject({ routed_to: 'leader', handoff_id: activeId });
  const turnMailbox = (await f.db.query("SELECT id FROM mailbox WHERE tenant_id=$1 AND project_id=$2 AND payload->>'handoff_id'=$3 AND payload->>'text'=$4", [tenant, projectId, activeId, '把结论口径统一成中文'])).rows[0]!;
  const steerAttempt = await leaderAttempt(projectId, leaderId);
  await workerEvent(steerAttempt.attemptId, 1, 'worker_directive.issued', { workitem_id: 'work', instruction: '把数据口径统一为 2026 口径并重跑对照', reason: '用户要求口径一致' });
  await workerEvent(steerAttempt.attemptId, 2, 'team_broadcast.published', { notice: '全体注意：交付物统一使用中文术语表', scope_summary: '全部在途成员' });
  await projectEvent(projectId, 'leader_plan_applied', { attempt_id: steerAttempt.attemptId, broadcast_id: 'broadcast-1', steered_attempts: 2, reopened_workitems: 1 });
  // Age the idle clock first so "refreshed" is a measurable, not a same-millisecond, change.
  await f.db.query("UPDATE conversation_handoffs SET last_activity_at=clock_timestamp()-interval '5 minutes', idle_timeout_at=clock_timestamp()+interval '1 minute', revision=revision+1 WHERE tenant_id=$1 AND id=$2", [tenant, activeId]);
  const agedLane = (await f.db.query('SELECT last_activity_at,idle_timeout_at,revision FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2', [tenant, activeId])).rows[0]!;
  await onLeaderAttemptSettled(service, tenant, projectId, steerAttempt.attemptId, [String(turnMailbox.id)], { status: 'applied' });
  const leaderRows = (await f.db.query("SELECT content,metadata,source_attempt_id FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='leader'", [tenant, secondConversation])).rows;
  expect(leaderRows).toHaveLength(1);
  expect(leaderRows[0]).toMatchObject({ source_attempt_id: steerAttempt.attemptId });
  const steerMeta = leaderRows[0]!.metadata as {
    kind: string;
    directives: { workitem_id: string; workitem_title: string; worker_member_id: string | null; worker_name: string | null; instruction: string }[];
    broadcast: { notice: string; scope_summary: string; broadcast_id: string | null; steered_count: number; reopened_count: number } | null;
  };
  expect(steerMeta.kind).toBe('leader_reply');
  expect(steerMeta.directives).toHaveLength(1);
  expect(steerMeta.directives[0]).toMatchObject({
    workitem_id: 'work', workitem_title: 'Test work', worker_member_id: String(f.team.memberId), worker_name: expect.any(String),
    instruction: expect.stringContaining('2026 口径'),
  });
  expect(steerMeta.broadcast).toMatchObject({ notice: '全体注意：交付物统一使用中文术语表', broadcast_id: 'broadcast-1', steered_count: 2, reopened_count: 1 });
  expect(String(leaderRows[0]!.content)).toContain('已向');
  const refreshedLane = (await f.db.query('SELECT last_activity_at,idle_timeout_at,revision FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2', [tenant, activeId])).rows[0]!;
  // The 10 minute clock restarts when the Leader *finishes* answering, never deducting its thinking time.
  expect(new Date(String(refreshedLane.idle_timeout_at)).getTime() - Date.now()).toBeGreaterThan(HANDOFF_IDLE_TIMEOUT_MS - 60_000);
  expect(new Date(String(refreshedLane.last_activity_at)).getTime()).toBeGreaterThan(new Date(String(agedLane.last_activity_at)).getTime());
  expect(Number(refreshedLane.revision)).toBeGreaterThan(Number(agedLane.revision));
  expect((await f.db.query("SELECT 1 FROM conversation_events WHERE tenant_id=$1 AND conversation_id=$2 AND kind='handoff.updated'", [tenant, secondConversation])).rowCount).toBeGreaterThanOrEqual(1);

  // Background sweep protection #1: a due handoff is skipped while a writable Leader attempt runs.
  await f.db.query("UPDATE conversation_handoffs SET idle_timeout_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND id=$2", [tenant, activeId]);
  const running = await leaderAttempt(projectId, leaderId, { writable: true });
  const future = new Date(Date.now() + 60_000);
  expect(await sweepExpiredHandoffs(f.db, future)).toBe(0);
  expect((await f.db.query('SELECT state FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2', [tenant, activeId])).rows[0]?.state).toBe('active');
  // Once nothing is writing any more, the same sweep closes it as an idle timeout.
  await f.db.query("UPDATE attempts SET writable=false, phase='succeeded', revision=revision+1 WHERE tenant_id=$1 AND id=$2", [tenant, running.attemptId]);
  expect(await sweepExpiredHandoffs(f.db, future)).toBe(1);
  expect((await f.db.query('SELECT state,ended_reason FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2', [tenant, activeId])).rows[0]).toMatchObject({ state: 'ended', ended_reason: 'idle_timeout' });
  const timeoutNotice = (await f.db.query("SELECT content FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='system' AND metadata->>'kind'='handoff_ended' AND metadata->>'reason'='idle_timeout'", [tenant, secondConversation])).rows[0]!;
  expect(String(timeoutNotice.content)).toContain('10 分钟内未收到新消息');
  expect(String(timeoutNotice.content)).toContain('自动结束');

  // Background sweep protection #2: the atomic `appendMessage` boundary settles the timeout itself.
  const thirdConversation = await conversationOf();
  await say(thirdConversation, '继续上次那个实验复现项目，补充一组消融实验');
  const thirdProposal = await latestDecision(thirdConversation);
  const third = await confirmDecision(service, f.actor, String(thirdProposal.id), 'confirm-boundary');
  expect(third.handoff.mode).toBe('in_progress_followup');
  await f.db.query("UPDATE conversation_handoffs SET last_activity_at=clock_timestamp()-interval '11 minutes', idle_timeout_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND id=$2", [tenant, third.handoff.id]);
  // The background sweep has NOT run: the message lands at 10m01s and must still route to the Superagent.
  const arriving = await appendMessage(f.db, f.actor, thirdConversation, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text: '时间刚好卡在 10 分 01 秒的新消息', projectRef: null });
  expect(arriving).toMatchObject({ routed_to: 'superagent', handoff_id: null });
  expect((await f.db.query('SELECT state,ended_reason FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2', [tenant, third.handoff.id])).rows[0]).toMatchObject({ state: 'ended', ended_reason: 'idle_timeout' });
  const tail = (await f.db.query('SELECT role,seq,handoff_id,metadata FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY seq DESC LIMIT 2', [tenant, thirdConversation])).rows;
  expect(tail.map(row => String(row.role))).toEqual(['user', 'system']);
  expect(tail[1]).toMatchObject({ role: 'system', handoff_id: null });
  expect((tail[1]!.metadata as { kind: string; reason: string })).toMatchObject({ kind: 'handoff_ended', reason: 'idle_timeout' });
  expect(Number(tail[1]!.seq)).toBeLessThan(Number(tail[0]!.seq));
  expect((await f.db.query("SELECT kind FROM outbox WHERE tenant_id=$1 AND payload->>'message_id'=$2", [tenant, arriving.message_id])).rows.map(row => String(row.kind))).toEqual(['ConversationDecision']);

  // Explicit user exit returns the floor immediately and is idempotent.
  const fourthConversation = await conversationOf();
  await say(fourthConversation, '继续上次那个实验复现项目，换个角度再补一版');
  const fourthProposal = await latestDecision(fourthConversation);
  const fourth = await confirmDecision(service, f.actor, String(fourthProposal.id), 'confirm-exit');
  const exited = await exitConversationHandoff(service, f.actor, fourthConversation, 'exit-1');
  expect(exited.exited).toBe(true);
  expect(exited.handoff).toMatchObject({ id: fourth.handoff.id, state: 'ended', ended_reason: 'user_exit' });
  expect(String((await f.db.query("SELECT content FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='system' AND metadata->>'kind'='handoff_ended' AND metadata->>'reason'='user_exit'", [tenant, fourthConversation])).rows[0]?.content)).toContain('已退出与');
  const replay = await exitConversationHandoff(service, f.actor, fourthConversation, 'exit-1');
  expect(replay).toMatchObject({ exited: false, handoff: { id: fourth.handoff.id, ended_reason: 'user_exit' } });
  await expect(exitConversationHandoff(service, f.actor, conversationId, 'exit-2')).rejects.toThrow('handoff_not_active');

  // A project (or its team) leaving `active` closes the handoff with `project_closed`.
  const fifthConversation = await conversationOf();
  await say(fifthConversation, '继续上次那个实验复现项目，准备验收');
  const fifthProposal = await latestDecision(fifthConversation);
  const fifth = await confirmDecision(service, f.actor, String(fifthProposal.id), 'confirm-closed');
  expect(fifth.handoff.state).toBe('active');
  await f.plan([{ ...fixtureWork, state: 'done', accepted: true }]);
  await quiesceLeaderLane();
  const accepted = await f.command({ kind: 'AcceptProject', payload: { evidence: ['acceptance-review:fixture'] } });
  expect(String(accepted.status)).toBe('confirmed');
  expect((await f.db.query('SELECT state,ended_reason FROM conversation_handoffs WHERE tenant_id=$1 AND id=$2', [tenant, fifth.handoff.id])).rows[0]).toMatchObject({ state: 'ended', ended_reason: 'project_closed' });
  expect(String((await f.db.query("SELECT content FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='system' AND metadata->>'kind'='handoff_ended' AND metadata->>'reason'='project_closed'", [tenant, fifthConversation])).rows[0]?.content)).toContain('该项目已结束或所属团队已归档');
});
test('a Leader turn persists its thinking tail and Chinese tool trace, excluding reply_user', async () => {
  const conversationId = await conversationOf();
  await say(conversationId, '请帮我分析这批实验，给我复现实验报告');
  const proposal = await latestDecision(conversationId);
  const confirmed = await confirmDecision(service, f.actor, String(proposal.id), 'confirm-trace', { projectName: '过程轨迹基线' });
  expect(confirmed.handoff).toMatchObject({ mode: 'planning', state: 'active' });

  // A user turn during the handoff is forwarded into the mailbox with this handoff's id.
  const during = await say(conversationId, '先读一下项目简报再回答我');
  expect(during).toMatchObject({ routed_to: 'leader', handoff_id: confirmed.handoff.id });
  const forwardedMailboxId = String((await f.db.query(
    "SELECT id FROM mailbox WHERE tenant_id=$1 AND project_id=$2 AND payload->>'handoff_id'=$3 AND payload->>'text'=$4",
    [tenant, confirmed.project_id, confirmed.handoff.id, '先读一下项目简报再回答我'],
  )).rows[0]!.id);

  const attempt = await leaderAttempt(confirmed.project_id, confirmed.handoff.leader_member_id);
  // The Leader's own trace: reasoning deltas, a real `read` tool call and the `reply_user` that renders the bubble.
  await workerEvent(attempt.attemptId, 1, 'assistant.thinking_delta', { delta: '先读 PROJECT_BRIEF.md 确认口径，' });
  await workerEvent(attempt.attemptId, 2, 'tool.started', { tool_call_id: 'call-read', tool: 'read' });
  await workerEvent(attempt.attemptId, 3, 'tool.finished', { tool_call_id: 'call-read', tool: 'read', outcome: 'ok', duration_ms: 12, summary: '读取 PROJECT_BRIEF.md' });
  await workerEvent(attempt.attemptId, 4, 'tool.started', { tool_call_id: 'call-reply', tool: 'reply_user' });
  await workerEvent(attempt.attemptId, 5, 'tool.finished', { tool_call_id: 'call-reply', tool: 'reply_user', outcome: 'accepted', duration_ms: 4 });
  await workerEvent(attempt.attemptId, 6, 'assistant.thinking_delta', { delta: '确认口径后组织答复。' });
  await workerEvent(attempt.attemptId, 7, 'leader.replied', { message: '我已读过项目简报，口径是 2026 实验基线。', mode: 'discussion' });
  await onLeaderAttemptSettled(service, tenant, confirmed.project_id, attempt.attemptId, [forwardedMailboxId], { status: 'applied' });

  const bubbles = (await f.db.query("SELECT content,metadata,source_attempt_id FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='leader'", [tenant, conversationId])).rows;
  expect(bubbles).toHaveLength(1);
  expect(bubbles[0]).toMatchObject({ source_attempt_id: attempt.attemptId });
  expect(String(bubbles[0]!.content)).toBe('我已读过项目简报，口径是 2026 实验基线。');
  const metadata = bubbles[0]!.metadata as {
    kind: string; process_steps: { id: string; tool: string; label: string; outcome: string; duration_ms: number; summary: string | null }[]; thinking_summary: string;
  };
  expect(metadata.kind).toBe('leader_reply');
  // `read` is persisted with its Chinese label; `reply_user` is excluded because the bubble already carries that text.
  expect(metadata.process_steps).toEqual([
    { id: 'call-read', tool: 'read', label: '读取文件', outcome: 'ok', duration_ms: 12, summary: '读取 PROJECT_BRIEF.md' },
  ]);
  expect(metadata.process_steps.map(step => step.tool)).not.toContain('reply_user');
  expect(metadata.thinking_summary).toContain('先读 PROJECT_BRIEF.md 确认口径');
  expect(metadata.thinking_summary).toContain('确认口径后组织答复');
  // A refresh renders from the row alone, so the trace must survive exactly as stored.
  const reloaded = (await f.db.query('SELECT metadata FROM conversation_messages WHERE tenant_id=$1 AND id=$2', [tenant, String((await f.db.query(
    "SELECT id FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='leader'", [tenant, conversationId],
  )).rows[0]!.id)])).rows[0]!.metadata as typeof metadata;
  expect(reloaded.process_steps).toEqual(metadata.process_steps);
  expect(reloaded.thinking_summary).toBe(metadata.thinking_summary);
});
test('a Leader thinking tail longer than 2000 characters is stored verbatim: spaces, newlines and the opening sentence', async () => {
  const conversationId = await conversationOf();
  await say(conversationId, '请帮我分析这批实验，给我复现实验报告');
  const proposal = await latestDecision(conversationId);
  const confirmed = await confirmDecision(service, f.actor, String(proposal.id), 'confirm-long-thinking', { projectName: '长推理基线' });
  expect(confirmed.handoff).toMatchObject({ mode: 'planning', state: 'active' });

  const during = await say(conversationId, '先说说你的判断依据');
  expect(during).toMatchObject({ routed_to: 'leader', handoff_id: confirmed.handoff.id });
  const forwardedMailboxId = String((await f.db.query(
    "SELECT id FROM mailbox WHERE tenant_id=$1 AND project_id=$2 AND payload->>'handoff_id'=$3 AND payload->>'text'=$4",
    [tenant, confirmed.project_id, confirmed.handoff.id, '先说说你的判断依据'],
  )).rows[0]!.id);

  // Opening sentence first (never truncated away), then many hundreds of characters of spaced/indented lines.
  const opening = '第一段：先读 PROJECT_BRIEF.md 确认口径，再核对交付物清单。\n  缩进第二行仍然保留行首空格。\n';
  const body = Array.from({ length: 80 }, (_item, index) =>
    `  第 ${String(index).padStart(2, '0')} 步：检查 inputs/ 下的样本 ${index}，确认列名与缺失值比例是否一致。\n`).join('');
  const thinking = opening + body.trimEnd();
  expect(thinking.length).toBeGreaterThan(2000);

  const attempt = await leaderAttempt(confirmed.project_id, confirmed.handoff.leader_member_id);
  // Two deltas, split mid-sentence: concatenation must not trim either side.
  await workerEvent(attempt.attemptId, 1, 'assistant.thinking_delta', { delta: thinking.slice(0, 1500) });
  await workerEvent(attempt.attemptId, 2, 'assistant.thinking_delta', { delta: thinking.slice(1500) });
  await workerEvent(attempt.attemptId, 3, 'leader.replied', { message: '依据见上，我按简报口径复核了一遍。', mode: 'discussion' });
  await onLeaderAttemptSettled(service, tenant, confirmed.project_id, attempt.attemptId, [forwardedMailboxId], { status: 'applied' });

  const bubble = (await f.db.query("SELECT metadata FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='leader'", [tenant, conversationId])).rows[0]!;
  const metadata = bubble.metadata as { kind: string; thinking_summary: string };
  expect(metadata.kind).toBe('leader_reply');
  // Byte-for-byte identical: no per-token trim, no truncation of the beginning, no 2000-character cap.
  expect(metadata.thinking_summary).toBe(thinking);
  expect(metadata.thinking_summary.startsWith('第一段：先读 PROJECT_BRIEF.md')).toBe(true);
  expect(metadata.thinking_summary).toContain('\n  缩进第二行仍然保留行首空格。');
  expect(metadata.thinking_summary.endsWith('确认列名与缺失值比例是否一致。')).toBe(true);
});
