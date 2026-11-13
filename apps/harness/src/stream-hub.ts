import { EventEmitter } from 'node:events';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PersonaStore, type Database } from '@harness/db';
import type { ContextManifest, ProjectProjection } from '@harness/contracts';
import { DomainError, redactPublicString } from '@harness/domain';
import { isReservedSystemWorkitem } from './leader/activation.js';
import { planAwaitsConfirmation } from './plan-gate.js';

export type DeliverableArtifactTier = 'report' | 'primary' | 'supporting' | 'input';

export function classifyDeliverableTier(input: {
  name: string;
  workitem_id: string | null;
  intent_id?: string | null;
}): DeliverableArtifactTier {
  const name = input.name.trim();
  const lower = name.toLowerCase();
  if (name === 'DELIVERY_REPORT.md' || (input.workitem_id === null && /(?:delivery[_-]?report|交付报告)/i.test(name))) {
    return 'report';
  }
  if (input.workitem_id === null && input.intent_id && !input.intent_id.startsWith('deliv-')) {
    return 'input';
  }
  const extMatch = lower.match(/\.([a-z0-9]+)$/);
  const ext = extMatch ? extMatch[1]! : '';
  const supportingExts = new Set([
    'py', 'sh', 'bash', 'zsh', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
    'json', 'jsonl', 'txt', 'log', 'html', 'htm', 'xml', 'yaml', 'yml', 'toml', 'ini', 'sql', 'out', 'tmp',
  ]);
  if (supportingExts.has(ext)) {
    return 'supporting';
  }
  const primaryDocExts = new Set(['md', 'markdown', 'pdf', 'docx', 'pptx', 'xlsx', 'csv']);
  if (primaryDocExts.has(ext)) {
    return /check[-_]?output/i.test(lower) ? 'supporting' : 'primary';
  }
  if (/(?:check[-_]?output|[-_]check\.|[-_]audit\.|^fetch\d|^proxy\d|^targets\.json)/i.test(lower)) {
    return 'supporting';
  }
  return 'primary';
}

export interface StreamWakeSignal {
  tenant: string;
  project_id: string;
  attempt_id: string;
}

/**
 * Low-latency pub/sub hub for live Agent (Leader + Worker) attempt streaming.
 * Combines in-process EventEmitter wakeups with PostgreSQL LISTEN/NOTIFY across processes,
 * while always reading committed `worker_events` rows in strict monotonic order.
 */
export class AttemptStreamHub {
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
        if (msg.channel !== 'harness_attempt_stream' || !msg.payload) return;
        try {
          const parsed = JSON.parse(msg.payload) as StreamWakeSignal;
          this.publishLocal(parsed);
        } catch {
          /* ignore malformed payload */
        }
      });
      client.on('error', () => {
        this.listeningClient = null;
      });
      await client.query('LISTEN harness_attempt_stream');
    } catch {
      this.listeningClient = null;
    }
  }

  async stop(): Promise<void> {
    this.closed = true;
    if (this.listeningClient) {
      try {
        await this.listeningClient.query('UNLISTEN harness_attempt_stream');
      } catch {
        /* ignore */
      }
      this.listeningClient.release();
      this.listeningClient = null;
    }
    this.emitter.removeAllListeners();
  }

  publishLocal(signal: StreamWakeSignal): void {
    this.emitter.emit('any', signal);
    this.emitter.emit(`project:${signal.tenant}:${signal.project_id}`, signal);
    this.emitter.emit(`attempt:${signal.tenant}:${signal.attempt_id}`, signal);
  }

  onAny(fn: (signal: StreamWakeSignal) => void): () => void {
    this.emitter.on('any', fn);
    return () => {
      this.emitter.off('any', fn);
    };
  }

  subscribeProject(tenant: string, projectId: string, fn: (signal: StreamWakeSignal) => void): () => void {
    const key = `project:${tenant}:${projectId}`;
    this.emitter.on(key, fn);
    return () => {
      this.emitter.off(key, fn);
    };
  }

  subscribeAttempt(tenant: string, attemptId: string, fn: (signal: StreamWakeSignal) => void): () => void {
    const key = `attempt:${tenant}:${attemptId}`;
    this.emitter.on(key, fn);
    return () => {
      this.emitter.off(key, fn);
    };
  }
}

export const defaultAttemptStreamHub = new AttemptStreamHub();

export interface SessionDeliverableRef {
  readonly asset_id: string;
  readonly name: string;
  readonly bytes: number;
  readonly version: number;
  readonly artifact_tier: DeliverableArtifactTier;
}

export type SessionBusinessStatus =
  | 'running'
  | 'awaiting_clarification'
  | 'awaiting_confirmation'
  | 'paused'
  | 'accepted'
  | 'rework_requested'
  | 'awaiting_review'
  | 'recovering'
  | 'failed'
  | 'completed';

export interface AgentSessionContext {
  readonly round_index: number;
  readonly total_rounds: number;
  readonly category_label: string;
  readonly display_title: string;
  readonly trigger_reason: string;
  readonly outcome_summary: string;
  readonly business_status: SessionBusinessStatus;
  readonly review_verdict: {
    readonly decision: string;
    readonly reason: string;
    readonly required_changes: readonly string[];
  } | null;
  readonly workitem_accepted: boolean;
  readonly workitem_state: string | null;
  readonly workitem_deliverables: readonly SessionDeliverableRef[];
  readonly distilled_skills: readonly { slug: string; name: string; action: string }[];
}

export interface AgentSessionSummary {
  readonly attempt_id: string;
  readonly project_id: string;
  readonly workitem_id: string;
  readonly workitem_title: string;
  readonly role: 'leader' | 'member';
  readonly role_intent: string;
  readonly phase: string;
  readonly writable: boolean;
  readonly member_id: string;
  readonly persona: {
    readonly display_name: string;
    readonly is_blank_slate: boolean;
    readonly bio: string;
    readonly specialty_tags: readonly string[];
    readonly loaded_skills: readonly { slug: string; name: string; description: string; category: string }[];
  };
  readonly session_context?: AgentSessionContext;
  readonly event_highwater: number;
  readonly created_at: string;
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
}

function clipText(raw: string, max = 96): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function parseLeaderMailboxTrigger(
  inputs: ContextManifest['mailbox_inputs'] | undefined,
  eventReasons: readonly string[],
  roundIndex: number,
): { category: string; title: string; reason: string } {
  const texts = (inputs ?? []).map(i => String(i.text ?? ''));
  for (let idx = texts.length - 1; idx >= 0; idx--) {
    const raw = texts[idx]!;
    if (raw.includes('WorkerFailureReported') || raw.includes('【Worker 子任务运行失败复盘报告】')) {
      let failedTitle = '';
      let rootCause = '';
      try {
        const parsed = JSON.parse(raw) as { workitem_title?: unknown; failure_report?: { root_cause?: unknown } };
        if (typeof parsed.workitem_title === 'string') failedTitle = parsed.workitem_title.trim();
        if (typeof parsed.failure_report?.root_cause === 'string') rootCause = parsed.failure_report.root_cause.trim();
      } catch {
        /* fallback regex below */
      }
      if (!failedTitle) {
        const m = /标题：([^）\n]+)/u.exec(raw);
        if (m?.[1]) failedTitle = m[1].trim();
      }
      const shortTitle = failedTitle ? clipText(failedTitle, 28) : '受阻工作项';
      return {
        category: '故障恢复',
        title: `处理「${shortTitle}」异常并恢复调度`,
        reason: rootCause
          ? `子任务「${failedTitle || shortTitle}」上报异常（${clipText(rootCause, 60)}），唤醒 Leader 裁决恢复方案`
          : `收到子任务「${failedTitle || shortTitle}」的失败复盘报告，唤醒 Leader 裁决重试、换人或修订后续计划`,
      };
    }
      if (raw.includes('【用户规划调整要求】') || raw.includes('"kind":"Message"')) {
      let feedback = '';
      try {
        const parsed = JSON.parse(raw) as { text?: unknown; kind?: unknown };
        if (typeof parsed.text === 'string') feedback = parsed.text;
      } catch {
        feedback = raw;
      }
      const isReplan = feedback.includes('【用户规划调整要求】');
      const stripped = feedback.replace(/^[\s\S]*?【用户规划调整要求】\s*/u, '').trim();
      return {
        category: isReplan ? '意见重排' : '需求沟通',
        title: isReplan ? `按修改意见更新规划（第 ${roundIndex} 轮）` : `响应用户沟通与规划校准（第 ${roundIndex} 轮）`,
        reason: stripped ? `收到你的消息：「${clipText(stripped, 72)}」` : '收到你的对话输入，进行统筹沟通与工作项校准',
      };
    }
  }

  if (eventReasons.includes('worker_failure_reported')) {
    return {
      category: '故障恢复',
      title: `子任务异常诊断与恢复调度（第 ${roundIndex} 轮）`,
      reason: '收到 Worker 失败复盘汇报，唤醒 Leader 裁决恢复策略与后续计划',
    };
  }
  if (roundIndex <= 1) {
    return {
      category: '立项规划',
      title: '首次纵览项目需求并拆解工作项',
      reason: '项目初始化完成，读取项目目标、初始参考附件与团队成员专长画像',
    };
  }
  if (eventReasons.includes('external_pm_change')) {
    return {
      category: '看板同步',
      title: `同步看板变更并校准计划（第 ${roundIndex} 轮）`,
      reason: '检测到项目工作项或依赖关系发生外部调整，重新对账执行计划',
    };
  }
  return {
    category: '阶段重排',
    title: `阶段进展复核与计划修订（第 ${roundIndex} 轮）`,
    reason: '结合前序工作项验收返工或阶段新发现，动态校准下游任务口径与依赖',
  };
}

export async function listProjectAgentSessions(db: Database, tenant: string, projectId: string): Promise<AgentSessionSummary[]> {
  const projRow = (await db.query('SELECT team_id, data FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0];
  if (!projRow) throw new DomainError('project_not_found');
  const projData = projRow.data as ProjectProjection;
  const businessItems = (projData.workitems ?? []).filter(
    w => !isReservedSystemWorkitem(w.id) && w.state !== 'cancelled' && w.state !== 'superseded',
  );
  const awaitingConfirm = planAwaitsConfirmation(projData) && businessItems.length > 0;
  const workitemById = new Map((projData.workitems ?? []).map(w => [w.id, w]));
  const workitemTitles = new Map((projData.workitems ?? []).map(w => [w.id, w.title]));
  workitemTitles.set('__leader_plan__', 'Leader 项目纵览与工作项规划');
  workitemTitles.set('__leader_deliver__', 'Leader 最终项目交付汇总');

  const personas = new PersonaStore(db);
  const teamPersonas = await personas.listTeamPersonas(tenant, String(projRow.team_id));
  const personaMap = new Map(teamPersonas.map(p => [p.member_id, p]));

  const [attemptRes, eventsRes, assetsRes, ledgerRes] = await Promise.all([
    db.query(
      `SELECT a.id AS attempt_id, a.phase, a.writable, a.event_highwater, a.created_at,
              b.workitem_id, b.role, b.member_id, m.data AS manifest_data
       FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       LEFT JOIN context_manifests m ON m.tenant_id=a.tenant_id AND m.id=a.context_manifest_ref
       WHERE a.tenant_id=$1 AND b.project_id=$2
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT 100`,
      [tenant, projectId],
    ),
    db
      .query(
        `SELECT seq, kind, data FROM project_events
         WHERE tenant_id=$1 AND project_id=$2
           AND kind IN (
             'leader_plan_attempt_created',
             'plan.recorded',
             'leader.replied',
             'leader_plan_applied',
             'leader_failure_recovery_applied',
             'leader_review',
             'worker_failure_reflection_completed',
             'project_delivery_published'
           )
         ORDER BY seq ASC`,
        [tenant, projectId],
      )
      .catch(() => ({ rows: [] })),
    db
      .query(
        `SELECT DISTINCT ON (COALESCE(i.asset_id, i.id))
                COALESCE(i.asset_id, i.id) AS asset_id,
                i.id AS intent_id,
                i.declared_name AS name,
                COALESCE(t.byte_length, i.declared_bytes) AS bytes,
                i.workitem_id,
                t.version
         FROM asset_intents i
         JOIN asset_transfers t ON t.tenant_id=i.tenant_id AND t.intent_id=i.id
         WHERE i.tenant_id=$1 AND i.project_id=$2
           AND t.state IN ('verified', 'registration_pending', 'registered')
         ORDER BY COALESCE(i.asset_id, i.id), t.version DESC`,
        [tenant, projectId],
      )
      .catch(() => ({ rows: [] })),
    db
      .query(
        `SELECT l.slug, COALESCE(s.name, l.slug) AS name, l.action, l.source_workitem_id, l.source_attempt_id
         FROM member_skill_ledger l
         LEFT JOIN member_skills s ON s.tenant_id=l.tenant_id AND s.id=l.skill_id
         WHERE l.tenant_id=$1 AND l.source_project_id=$2
         ORDER BY l.created_at ASC`,
        [tenant, projectId],
      )
      .catch(() => ({ rows: [] })),
  ]);

  const rows = attemptRes.rows;

  // Index project events for zero-N+1 semantic lookup
  const leaderWakeReasonsByAttempt = new Map<string, string[]>();
  const planRecordedByAttempt = new Map<string, { plannedCount: number; rationale: string; planRevision: number }>();
  const recoveryDecisionsByAttempt = new Map<string, { count: number; actions: string[] }>();
  const reviewByAttempt = new Map<string, { decision: string; reason: string; required_changes: string[]; assetCount: number }>();
  const failRootCauseBySourceAttempt = new Map<string, string>();
  const failRootCauseByReflectAttempt = new Map<string, string>();
  const deliveryPublishedByAttempt = new Map<string, { title: string; summary: string }>();
  const leaderReplyByAttempt = new Map<string, { mode: string; message: string }>();

  for (const ev of eventsRes.rows) {
    const kind = String(ev.kind);
    const d = asRecord(ev.data);
    if (kind === 'leader_plan_attempt_created' && typeof d.attempt_id === 'string') {
      const reasons = Array.isArray(d.reasons) ? d.reasons.map(String) : [];
      leaderWakeReasonsByAttempt.set(d.attempt_id, reasons);
    } else if (kind === 'leader.replied' && typeof d.attempt_id === 'string') {
      leaderReplyByAttempt.set(d.attempt_id, {
        mode: typeof d.mode === 'string' ? d.mode : 'discussion',
        message: typeof d.message === 'string' ? d.message.trim() : '',
      });
    } else if (kind === 'plan.recorded' && typeof d.source_attempt_id === 'string') {
      const planned =
        typeof d.planned_workitem_count === 'number'
          ? d.planned_workitem_count
          : Array.isArray(d.workitems)
            ? d.workitems.length
            : Number(d.workitem_count ?? 0);
      planRecordedByAttempt.set(d.source_attempt_id, {
        plannedCount: planned,
        rationale: typeof d.rationale === 'string' ? d.rationale.trim() : '',
        planRevision: Number(d.plan_revision ?? 0),
      });
    } else if (kind === 'leader_failure_recovery_applied' && typeof d.attempt_id === 'string') {
      const decs = Array.isArray(d.decisions) ? d.decisions.map(asRecord) : [];
      recoveryDecisionsByAttempt.set(d.attempt_id, {
        count: decs.length,
        actions: decs.map(x => String(x.action ?? '')),
      });
    } else if (kind === 'leader_review' && typeof d.attempt_id === 'string') {
      const reqChanges = Array.isArray(d.required_changes) ? d.required_changes.map(String) : [];
      const assets = Array.isArray(d.committed_assets) ? d.committed_assets : [];
      reviewByAttempt.set(d.attempt_id, {
        decision: String(d.decision ?? ''),
        reason: typeof d.reason === 'string' ? d.reason.trim() : '',
        required_changes: reqChanges,
        assetCount: assets.length,
      });
    } else if (kind === 'worker_failure_reflection_completed') {
      const rep = asRecord(d.report);
      const rc = typeof rep.root_cause === 'string' ? rep.root_cause.trim() : '';
      if (rc) {
        if (typeof d.source_attempt_id === 'string') failRootCauseBySourceAttempt.set(d.source_attempt_id, rc);
        if (typeof d.reflection_attempt_id === 'string') failRootCauseByReflectAttempt.set(d.reflection_attempt_id, rc);
      }
    } else if (kind === 'project_delivery_published' && typeof d.attempt_id === 'string') {
      deliveryPublishedByAttempt.set(d.attempt_id, {
        title: typeof d.title === 'string' ? d.title : '项目交付报告',
        summary: typeof d.summary === 'string' ? d.summary : '',
      });
    }
  }

  // Index verified deliverables per workitem (primary sorted first)
  const tierRank: Record<DeliverableArtifactTier, number> = { report: 0, primary: 1, input: 2, supporting: 3 };
  const deliverablesByWorkitem = new Map<string, SessionDeliverableRef[]>();
  for (const r of assetsRes.rows) {
    const wid = typeof r.workitem_id === 'string' ? r.workitem_id : null;
    if (!wid) continue;
    const name = String(r.name ?? '');
    const tier = classifyDeliverableTier({ name, workitem_id: wid, intent_id: String(r.intent_id ?? '') });
    const list = deliverablesByWorkitem.get(wid) ?? [];
    list.push({
      asset_id: String(r.asset_id),
      name,
      bytes: Number(r.bytes ?? 0),
      version: Number(r.version ?? 1),
      artifact_tier: tier,
    });
    deliverablesByWorkitem.set(wid, list);
  }
  for (const [wid, list] of deliverablesByWorkitem.entries()) {
    list.sort((a, b) => tierRank[a.artifact_tier] - tierRank[b.artifact_tier] || a.name.localeCompare(b.name));
    deliverablesByWorkitem.set(wid, list);
  }

  // Index distilled skills by attempt & by workitem
  const skillsByAttempt = new Map<string, { slug: string; name: string; action: string }[]>();
  const skillsByWorkitem = new Map<string, { slug: string; name: string; action: string }[]>();
  for (const r of ledgerRes.rows) {
    const entry = { slug: String(r.slug), name: String(r.name), action: String(r.action ?? 'create') };
    if (typeof r.source_attempt_id === 'string') {
      const list = skillsByAttempt.get(r.source_attempt_id) ?? [];
      if (!list.some(x => x.slug === entry.slug)) list.push(entry);
      skillsByAttempt.set(r.source_attempt_id, list);
    }
    if (typeof r.source_workitem_id === 'string') {
      const rawSwid = r.source_workitem_id;
      const cleanSwid =
        rawSwid.startsWith('__reflect__:') || rawSwid.startsWith('__fail_reflect__:')
          ? rawSwid.split(':')[1] ?? rawSwid
          : rawSwid;
      const list = skillsByWorkitem.get(cleanSwid) ?? [];
      if (!list.some(x => x.slug === entry.slug)) list.push(entry);
      skillsByWorkitem.set(cleanSwid, list);
    }
  }

  // Pre-compute chronological round indices (rows are DESC by created_at, so iterate reversed)
  const chronological = [...rows].reverse();
  const leaderDecisionIds: string[] = [];
  const execIdsByWorkitem = new Map<string, string[]>();
  const reflectIdsByWorkitem = new Map<string, string[]>();

  for (const row of chronological) {
    const rawWid = String(row.workitem_id);
    const cleanWid =
      rawWid.startsWith('__reflect__:') || rawWid.startsWith('__fail_reflect__:')
        ? rawWid.split(':')[1] ?? rawWid
        : rawWid;
    const role = (row.role as 'leader' | 'member') ?? 'member';
    const manifest = (row.manifest_data ?? null) as ContextManifest | null;
    const intent =
      manifest?.role_intent ??
      (rawWid === '__leader_deliver__'
        ? 'leader_delivery'
        : rawWid.startsWith('__reflect__:')
          ? 'worker_reflection'
          : rawWid.startsWith('__fail_reflect__:')
            ? 'worker_failure_reflection'
            : rawWid.startsWith('__merge__:')
              ? 'worker_merge_absorption'
              : role === 'leader'
                ? 'leader_decision'
                : 'workitem_execution');
    const aid = String(row.attempt_id);
    if (role === 'leader' && intent === 'leader_decision') {
      leaderDecisionIds.push(aid);
    } else if (role === 'member' && intent === 'workitem_execution') {
      const list = execIdsByWorkitem.get(cleanWid) ?? [];
      list.push(aid);
      execIdsByWorkitem.set(cleanWid, list);
    } else if (role === 'member') {
      const list = reflectIdsByWorkitem.get(cleanWid) ?? [];
      list.push(aid);
      reflectIdsByWorkitem.set(cleanWid, list);
    }
  }
  const newestLeaderDecisionId = leaderDecisionIds.at(-1) ?? null;

  const missingPersonaIds = [...new Set(rows.map(r => String(r.member_id)).filter(mid => !personaMap.has(mid)))];
  if (missingPersonaIds.length > 0) {
    const extra = await personas.getPersonasByIds(tenant, missingPersonaIds);
    for (const [mid, view] of extra.entries()) personaMap.set(mid, view);
  }

  const out: AgentSessionSummary[] = [];
  for (const row of rows) {
    const attemptId = String(row.attempt_id);
    const phase = String(row.phase);
    const writable = Boolean(row.writable);
    const isLive = writable || phase === 'running' || phase === 'created';
    const manifest = (row.manifest_data ?? null) as ContextManifest | null;
    const memberId = String(row.member_id);
    const livePersona = personaMap.get(memberId);
    const snap = manifest?.persona_snapshot;
    const rawWorkitemId = String(row.workitem_id);
    const cleanWorkitemId =
      rawWorkitemId.startsWith('__reflect__:') || rawWorkitemId.startsWith('__fail_reflect__:')
        ? rawWorkitemId.split(':')[1] ?? rawWorkitemId
        : rawWorkitemId;
    const role = (row.role as 'leader' | 'member') ?? 'member';
    const roleIntent =
      manifest?.role_intent ??
      (rawWorkitemId === '__leader_deliver__'
        ? 'leader_delivery'
        : rawWorkitemId.startsWith('__reflect__:')
          ? 'worker_reflection'
          : rawWorkitemId.startsWith('__fail_reflect__:')
            ? 'worker_failure_reflection'
            : rawWorkitemId.startsWith('__merge__:')
              ? 'worker_merge_absorption'
              : role === 'leader'
                ? 'leader_decision'
                : 'workitem_execution');

    const titleBase = workitemTitles.get(cleanWorkitemId) ?? manifest?.workitem?.title ?? cleanWorkitemId;
    let sessionContext: AgentSessionContext;
    let workitemTitle = titleBase;

    if (role === 'leader') {
      if (roleIntent === 'leader_delivery') {
        const pub = deliveryPublishedByAttempt.get(attemptId);
        const status: SessionBusinessStatus = isLive ? 'running' : phase === 'succeeded' ? 'completed' : 'failed';
        const outcome = isLive
          ? '正在汇总全部验收成果并生成《项目交付报告》…'
          : pub
            ? `已生成并发布《${clipText(pub.title, 36)}》${pub.summary ? `：${clipText(pub.summary, 64)}` : ''}`
            : phase === 'succeeded'
              ? '已完成项目总交付报告汇总'
              : '总交付报告生成未完成，系统将自动重试';
        workitemTitle = '汇总全量成果并生成《项目交付报告》';
        sessionContext = {
          round_index: 1,
          total_rounds: 1,
          category_label: '总交付汇总',
          display_title: workitemTitle,
          trigger_reason: '全部工作项已通过验收，进入最终项目成果合成阶段',
          outcome_summary: outcome,
          business_status: status,
          review_verdict: null,
          workitem_accepted: phase === 'succeeded',
          workitem_state: phase,
          workitem_deliverables: [],
          distilled_skills: [],
        };
      } else {
        const roundIdx = Math.max(1, leaderDecisionIds.indexOf(attemptId) + 1);
        const totalRounds = Math.max(1, leaderDecisionIds.length);
        const trigger = parseLeaderMailboxTrigger(
          manifest?.mailbox_inputs,
          leaderWakeReasonsByAttempt.get(attemptId) ?? [],
          roundIdx,
        );
        const planRec = planRecordedByAttempt.get(attemptId);
        const recDec = recoveryDecisionsByAttempt.get(attemptId);
        const ldrReply = leaderReplyByAttempt.get(attemptId);
        let status: SessionBusinessStatus;
        let outcome: string;
        let categoryLabel = trigger.category;
        let displayTitle = trigger.title;

        if (ldrReply && !planRec) {
          categoryLabel = ldrReply.mode === 'clarifying' ? '需求澄清' : '统筹沟通';
          displayTitle = ldrReply.mode === 'clarifying' ? '阅读项目背景并向你澄清需求' : '响应你的咨询与沟通';
        }

        if (isLive) {
          status = 'running';
          outcome = 'Leader 正在阅读项目上下文并推演回应…';
        } else if (phase !== 'succeeded') {
          status = 'failed';
          outcome = '本轮规划推演未正常结束，系统将自动重试';
        } else if (ldrReply?.mode === 'clarifying' && !planRec && businessItems.length === 0 && attemptId === newestLeaderDecisionId) {
          status = 'awaiting_clarification';
          outcome = `等待你确认需求细节：${clipText(ldrReply.message, 68)}`;
        } else if (awaitingConfirm && attemptId === newestLeaderDecisionId) {
          status = 'awaiting_confirmation';
          outcome = `已编排 ${businessItems.length} 个工作项，等待你在下方确认后启动`;
        } else {
          status = 'completed';
          const parts: string[] = [];
          if (recDec && recDec.count > 0) {
            const hasReassign = recDec.actions.includes('reassign_worker');
            const hasRetry = recDec.actions.includes('retry_same_worker');
            parts.push(
              hasReassign
                ? `已裁决换人接力恢复（${recDec.count} 项）`
                : hasRetry
                  ? `已裁决保留草稿重试（${recDec.count} 项）`
                  : `已提交 ${recDec.count} 项恢复决策`,
            );
          }
          if (planRec) {
            parts.push(
              roundIdx === 1
                ? `已生成 ${planRec.plannedCount || businessItems.length} 个工作项规划`
                : `已修订 ${planRec.plannedCount} 个工作项口径与依赖`,
            );
            if (planRec.rationale) parts.push(clipText(planRec.rationale, 72));
          } else if (ldrReply?.message) {
            parts.push(clipText(ldrReply.message, 76));
          }
          outcome = parts.length > 0 ? parts.join(' · ') : '已完成本轮统筹沟通与规划同步';
        }

        workitemTitle = displayTitle;
        sessionContext = {
          round_index: roundIdx,
          total_rounds: totalRounds,
          category_label: categoryLabel,
          display_title: displayTitle,
          trigger_reason: trigger.reason,
          outcome_summary: outcome,
          business_status: status,
          review_verdict: null,
          workitem_accepted: status === 'completed',
          workitem_state: status,
          workitem_deliverables: [],
          distilled_skills: [],
        };
      }
    } else {
      const wiProj = workitemById.get(cleanWorkitemId);
      const wiAccepted = Boolean(wiProj?.accepted);
      const wiState = wiProj?.state ?? null;
      const wiDeliverables = deliverablesByWorkitem.get(cleanWorkitemId) ?? [];
      const wiSkills = skillsByAttempt.get(attemptId) ?? skillsByWorkitem.get(cleanWorkitemId) ?? [];

      if (roleIntent === 'worker_reflection') {
        const reflList = reflectIdsByWorkitem.get(cleanWorkitemId) ?? [attemptId];
        const rIdx = Math.max(1, reflList.indexOf(attemptId) + 1);
        const status: SessionBusinessStatus = isLive ? 'running' : phase === 'succeeded' ? 'completed' : 'recovering';
        const attemptSkills = skillsByAttempt.get(attemptId) ?? [];
        const outcome = isLive
          ? '正在进行交付后复盘…'
          : attemptSkills.length > 0
            ? `整理了经验方法：${attemptSkills.map(s => s.slug).join('、')}`
            : phase === 'succeeded'
              ? '已完成交付后复盘'
              : '交付后复盘后台中断（不影响已验收任务成果）';
        workitemTitle = `${titleBase}（交付后复盘）`;
        sessionContext = {
          round_index: rIdx,
          total_rounds: reflList.length,
          category_label: '交付后复盘',
          display_title: titleBase,
          trigger_reason: '任务通过 Leader 验收后，在后台进行交付后复盘',
          outcome_summary: outcome,
          business_status: status,
          review_verdict: null,
          workitem_accepted: wiAccepted,
          workitem_state: wiState,
          workitem_deliverables: wiDeliverables,
          distilled_skills: wiSkills,
        };
      } else if (roleIntent === 'worker_failure_reflection') {
        const reflList = reflectIdsByWorkitem.get(cleanWorkitemId) ?? [attemptId];
        const rIdx = Math.max(1, reflList.indexOf(attemptId) + 1);
        const rc = failRootCauseByReflectAttempt.get(attemptId) ?? '';
        const status: SessionBusinessStatus = isLive ? 'running' : 'completed';
        workitemTitle = `${titleBase}（失败根因复盘总结）`;
        sessionContext = {
          round_index: rIdx,
          total_rounds: reflList.length,
          category_label: '故障复盘',
          display_title: titleBase,
          trigger_reason: '前序执行未完成，自动诊断根因并整理沙箱草稿供 Leader 恢复调度',
          outcome_summary: isLive
            ? '正在分析失败原因并整理已完成草稿清单…'
            : rc
              ? `已上报根因供 Leader 决策：${clipText(rc, 76)}`
              : '已完成失败根因诊断并提交 Leader 恢复队列',
          business_status: status,
          review_verdict: null,
          workitem_accepted: wiAccepted,
          workitem_state: wiState,
          workitem_deliverables: wiDeliverables,
          distilled_skills: wiSkills,
        };
      } else if (roleIntent === 'worker_merge_absorption') {
        const status: SessionBusinessStatus = isLive ? 'running' : phase === 'succeeded' ? 'completed' : 'failed';
        const attemptSkills = skillsByAttempt.get(attemptId) ?? [];
        workitemTitle = `${titleBase}（合岗交接晋升）`;
        sessionContext = {
          round_index: 1,
          total_rounds: 1,
          category_label: '合岗交接',
          display_title: titleBase,
          trigger_reason: 'Team Dream 规划合岗交接，由留任专才自主阅读同事经验并融合晋升',
          outcome_summary: isLive
            ? '正在阅读交接目录中的同事技能与工作笔记并自主融合…'
            : phase === 'succeeded'
              ? attemptSkills.length > 0
                ? `已完成合岗吸收与晋升（更新技能：${attemptSkills.map(s => s.slug).join('、')}）`
                : '已完成合岗交接与能力晋升'
              : '合岗交接未完成（已保留源成员，未执行退役）',
          business_status: status,
          review_verdict: null,
          workitem_accepted: phase === 'succeeded',
          workitem_state: phase,
          workitem_deliverables: [],
          distilled_skills: attemptSkills,
        };
      } else {
        const execList = execIdsByWorkitem.get(cleanWorkitemId) ?? [attemptId];
        const roundIdx = Math.max(1, execList.indexOf(attemptId) + 1);
        const totalRounds = execList.length;
        const review = reviewByAttempt.get(attemptId) ?? null;
        const rc = failRootCauseBySourceAttempt.get(attemptId) ?? '';

        let status: SessionBusinessStatus;
        let outcome: string;
        if (isLive) {
          status = 'running';
          outcome = roundIdx > 1 ? `第 ${roundIdx} 轮沙箱执行进行中…` : '正在独立沙箱中检索分析并撰写产物…';
        } else if (review?.decision === 'accept') {
          status = 'accepted';
          const primaryCnt = wiDeliverables.filter(d => d.artifact_tier === 'primary' || d.artifact_tier === 'report').length;
          const cnt = primaryCnt || wiDeliverables.length || review.assetCount;
          outcome = `已通过 Leader 验收${cnt > 0 ? ` · 产出 ${cnt} 份成果` : ''}`;
        } else if (review?.decision === 'rework') {
          status = 'rework_requested';
          outcome = `第 ${roundIdx} 轮被 Leader 打回返工：${clipText(review.reason || '需按验收标准补充修订', 72)}`;
        } else if (phase === 'succeeded') {
          if (wiAccepted && roundIdx === totalRounds) {
            status = 'accepted';
            outcome = '已完成并通过验收';
          } else {
            status = 'awaiting_review';
            outcome = '沙箱执行已完成，等待 Leader 验收…';
          }
        } else if (phase === 'recovering') {
          status = 'recovering';
          outcome = '执行租约恢复中…';
        } else if (wiProj?.state === 'paused' && wiProj?.meta?.user_paused) {
          status = 'paused';
          outcome = '已由你手动暂停（沙箱已写草稿已保留，随时可继续执行）';
        } else if (phase === 'cancelled' && !rc) {
          status = 'paused';
          outcome = '执行已暂停中断（沙箱草稿已保留）';
        } else {
          status = 'failed';
          outcome = rc ? `第 ${roundIdx} 轮执行受阻：${clipText(rc, 72)}` : `第 ${roundIdx} 轮执行异常中止，正在复盘恢复`;
        }

        sessionContext = {
          round_index: roundIdx,
          total_rounds: totalRounds,
          category_label: totalRounds > 1 ? `第 ${roundIdx} 轮执行` : '任务执行',
          display_title: titleBase,
          trigger_reason:
            roundIdx > 1
              ? '根据 Leader 返工意见或恢复指导继承草稿继续执行'
              : '前置依赖就绪，分配独立沙箱执行工作项',
          outcome_summary: outcome,
          business_status: status,
          review_verdict: review
            ? {
                decision: review.decision,
                reason: review.reason,
                required_changes: review.required_changes,
              }
            : null,
          workitem_accepted: wiAccepted,
          workitem_state: wiState,
          workitem_deliverables: wiDeliverables,
          distilled_skills: wiSkills,
        };
      }
    }

    out.push({
      attempt_id: attemptId,
      project_id: projectId,
      workitem_id: cleanWorkitemId,
      workitem_title: workitemTitle,
      role,
      role_intent: roleIntent,
      phase,
      writable,
      member_id: memberId,
      persona: {
        display_name: snap?.display_name ?? livePersona?.display_name ?? `${role === 'leader' ? 'Leader' : 'Worker'} · ${memberId.slice(0, 8)}`,
        is_blank_slate: snap?.is_blank_slate ?? livePersona?.is_blank_slate ?? false,
        bio: snap?.bio ?? livePersona?.bio ?? '',
        specialty_tags: snap?.specialty_tags ?? livePersona?.specialty_tags ?? [],
        loaded_skills:
          snap?.skills_catalog.map(s => ({ slug: s.slug, name: s.name, description: s.description, category: s.category })) ??
          livePersona?.skills.filter(s => s.status === 'active').map(s => ({ slug: s.slug, name: s.name, description: s.description, category: s.category })) ??
          [],
      },
      session_context: sessionContext,
      event_highwater: Number(row.event_highwater ?? 0),
      created_at: new Date(String(row.created_at)).toISOString(),
    });
  }
  return out;
}

export interface StreamedAttemptEvent {
  readonly cursor: string;
  readonly attempt_id: string;
  readonly local_seq: number;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly workitem_id: string;
  readonly member_id: string;
  readonly role: string;
  readonly role_intent: string;
  readonly observed_at: string;
}

function sanitizeEventPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object') return {};
  const src = payload as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === 'string') {
      out[k] = v.length > 8000 ? `${v.slice(0, 8000)}…` : v;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export async function readAttemptStreamEvents(
  db: Database,
  tenant: string,
  projectId: string,
  attemptId: string,
  afterLocalSeq: number,
  limit = 200,
): Promise<StreamedAttemptEvent[]> {
  const meta = (
    await db.query(
      `SELECT a.id, b.project_id, b.workitem_id, b.member_id, b.role,
              m.data->>'role_intent' AS manifest_role_intent
       FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       LEFT JOIN context_manifests m ON m.tenant_id=a.tenant_id AND m.id=a.context_manifest_ref
       WHERE a.tenant_id=$1 AND a.id=$2 AND b.project_id=$3`,
      [tenant, attemptId, projectId],
    )
  ).rows[0];
  if (!meta) throw new DomainError('attempt_not_found');

  const rawWid = String(meta.workitem_id);
  const cleanWid =
    rawWid.startsWith('__reflect__:') || rawWid.startsWith('__fail_reflect__:')
      ? rawWid.split(':')[1] ?? rawWid
      : rawWid;
  const roleIntent =
    (typeof meta.manifest_role_intent === 'string' && meta.manifest_role_intent) ||
    (rawWid === '__leader_deliver__'
      ? 'leader_delivery'
      : rawWid.startsWith('__reflect__:')
        ? 'worker_reflection'
        : rawWid.startsWith('__fail_reflect__:')
          ? 'worker_failure_reflection'
          : meta.role === 'leader'
            ? 'leader_decision'
            : 'workitem_execution');

  const rows = (
    await db.query(
      `SELECT local_seq, kind, payload, observed_at
       FROM worker_events
       WHERE tenant_id=$1 AND attempt_id=$2 AND local_seq>$3
         AND kind <> 'assistant.toolcall_delta'
       ORDER BY local_seq ASC
       LIMIT $4`,
      [tenant, attemptId, afterLocalSeq, limit],
    )
  ).rows;

  return rows.map(row => ({
    cursor: String(row.local_seq),
    attempt_id: attemptId,
    local_seq: Number(row.local_seq),
    kind: redactPublicString(String(row.kind), 80),
    payload: sanitizeEventPayload(row.payload),
    workitem_id: cleanWid,
    member_id: String(meta.member_id),
    role: String(meta.role),
    role_intent: roleIntent,
    observed_at: new Date(String(row.observed_at)).toISOString(),
  }));
}

interface AttemptMetaSummary {
  cleanWid: string;
  memberId: string;
  role: string;
  roleIntent: string;
  isLive: boolean;
}

async function loadProjectAttemptMetas(
  db: Database,
  tenant: string,
  projectId: string,
): Promise<Map<string, AttemptMetaSummary>> {
  const attemptRows = (
    await db.query(
      `SELECT a.id AS attempt_id, a.phase, a.writable, b.workitem_id, b.member_id, b.role,
              m.data->>'role_intent' AS manifest_role_intent
       FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       LEFT JOIN context_manifests m ON m.tenant_id=a.tenant_id AND m.id=a.context_manifest_ref
       WHERE a.tenant_id=$1 AND b.project_id=$2`,
      [tenant, projectId],
    )
  ).rows;

  const map = new Map<string, AttemptMetaSummary>();
  for (const r of attemptRows) {
    const aid = String(r.attempt_id);
    const rawWid = String(r.workitem_id);
    const cleanWid =
      rawWid.startsWith('__reflect__:') || rawWid.startsWith('__fail_reflect__:')
        ? rawWid.split(':')[1] ?? rawWid
        : rawWid;
    const roleIntent =
      (typeof r.manifest_role_intent === 'string' && r.manifest_role_intent) ||
      (rawWid === '__leader_deliver__'
        ? 'leader_delivery'
        : rawWid.startsWith('__reflect__:')
          ? 'worker_reflection'
          : rawWid.startsWith('__fail_reflect__:')
            ? 'worker_failure_reflection'
            : r.role === 'leader'
              ? 'leader_decision'
              : 'workitem_execution');
    const phase = String(r.phase);
    map.set(aid, {
      cleanWid,
      memberId: String(r.member_id),
      role: String(r.role),
      roleIntent,
      isLive: Boolean(r.writable) || phase === 'running' || phase === 'created',
    });
  }
  return map;
}

/**
 * Resolves the tail highwater cursor across all attempts in a project (`<obs_ms>:<attempt_id>:<local_seq>` or `'0'`)
 * plus recent live-attempt events so `after=latest` never replays hundreds of thousands of historical deltas from closed runs.
 */
async function readProjectTailSnapshot(
  db: Database,
  tenant: string,
  projectId: string,
): Promise<{ tailCursor: string; events: StreamedAttemptEvent[] }> {
  const metas = await loadProjectAttemptMetas(db, tenant, projectId);
  if (metas.size === 0) {
    const exists = (await db.query('SELECT 1 FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rowCount;
    if (!exists) throw new DomainError('project_not_found');
    return { tailCursor: '0', events: [] };
  }

  const allIds = [...metas.keys()];
  const liveIds = [...metas.entries()].filter(([, m]) => m.isLive).map(([id]) => id);

  const tailRow = (
    await db.query(
      `SELECT e.attempt_id, e.local_seq, (EXTRACT(EPOCH FROM e.observed_at) * 1000)::bigint AS obs_ms
       FROM worker_events e
       WHERE e.tenant_id=$1 AND e.attempt_id = ANY($2::text[])
         AND e.kind <> 'assistant.toolcall_delta'
       ORDER BY e.observed_at DESC, e.attempt_id DESC, e.local_seq DESC
       LIMIT 1`,
      [tenant, allIds],
    )
  ).rows[0];

  const tailCursor = tailRow ? `${String(tailRow.obs_ms)}:${String(tailRow.attempt_id)}:${Number(tailRow.local_seq)}` : '0';
  if (liveIds.length === 0) {
    return { tailCursor, events: [] };
  }

  const recentLiveRows = (
    await db.query(
      `SELECT e.attempt_id, e.local_seq, e.kind, e.payload, e.observed_at,
              (EXTRACT(EPOCH FROM e.observed_at) * 1000)::bigint AS obs_ms
       FROM worker_events e
       WHERE e.tenant_id=$1 AND e.attempt_id = ANY($2::text[])
         AND e.kind <> 'assistant.toolcall_delta'
       ORDER BY e.observed_at DESC, e.attempt_id DESC, e.local_seq DESC
       LIMIT 300`,
      [tenant, liveIds],
    )
  ).rows.reverse();

  const events: StreamedAttemptEvent[] = recentLiveRows.map(row => {
    const aid = String(row.attempt_id);
    const meta = metas.get(aid)!;
    return {
      cursor: `${String(row.obs_ms)}:${aid}:${Number(row.local_seq)}`,
      attempt_id: aid,
      local_seq: Number(row.local_seq),
      kind: redactPublicString(String(row.kind), 80),
      payload: sanitizeEventPayload(row.payload),
      workitem_id: meta.cleanWid,
      member_id: meta.memberId,
      role: meta.role,
      role_intent: meta.roleIntent,
      observed_at: new Date(String(row.observed_at)).toISOString(),
    };
  });

  return { tailCursor, events };
}

/**
 * Reads multiplexed events across ALL attempts of a project ordered by (observed_at, attempt_id, local_seq).
 * Cursor format: `<epoch_ms>:<attempt_id>:<local_seq>` or `0`.
 */
export async function readProjectMultiplexedEvents(
  db: Database,
  tenant: string,
  projectId: string,
  cursor: string,
  limit = 200,
): Promise<StreamedAttemptEvent[]> {
  const metas = await loadProjectAttemptMetas(db, tenant, projectId);
  if (metas.size === 0) {
    const exists = (await db.query('SELECT 1 FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rowCount;
    if (!exists) throw new DomainError('project_not_found');
    return [];
  }

  let cursorMs = 0;
  let cursorAttempt = '';
  let cursorSeq = 0;
  if (cursor && cursor !== '0') {
    const parts = cursor.split(':');
    if (parts.length >= 3) {
      cursorMs = Number(parts[0]) || 0;
      cursorAttempt = parts[1] ?? '';
      cursorSeq = Number(parts[2]) || 0;
    }
  }

  const attemptIds = [...metas.keys()];
  const rows = (
    await db.query(
      `SELECT e.attempt_id, e.local_seq, e.kind, e.payload, e.observed_at,
              (EXTRACT(EPOCH FROM e.observed_at) * 1000)::bigint AS obs_ms
       FROM worker_events e
       WHERE e.tenant_id=$1 AND e.attempt_id = ANY($2::text[])
         AND e.kind <> 'assistant.toolcall_delta'
         AND ($3::bigint <= 0 OR e.observed_at >= to_timestamp(($3 - 1)::double precision / 1000.0))
         AND (
           (EXTRACT(EPOCH FROM e.observed_at) * 1000)::bigint > $3
           OR ((EXTRACT(EPOCH FROM e.observed_at) * 1000)::bigint = $3 AND (e.attempt_id, e.local_seq) > ($4, $5))
         )
       ORDER BY e.observed_at ASC, e.attempt_id ASC, e.local_seq ASC
       LIMIT $6`,
      [tenant, attemptIds, cursorMs, cursorAttempt, cursorSeq, limit],
    )
  ).rows;

  return rows.map(row => {
    const aid = String(row.attempt_id);
    const meta = metas.get(aid)!;
    const nextCursor = `${String(row.obs_ms)}:${aid}:${Number(row.local_seq)}`;
    return {
      cursor: nextCursor,
      attempt_id: aid,
      local_seq: Number(row.local_seq),
      kind: redactPublicString(String(row.kind), 80),
      payload: sanitizeEventPayload(row.payload),
      workitem_id: meta.cleanWid,
      member_id: meta.memberId,
      role: meta.role,
      role_intent: meta.roleIntent,
      observed_at: new Date(String(row.observed_at)).toISOString(),
    };
  });
}

function formatAttemptSseFrames(events: readonly StreamedAttemptEvent[]): string {
  return events
    .map(ev => `id: ${ev.cursor}\nevent: ${ev.kind}\ndata: ${JSON.stringify(ev)}\n\n`)
    .join('');
}

export function registerAgentStreamRoutes(
  app: FastifyInstance,
  db: Database,
  hub: AttemptStreamHub,
  resolveTenant: (request: FastifyRequest) => string,
): void {
  const projectParams = z.object({ id: z.string().min(1).max(200) }).strict();
  const attemptParams = z.object({ id: z.string().min(1).max(200), attemptId: z.string().min(1).max(200) }).strict();

  app.get('/internal/projects/:id/agent-sessions', async request => {
    const tenant = resolveTenant(request);
    const { id: projectId } = projectParams.parse(request.params);
    const workitemFilter = typeof (request.query as { workitem_id?: unknown })?.workitem_id === 'string'
      ? String((request.query as { workitem_id: string }).workitem_id)
      : null;
    const sessions = await listProjectAgentSessions(db, tenant, projectId);
    return {
      project_id: projectId,
      items: workitemFilter ? sessions.filter(s => s.workitem_id === workitemFilter) : sessions,
    };
  });

  app.get('/internal/projects/:id/agent-sessions/:attemptId/events', async request => {
    const tenant = resolveTenant(request);
    const { id: projectId, attemptId } = attemptParams.parse(request.params);
    const after = Number((request.query as { after?: string })?.after ?? 0) || 0;
    const items = await readAttemptStreamEvents(db, tenant, projectId, attemptId, after, 1000);
    return { attempt_id: attemptId, items, next_cursor: items.at(-1)?.cursor ?? String(after) };
  });

  app.get('/internal/projects/:id/agent-sessions/:attemptId/stream', async (request, reply: FastifyReply) => {
    const tenant = resolveTenant(request);
    const { id: projectId, attemptId } = attemptParams.parse(request.params);
    const q = z.object({ once: z.enum(['0', '1']).default('0'), after: z.string().optional() }).parse(request.query);
    let cursor = Number(request.headers['last-event-id'] ?? q.after ?? '0') || 0;

    const initial = await readAttemptStreamEvents(db, tenant, projectId, attemptId, cursor, 1000);
    if (initial.length) cursor = initial.at(-1)!.local_seq;
    const initialText = formatAttemptSseFrames(initial);
    if (q.once === '1') {
      return reply
        .header('content-type', 'text/event-stream; charset=utf-8')
        .header('cache-control', 'no-cache')
        .send(initialText || ': connected\n\n');
    }

    await hub.startPgListener();
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.write(initialText || ': connected\n\n');

    let closed = false;
    let pumping = false;
    let pendingWake = false;
    let lastWrite = Date.now();

    const pump = async (): Promise<void> => {
      if (closed) return;
      if (pumping) {
        pendingWake = true;
        return;
      }
      pumping = true;
      try {
        let hitLimit = false;
        do {
          pendingWake = false;
          const next = await readAttemptStreamEvents(db, tenant, projectId, attemptId, cursor, 500);
          if (closed) return;
          hitLimit = next.length >= 500;
          if (next.length > 0) {
            cursor = next.at(-1)!.local_seq;
            reply.raw.write(formatAttemptSseFrames(next));
            lastWrite = Date.now();
          } else if (Date.now() - lastWrite >= 15_000) {
            reply.raw.write(':hb\n\n');
            lastWrite = Date.now();
          }
        } while ((pendingWake || hitLimit) && !closed);
      } catch {
        close();
      } finally {
        pumping = false;
      }
    };

    const unsub = hub.subscribeAttempt(tenant, attemptId, () => {
      void pump();
    });
    // EventEmitter + PG LISTEN/NOTIFY delivers live wakeups in <1ms; 5s is a light safety net only.
    const timer = setInterval(() => {
      void pump();
    }, 5000);
    timer.unref?.();

    const close = (): void => {
      if (closed) return;
      closed = true;
      unsub();
      clearInterval(timer);
      reply.raw.end();
    };
    request.raw.on('close', close);
    return reply;
  });

  app.get('/internal/projects/:id/agent-sessions/stream', async (request, reply: FastifyReply) => {
    const tenant = resolveTenant(request);
    const { id: projectId } = projectParams.parse(request.params);
    const q = z.object({ once: z.enum(['0', '1']).default('0'), after: z.string().optional() }).parse(request.query);
    const rawCursor = String(request.headers['last-event-id'] ?? q.after ?? '0');

    let cursor: string;
    let initial: StreamedAttemptEvent[];
    if (rawCursor === 'latest') {
      const snap = await readProjectTailSnapshot(db, tenant, projectId);
      cursor = snap.tailCursor;
      initial = snap.events;
    } else {
      cursor = rawCursor;
      initial = await readProjectMultiplexedEvents(db, tenant, projectId, cursor, 1000);
      if (initial.length) cursor = initial.at(-1)!.cursor;
    }
    const initialText = formatAttemptSseFrames(initial);
    if (q.once === '1') {
      return reply
        .header('content-type', 'text/event-stream; charset=utf-8')
        .header('cache-control', 'no-cache')
        .send(initialText || ': connected\n\n');
    }

    await hub.startPgListener();
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.write(initialText || `: connected cursor=${cursor}\n\n`);

    let closed = false;
    let pumping = false;
    let pendingWake = false;
    let lastWrite = Date.now();

    const pump = async (): Promise<void> => {
      if (closed) return;
      if (pumping) {
        pendingWake = true;
        return;
      }
      pumping = true;
      try {
        let hitLimit = false;
        do {
          pendingWake = false;
          const next = await readProjectMultiplexedEvents(db, tenant, projectId, cursor, 500);
          if (closed) return;
          hitLimit = next.length >= 500;
          if (next.length > 0) {
            cursor = next.at(-1)!.cursor;
            reply.raw.write(formatAttemptSseFrames(next));
            lastWrite = Date.now();
          } else if (Date.now() - lastWrite >= 15_000) {
            reply.raw.write(':hb\n\n');
            lastWrite = Date.now();
          }
        } while ((pendingWake || hitLimit) && !closed);
      } catch {
        close();
      } finally {
        pumping = false;
      }
    };

    const unsub = hub.subscribeProject(tenant, projectId, () => {
      void pump();
    });
    // EventEmitter + PG LISTEN/NOTIFY delivers live wakeups in <1ms; 5s is a light safety net only.
    const timer = setInterval(() => {
      void pump();
    }, 5000);
    timer.unref?.();

    const close = (): void => {
      if (closed) return;
      closed = true;
      unsub();
      clearInterval(timer);
      reply.raw.end();
    };
    request.raw.on('close', close);
    return reply;
  });
}
