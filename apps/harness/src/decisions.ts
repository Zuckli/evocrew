import { DomainError, digest, requireRule } from '@harness/domain';
import { appendEvent, id, type Audit, type Database, type DbRow } from '@harness/db';
import type { Actor, CommandInput, ProjectProjection } from '@harness/contracts';
import { SuperagentFallback, type ConfiguredSuperagent, type SuperagentHooks, type SuperagentOutcome, type SuperagentToolEndEvent, type SuperagentToolStartEvent, type SuperagentToolTrace } from './superagent.js';
import { appendConversationEvent, completeStreamingReply, failStreamingReply, messageFrom, prepareConversationEvents, startStreamingReply, type ProcessStepRecord, type StreamingReply } from './conversation-events.js';

export type DecisionKind = 'new_project' | 'attach_to_existing' | 'ask_user';
export type TeamChoice = 'reuse' | 'create' | 'fork_member';
export type DecisionIntent = 'ask_status' | 'clarify' | 'deliver_project' | 'change_requirement' | 'accept_delivery';
export type DecisionStatus = 'proposed' | 'accepted' | 'overridden' | 'superseded';
export type DecisionEngine = 'rules' | 'pi';

/** Structured project brief the Superagent hands to the Leader (never the raw chat history). */
export interface ProjectBrief { name: string; description: string; objectives?: string[] | undefined; constraints?: string[] | undefined }
export type ProjectPhase = 'planning' | 'awaiting_plan_confirmation' | 'running' | 'delivered';

/** Plane mirror sync summary surfaced to the Superagent and project cards so sync lag/conflicts are never hidden. */
export interface PlaneSyncSummary {
 status: 'synced' | 'lagging' | 'outcome_unknown' | 'conflict' | 'capability_unavailable' | 'rejected';
 reason: string | null;
 pending: number;
}

export interface ProjectSummary {
 id: string; name: string; description: string; status: string; phase?: ProjectPhase; team_id: string;
 team_name?: string; leader_name?: string; open_workitems: number; recent_activity?: string;
 /** Plane project id, so a card can deep-link into the project home. */
 plane_project_id?: string | null;
 /** Live Plane projection sync status when backed by the Plane adapter. */
 plane_sync?: PlaneSyncSummary | null;
 total_workitems?: number;
 done_workitems?: number;
 in_progress_workitems?: number;
 failed_workitems?: number;
 active_workers?: number;
 deliverables_count?: number;
 updated_at?: string;
}

/** Compact "open project home" card attached to a Superagent reply. */
export interface ProjectStatusCard {
 project_id: string;
 plane_project_id: string | null;
 plane_sync?: PlaneSyncSummary | null;
 name: string;
 phase: ProjectPhase;
 team_id: string;
 team_name: string | null;
 leader_name: string | null;
 total_workitems: number;
 done_workitems: number;
 in_progress_workitems: number;
 failed_workitems: number;
 active_workers: number;
 deliverables_count: number;
 updated_at: string | null;
}

export interface ProjectStatusWorkitem { id: string; title: string; state: string; accepted: boolean; owner_name: string | null }
export interface ProjectStatusEvent { kind: string; at: string; summary: string }
export type ProjectStatusQuery = { project_id?: string | undefined; query?: string | undefined };

/** Live, per-project status: real workitem states + live worker occupancy + verified deliverables. */
export interface DetailedProjectStatus {
 project_id: string;
 plane_project_id: string | null;
 plane_sync?: PlaneSyncSummary | null;
 name: string;
 description: string;
 phase: ProjectPhase;
 lifecycle: string;
 team_id: string;
 team_name: string | null;
 leader_name: string | null;
 total_workitems: number;
 done_workitems: number;
 in_progress_workitems: number;
 failed_workitems: number;
 ready_workitems: number;
 active_workers: number;
 deliverables_count: number;
 deliverables: string[];
 workitems: ProjectStatusWorkitem[];
 recent_events: ProjectStatusEvent[];
 updated_at: string | null;
}
export interface TeamSummary {
 id: string; name: string; leader_id?: string; leader_name?: string; expertise: string[];
 member_count: number; specialist_count?: number; blank_slate_count?: number;
 project_count: number; active_project_count?: number; open_bindings?: number;
}
/** The single unconfirmed proposal of a conversation; the Superagent may confirm or revise it next turn. */
export interface PendingDecisionSummary {
 id: string; decision: DecisionKind; project_id: string | null; project_name: string | null;
 team_choice: TeamChoice | null; team_id: string | null; team_name: string | null;
 proposed_project_name: string | null; rationale: string;
}
export interface DecisionAlternative { project_id?: string; team_id?: string; name?: string; decision?: DecisionKind; reason: string }
export interface DecisionProposal {
 intent: DecisionIntent; decision: DecisionKind; project_id: string | null; team_choice: TeamChoice | null; team_id: string | null;
 proposed_project_name: string | null; rationale: string; confidence: number; requires_user_confirm: boolean; alternatives: DecisionAlternative[];
 /** Option C: `new_project` carries the brief the Leader will receive. */
 project_brief?: ProjectBrief | null;
 /** Option C: `attach_to_existing` carries only this turn's intent summary. */
 handoff_summary?: string | null;
 /** Set when the model answers with `confirm_decision` instead of a fresh proposal. */
 confirm_decision_id?: string | null;
}
export type RationaleEnhancer = (input: { text: string; proposal: DecisionProposal }) => Promise<string>;
export interface DecisionRecord {
 id: string; tenant_id: string; conversation_id: string; message_id: string; actor: string; intent: DecisionIntent;
 decision: DecisionKind; project_id: string | null; team_choice: TeamChoice | null; team_id: string | null;
 proposed_project_name: string | null; rationale: string; confidence: number; requires_user_confirm: boolean;
 alternatives: DecisionAlternative[]; status: DecisionStatus; override_reason: string | null; command_id: string | null;
 application_error: string | null; engine: DecisionEngine; fallback_reason: string | null; reply_text: string | null;
 project_brief: ProjectBrief | null; handoff_summary: string | null; superseded_by: string | null; confirm_key: string | null;
 created_at: string; updated_at: string;
}
/** Result of the handoff coordinator's `confirmDecision` hook (typed structurally to avoid importing handoff.ts). */
export interface ConfirmedDecisionResult {
 decision: DecisionRecord; handoff: unknown; project_id: string; plane_project_id: string | null; idempotent_replay: boolean;
}
export type PlaneViewStatusReader = (
 tenant: string,
 projectId: string,
) => Promise<(PlaneSyncSummary & { plane_project_id?: string | null }) | null>;

export interface DecisionRuntime {
 db: Database;
 submit(actor: Actor, projectId: string, input: CommandInput, key: string): Promise<DbRow>;
 repo: { createTeam(a: Audit, name: string, preset?: { teamId: string; leaderId: string; memberId: string }): Promise<{ teamId: string; leaderId: string; memberId: string }> };
 rationaleEnhancer: RationaleEnhancer | undefined;
 superagent: ConfiguredSuperagent | undefined;
 /** Provided by handoff.ts: confirms a pending proposal and starts the Leader handoff. */
 confirmDecision?: (actor: Actor, decisionId: string, idempotencyKey: string, options?: { projectName?: string | null }) => Promise<ConfirmedDecisionResult>;
 /** Staged attachments of this conversation, surfaced to the Superagent prompt and the decision card. */
 listPendingAttachments?: (actor: { tenant: string; id: string }, conversationId: string) => Promise<{ id: string; name: string; byte_length: number | null }[]>;
 /** Optional Plane projection sync status reader; surfaces real sync lag/conflicts to Superagent & cards. */
 planeViewStatus?: PlaneViewStatusReader;
}

const iso = (value: unknown): string => new Date(String(value)).toISOString();
const normalize = (value: string): string => value.toLowerCase().replace(/\s+/g, ' ').trim();
function keywords(value: string): string[] {
 const out = new Set<string>();
 for (const part of normalize(value).split(/[^\p{L}\p{N}]+/u)) {
  if (part.length >= 2) out.add(part);
  if (/[\u4e00-\u9fff]/.test(part)) for (let i = 0; i < part.length - 1; i++) out.add(part.slice(i, i + 2));
 }
 return [...out].filter(k => k.length >= 2);
}
const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function containsTerm(text: string, term: string): boolean {
 if (!term) return false;
 if (/[\u4e00-\u9fff]/.test(term)) return text.includes(term);
 return new RegExp(`(^|[^a-z0-9])${escape(term)}([^a-z0-9]|$)`).test(text);
}
function hasContinuation(text: string): boolean { return /继续|接着|补充|追加|上次|之前那个|之前项目|那个项目|现有项目|已有项目|当前项目|沿用|基于|continue|same project|previous project|existing project|follow up|add to/i.test(text); }
function hasNewIntent(text: string): boolean { return /新建|新项目|新目标|新的(项目|目标|任务|需求|方向)|从零|另起|另一个项目|再建|start a new|new project|another project|create (a )?new/i.test(text); }
function hasRisk(text: string): boolean { return /预算|成本|费用|额度|报价|资源|配额|算力|GPU|显卡|集群|删除|清除|销毁|下线|停止训练|释放|撤销|跨项目|多个项目|两个项目|几个项目|budget|cost|quota|resource|delete|destroy|release|cross-project/i.test(text); }
function intentOf(text: string, decision: DecisionKind): DecisionIntent {
 if (decision === 'ask_user') return 'clarify';
 if (/验收|接收|签收|确认交付|accept|sign off|deliver/i.test(text)) return 'accept_delivery';
 if (/状态|进度|怎么样|如何了|到哪|完成了吗|status|progress|how is/i.test(text)) return 'ask_status';
 if (hasContinuation(text) || /修改|调整|变更|增加|删掉|改成|change|update|modify|add|remove/i.test(text)) return 'change_requirement';
 return 'deliver_project';
}
function suggestProjectName(text: string): string {
 const first = text.replace(/\s+/g, ' ').trim().split(/[，。；！？!?;\n]/)[0] ?? '';
 const cleaned = first.replace(/^(请|麻烦|请帮我|帮我|给我|我要|我想|需要|帮忙)+/g, '').trim();
 return (cleaned || '新项目').slice(0, 30);
}
function suggestTeamName(text: string): string {
 const basis = suggestProjectName(text).replace(/[「」]/g, '').slice(0, 20) || '新项目';
 return `${basis}团队`;
}
function projectScore(text: string, project: ProjectSummary): { project: ProjectSummary; score: number; exact: boolean; reasons: string[] } {
 const t = normalize(text), name = normalize(project.name), reasons: string[] = [];
 let score = 0, exact = false;
 if (name && containsTerm(t, name)) { score += 4; exact = true; reasons.push('项目名命中'); }
 else for (const key of keywords(project.name)) if (containsTerm(t, key)) { score += 1.25; reasons.push('项目名关键词命中'); break; }
 const descHits = keywords(project.description).filter(key => containsTerm(t, key));
 if (descHits.length) { score += Math.min(3, descHits.length * 0.5); reasons.push('项目描述关键词命中'); }
 if (project.status === 'active' && /进行中|当前|正在/.test(text)) score += 0.25;
 return { project, score, exact, reasons };
}
function teamScore(text: string, team: TeamSummary): number {
 const t = normalize(text);
 let score = 0;
 for (const value of [team.name, ...team.expertise]) {
  const name = normalize(value);
  if (!name) continue;
  if (containsTerm(t, name)) score += 2;
  else for (const key of keywords(value)) if (containsTerm(t, key)) { score += 0.75; break; }
 }
 return score + Math.min(team.project_count, 5) * 0.01 + Math.min(team.member_count, 10) * 0.001;
}
function attachProposal(target: { project: ProjectSummary; score: number; exact: boolean; reasons: string[] }, alternatives: DecisionAlternative[], continuation: boolean, text: string): DecisionProposal {
 const p = target.project;
 const confidence = target.exact ? 0.88 : Math.min(0.84, 0.7 + target.score * 0.04);
 return {
  intent: intentOf('', 'attach_to_existing'), decision: 'attach_to_existing', project_id: p.id,
  team_choice: 'reuse', team_id: p.team_id, proposed_project_name: null,
  rationale: `这条消息与现有项目「${p.name}」高度相关，我建议继续该项目并沿用原团队。`,
  confidence, requires_user_confirm: true,
  alternatives: alternatives.length ? alternatives : [{ project_id: p.id, name: p.name, team_id: p.team_id, decision: 'attach_to_existing', reason: target.reasons.join('，') || (continuation ? '延续性表述' : '相关') }],
  // Only this turn's intent crosses over to the Leader, never the Superagent history.
  handoff_summary: text.trim().slice(0, 800),
 };
}
function askProposal(text: string, reason: 'risk' | 'multi', alternatives: DecisionAlternative[]): DecisionProposal {
 return {
  intent: 'clarify', decision: 'ask_user', project_id: null, team_choice: null, team_id: null, proposed_project_name: null,
  rationale: reason === 'risk'
   ? '这条消息涉及预算、资源或破坏性操作等关键约束，需要你先确认范围和归属。'
   : '有多条现有项目可能与这条消息相关，需要你先确认归属，我不会自动改动任何项目。',
  confidence: reason === 'risk' ? 0.38 : 0.42, requires_user_confirm: true, alternatives,
 };
}
export function proposeDecision(input: { text: string; projects: ProjectSummary[]; teams: TeamSummary[] }): DecisionProposal {
 const text = input.text, continuation = hasContinuation(text), scored = input.projects.map(p => projectScore(text, p)).filter(x => x.score > 0).sort((a, b) => b.score - a.score || a.project.id.localeCompare(b.project.id));
 const strong = scored.filter(x => x.exact || x.score >= 2);
 const candidateRows = scored.length ? scored : input.projects.map(project => ({ project, score: 0, exact: false, reasons: ['候选项目'] }));
 const alternatives = candidateRows.slice(0, 5).map(x => ({ project_id: x.project.id, name: x.project.name, team_id: x.project.team_id, decision: 'attach_to_existing' as const, reason: x.reasons.join('，') || '相关' }));
 if (hasRisk(text)) return askProposal(text, 'risk', alternatives);
 const explicitNew = hasNewIntent(text) && !continuation;
 if (!explicitNew && strong.length > 1) return askProposal(text, 'multi', alternatives);
 let target = explicitNew ? null : strong[0] ?? null;
 if (!explicitNew && !target && scored.length > 1) return askProposal(text, 'multi', alternatives);
 if (!explicitNew && !target && scored.length === 1 && continuation) target = scored[0]!;
 if (!explicitNew && !target && input.projects.length === 1 && continuation) target = { project: input.projects[0]!, score: 1, exact: false, reasons: ['延续性表述'] };
 if (!explicitNew && !target && continuation && input.projects.length > 1) return askProposal(text, 'multi', alternatives);
 if (target) {
  const proposal = attachProposal(target, alternatives, continuation, text);
  return { ...proposal, intent: intentOf(text, 'attach_to_existing') };
 }
 const rankedTeams = input.teams.map(team => ({ team, score: teamScore(text, team) })).sort((a, b) => b.score - a.score || b.team.project_count - a.team.project_count || a.team.id.localeCompare(b.team.id));
 const matched = rankedTeams[0] && rankedTeams[0].score >= 1.5 ? rankedTeams[0].team : null;
 const name = suggestProjectName(text);
 return {
  intent: intentOf(text, 'new_project'), decision: 'new_project', project_id: null,
  team_choice: matched ? 'reuse' : 'create', team_id: matched?.id ?? null, proposed_project_name: name,
  rationale: matched
   ? `这是一个新目标，我新建项目并交给擅长该方向的「${matched.name}」团队。`
   : '这是一个新目标，我新建项目并组建新团队承接。',
  // Option C: the rules engine proposes too; the host only creates the project after explicit confirmation.
  confidence: matched ? 0.84 : 0.74, requires_user_confirm: true,
  project_brief: { name, description: text.trim().slice(0, 4000) },
  alternatives: rankedTeams.filter(x => x.score > 0).slice(0, 3).map(x => ({ team_id: x.team.id, name: x.team.name, decision: 'new_project' as const, reason: '专长匹配' })),
 };
}

/** Words that turn a short reply into a counter-proposal instead of a confirmation. */
const CHANGE_INTENT = /不|但是|不过|换|改|放到|另一个/;
/**
 * True only for an unambiguous, self-contained confirmation of the proposal on screen.
 * Anything carrying a negation/change word is a revision, so the Superagent must propose again instead.
 */
export function isExplicitNaturalConfirmation(text: string): boolean {
 const value = text.trim();
 if (!value) return false;
 if (CHANGE_INTENT.test(value)) return false;
 return /^(?:好的?|确认|可以|行|同意|开始吧?|就按这个(?:来|办)?|没问题|ok|yes|confirm|go ahead)(?:[，,]\s*转给?\s*(?:leader|团队统筹官|统筹官))?[！!。.~～]*$/i.test(value);
}

/** Words that mean "do more work on it", never "tell me about it". */
const WORK_INTENT = /继续|接着|补充|追加|新增|再建|新建|修改|调整|改成|换成|换一|删|移除|验收|签收|确认交付|开工|开始|立项|帮我做|部署|上线|重跑|重做|运行|执行|接入|转给|转接/i;
const STATUS_QUESTION = /状态|进度|怎么样|如何了|如何|到哪|进行到|完成度|完成了|在跑|正在跑|在做什么|有哪些项目|项目情况|项目概览|概览|汇报|盘点/i;

/**
 * True only for a read-only status question ("当前正在跑的项目状态怎么样", "现在有哪些项目在运行").
 * Continuation requests ("继续上次那个实验复现项目", "补充对照组") and anything asking for acceptance or
 * new work must never match: those still go through the decision lane.
 */
export function isPureStatusInquiry(text: string): boolean {
 const value = text.trim();
 if (!value || value.length > 60) return false;
 if (hasNewIntent(value) || hasContinuation(value) || hasRisk(value) || WORK_INTENT.test(value)) return false;
 return STATUS_QUESTION.test(value);
}

const PHASE_LABELS: Record<ProjectPhase, string> = {
 planning: '规划中', awaiting_plan_confirmation: '等你确认计划', running: '执行中', delivered: '已交付',
};

function planeSyncReasonLabel(reason: string | null): string {
 if (!reason) return '同步冲突';
 const labels: Record<string, string> = {
  plane_project_name_conflict: 'Plane 中已存在同名项目',
  plane_project_identifier_conflict: 'Plane 中项目标识冲突',
  plane_project_name_and_identifier_conflict: 'Plane 中项目名称与标识冲突',
  plane_project_conflict_exhausted: 'Plane 重名冲突多次重试仍失败',
  plane_revision_conflict: 'Plane 存在冲突',
 };
 return labels[reason] ?? reason;
}

function describePlaneSync(planeProjectId: string | null, sync: PlaneSyncSummary | null | undefined): string | null {
 if (!sync) return null;
 if (!planeProjectId) {
  if (sync.status === 'conflict' || sync.status === 'rejected') {
   return `尚未同步到 Plane 左侧项目目录（同步受阻：${planeSyncReasonLabel(sync.reason)}）`;
  }
  if (sync.status === 'lagging' || sync.status === 'outcome_unknown') {
   return '正在同步到 Plane 左侧项目目录，稍后可见';
  }
 } else if (sync.status === 'conflict' || sync.status === 'rejected') {
  return `Plane 视图同步受阻（${planeSyncReasonLabel(sync.reason)}）`;
 }
 return null;
}

/** Chinese one-liner per project, used by the rules engine (no model available) status answer. */
function describeProjectStatus(status: DetailedProjectStatus): string {
 const parts = [
  `「${status.name}」${PHASE_LABELS[status.phase]}`,
  `进度 ${status.done_workitems}/${status.total_workitems}`,
  `正在推进 ${status.in_progress_workitems} 项`,
  `${status.active_workers} 位成员在跑`,
  `已交付 ${status.deliverables_count} 份产物`,
 ];
 if (status.failed_workitems > 0) parts.push(`受阻 ${status.failed_workitems} 项`);
 if (status.deliverables.length) parts.push(`产物：${status.deliverables.slice(0, 3).join('、')}`);
 const syncNote = describePlaneSync(status.plane_project_id, status.plane_sync);
 if (syncNote) parts.push(syncNote);
 return `${parts.join('，')}。`;
}

const RESERVED_WORKITEM_PREFIX = '__';
const isReservedWorkitem = (workitemId: string): boolean => workitemId.startsWith(RESERVED_WORKITEM_PREFIX);
const liveBusinessWorkitems = (data: ProjectProjection): NonNullable<ProjectProjection['workitems']> =>
 (data.workitems ?? []).filter(item => !isReservedWorkitem(item.id) && item.state !== 'cancelled' && item.state !== 'superseded');

/**
 * Real runtime phase of a project, used to decide whether it is an `attach_to_existing` candidate and
 * whether the Leader handoff must keep the plan-confirmation gate.
 */
function projectPhase(data: ProjectProjection, hasDeliveryEvent: boolean): ProjectPhase {
 const business = liveBusinessWorkitems(data);
 if (hasDeliveryEvent && business.length > 0 && business.every(item => item.accepted)) return 'delivered';
 if (business.length === 0) return 'planning';
 const confirmed = Number(data.plan_confirmed_revision ?? 0);
 // A sandbox project only executes a plan the user approved: revision 0 (or a newer plan) still holds the gate.
 const awaiting = data.workspace_mode === 'sandbox_v1' && (confirmed === 0 || confirmed < Number(data.plan_revision ?? 1));
 return awaiting ? 'awaiting_plan_confirmation' : 'running';
}

/**
 * Only projects whose own lifecycle AND team lifecycle are `active` are `attach_to_existing` candidates.
 * A delivered project keeps `lifecycle = 'active'` on purpose, so it stays attachable for follow-up rounds.
 */
export async function projectSummaries(db: Database, actor: Actor, planeViewStatus?: PlaneViewStatusReader): Promise<ProjectSummary[]> {
 const rows = (await db.query(`SELECT p.id,p.team_id,p.data,p.observed_at,p.plane_project_id,
   t.name AS team_name,
   COALESCE(mp.display_name,t.leader_id) AS leader_name,
   EXISTS(SELECT 1 FROM project_events e WHERE e.tenant_id=p.tenant_id AND e.project_id=p.id AND e.kind='project_delivery_published') AS has_delivery_event,
   (SELECT count(*)::int FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
     WHERE b.tenant_id=p.tenant_id AND b.project_id=p.id AND a.writable AND b.state<>'released') AS active_workers,
   (SELECT count(*)::int FROM asset_intents i JOIN asset_transfers tr ON tr.tenant_id=i.tenant_id AND tr.intent_id=i.id
     WHERE i.tenant_id=p.tenant_id AND i.project_id=p.id AND tr.state='verified') AS deliverables_count
  FROM project_projections p
  JOIN teams t ON t.tenant_id=p.tenant_id AND t.id=p.team_id
  LEFT JOIN member_profiles mp ON mp.tenant_id=t.tenant_id AND mp.member_id=t.leader_id
  WHERE p.tenant_id=$1 AND COALESCE(p.data->>'lifecycle','active')='active' AND t.lifecycle='active'
  ORDER BY p.observed_at DESC LIMIT 200`, [actor.tenant])).rows
  .filter(row => actor.projects.includes('*') || actor.projects.includes(String(row.id)));
 const views = planeViewStatus
  ? await Promise.all(rows.map(row => planeViewStatus(actor.tenant, String(row.id)).catch(() => null)))
  : [];
 return rows.map((row, idx) => {
  const data = row.data as ProjectProjection;
  const workitems = data.workitems ?? [];
  const description = [String(data.description ?? '').slice(0, 300), ...workitems.map(item => item.title)].filter(Boolean).join(' ').trim();
  const business = liveBusinessWorkitems(data);
  const view = views[idx] ?? null;
  const dbPlaneId = row.plane_project_id === null || row.plane_project_id === undefined ? null : String(row.plane_project_id);
  const planeProjectId = dbPlaneId ?? view?.plane_project_id ?? null;
  const planeSync: PlaneSyncSummary | undefined = view ? { status: view.status, reason: view.reason, pending: view.pending } : undefined;
  return {
   id: String(row.id), name: String(data.name ?? row.id), description, status: String(data.lifecycle ?? 'active'),
   phase: projectPhase(data, Boolean(row.has_delivery_event)),
   team_id: String(row.team_id), team_name: String(row.team_name ?? ''), leader_name: String(row.leader_name ?? ''),
   open_workitems: workitems.filter(item => !item.accepted).length, recent_activity: iso(row.observed_at),
   plane_project_id: planeProjectId,
   ...(planeSync ? { plane_sync: planeSync } : {}),
   total_workitems: business.length,
   done_workitems: business.filter(item => item.accepted || item.state === 'done').length,
   in_progress_workitems: business.filter(item => item.state === 'in_progress' || item.state === 'awaiting_leader_review').length,
   failed_workitems: business.filter(item => item.state === 'failed' || item.state === 'blocked').length,
   active_workers: Number(row.active_workers ?? 0),
   deliverables_count: Number(row.deliverables_count ?? 0),
   updated_at: iso(row.observed_at),
  };
 });
}

const STATUS_EVENT_KINDS = ['plan_proposed', 'plan_confirmed', 'deliverable', 'leader_review', 'project_delivery_published'];
const STATUS_EVENT_LABELS: Record<string, string> = {
 plan_proposed: '提交执行计划', plan_confirmed: '计划已确认', deliverable: '产出交付物',
 leader_review: '统筹官复核', project_delivery_published: '项目交付发布',
};

function statusEventSummary(kind: string, data: unknown): string {
 const record = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {};
 const label = STATUS_EVENT_LABELS[kind] ?? kind;
 const detail = [record.title, record.name, record.summary, record.message, record.workitem_title, record.verdict, record.reason]
  .find(value => typeof value === 'string' && value.trim());
 return detail ? `${label}：${String(detail).trim().slice(0, 80)}` : label;
}

/** `%`/`_` in a user query must never turn into a wildcard. */
const likePattern = (value: string): string => `%${value.replace(/[\\%_]/g, match => `\\${match}`)}%`;

/**
 * Real-time project inspection used by the Superagent whenever the user asks about progress.
 * Counts are computed on live business workitems (system `__*` items, cancelled and superseded ones excluded),
 * worker occupancy comes from writable attempts, and deliverables only count verified asset versions.
 */
export async function inspectProjectsStatus(db: Database, actor: Actor, query: ProjectStatusQuery = {}, planeViewStatus?: PlaneViewStatusReader): Promise<DetailedProjectStatus[]> {
 const projectId = query.project_id?.trim() || null;
 const fuzzy = query.query?.trim() || null;
 const rows = (await db.query(`SELECT p.id,p.team_id,p.data,p.observed_at,p.plane_project_id,
   t.name AS team_name,
   COALESCE(mp.display_name,t.leader_id) AS leader_name,
   EXISTS(SELECT 1 FROM project_events e WHERE e.tenant_id=p.tenant_id AND e.project_id=p.id AND e.kind='project_delivery_published') AS has_delivery_event
  FROM project_projections p
  JOIN teams t ON t.tenant_id=p.tenant_id AND t.id=p.team_id
  LEFT JOIN member_profiles mp ON mp.tenant_id=t.tenant_id AND mp.member_id=t.leader_id
  WHERE p.tenant_id=$1 AND COALESCE(p.data->>'lifecycle','active')='active'
   AND ($2::text IS NULL OR p.id=$2)
   AND ($3::text IS NULL OR COALESCE(p.data->>'name','') ILIKE $3 OR COALESCE(p.data->>'description','') ILIKE $3)
  ORDER BY p.observed_at DESC LIMIT 10`, [actor.tenant, projectId, fuzzy ? likePattern(fuzzy) : null])).rows
  .filter(row => actor.projects.includes('*') || actor.projects.includes(String(row.id)));
 if (rows.length === 0) return [];
 const ids = rows.map(row => String(row.id));
 const [workerRows, deliverableRows, ownerRows, eventRows, views] = await Promise.all([
  db.query(`SELECT b.project_id,count(*)::int AS active_workers
    FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
    WHERE a.tenant_id=$1 AND a.writable AND b.project_id=ANY($2::text[]) AND b.state<>'released'
    GROUP BY b.project_id`, [actor.tenant, ids]),
  db.query(`SELECT i.project_id,count(*)::int AS deliverables_count,array_agg(i.declared_name ORDER BY tr.created_at DESC) AS names
    FROM asset_intents i JOIN asset_transfers tr ON tr.tenant_id=i.tenant_id AND tr.intent_id=i.id
    WHERE i.tenant_id=$1 AND i.project_id=ANY($2::text[]) AND tr.state='verified'
    GROUP BY i.project_id`, [actor.tenant, ids]),
  db.query(`SELECT b.project_id,b.workitem_id,COALESCE(mp.display_name,b.member_id) AS owner_name
    FROM bindings b LEFT JOIN member_profiles mp ON mp.tenant_id=b.tenant_id AND mp.member_id=b.member_id
    WHERE b.tenant_id=$1 AND b.project_id=ANY($2::text[]) AND b.state<>'released'`, [actor.tenant, ids]),
  db.query(`SELECT project_id,kind,data,created_at FROM (
     SELECT project_id,kind,data,created_at,row_number() OVER (PARTITION BY project_id ORDER BY seq DESC) AS rn
      FROM project_events WHERE tenant_id=$1 AND project_id=ANY($2::text[]) AND kind=ANY($3::text[])
    ) ranked WHERE rn<=5 ORDER BY project_id,rn`, [actor.tenant, ids, STATUS_EVENT_KINDS]),
  planeViewStatus ? Promise.all(ids.map(pid => planeViewStatus(actor.tenant, pid).catch(() => null))) : Promise.resolve([]),
 ]);
 const workers = new Map(workerRows.rows.map(row => [String(row.project_id), Number(row.active_workers ?? 0)]));
 const deliverables = new Map(deliverableRows.rows.map(row => [String(row.project_id), {
  count: Number(row.deliverables_count ?? 0),
  names: (Array.isArray(row.names) ? row.names.map(String) : []).slice(0, 5),
 }]));
 const owners = new Map<string, string>();
 for (const row of ownerRows.rows) owners.set(`${String(row.project_id)}::${String(row.workitem_id)}`, String(row.owner_name ?? ''));
 const events = new Map<string, ProjectStatusEvent[]>();
 for (const row of eventRows.rows) {
  const key = String(row.project_id);
  const list = events.get(key) ?? [];
  list.push({ kind: String(row.kind), at: iso(row.created_at), summary: statusEventSummary(String(row.kind), row.data) });
  events.set(key, list);
 }
 return rows.map((row, idx) => {
  const projectId = String(row.id), data = row.data as ProjectProjection;
  const business = liveBusinessWorkitems(data);
  const delivery = deliverables.get(projectId);
  const view = views[idx] ?? null;
  const dbPlaneId = row.plane_project_id === null || row.plane_project_id === undefined ? null : String(row.plane_project_id);
  const planeProjectId = dbPlaneId ?? view?.plane_project_id ?? null;
  const planeSync: PlaneSyncSummary | undefined = view ? { status: view.status, reason: view.reason, pending: view.pending } : undefined;
  return {
   project_id: projectId,
   plane_project_id: planeProjectId,
   ...(planeSync ? { plane_sync: planeSync } : {}),
   name: String(data.name ?? projectId), description: String(data.description ?? '').slice(0, 600),
   phase: projectPhase(data, Boolean(row.has_delivery_event)), lifecycle: String(data.lifecycle ?? 'active'),
   team_id: String(row.team_id), team_name: row.team_name === null || row.team_name === undefined ? null : String(row.team_name),
   leader_name: row.leader_name === null || row.leader_name === undefined ? null : String(row.leader_name),
   total_workitems: business.length,
   done_workitems: business.filter(item => item.accepted || item.state === 'done').length,
   in_progress_workitems: business.filter(item => item.state === 'in_progress' || item.state === 'awaiting_leader_review').length,
   failed_workitems: business.filter(item => item.state === 'failed' || item.state === 'blocked').length,
   ready_workitems: business.filter(item => !item.accepted && item.state === 'ready').length,
   active_workers: workers.get(projectId) ?? 0,
   deliverables_count: delivery?.count ?? 0,
   deliverables: delivery?.names ?? [],
   workitems: business.map(item => ({
    id: item.id, title: item.title, state: item.state, accepted: Boolean(item.accepted),
    owner_name: owners.get(`${projectId}::${item.id}`) ?? null,
   })),
   recent_events: events.get(projectId) ?? [],
   updated_at: iso(row.observed_at),
  };
 });
}

/** Card projection shared by every reply that should deep-link into a project home. */
export function projectStatusCard(status: DetailedProjectStatus): ProjectStatusCard {
 return {
  project_id: status.project_id, plane_project_id: status.plane_project_id,
  ...(status.plane_sync ? { plane_sync: status.plane_sync } : {}),
  name: status.name, phase: status.phase,
  team_id: status.team_id, team_name: status.team_name, leader_name: status.leader_name,
  total_workitems: status.total_workitems, done_workitems: status.done_workitems,
  in_progress_workitems: status.in_progress_workitems, failed_workitems: status.failed_workitems,
  active_workers: status.active_workers, deliverables_count: status.deliverables_count, updated_at: status.updated_at,
 };
}

/** Card from the cheaper interview summary, used on decision turns where live detail is not needed. */
export function projectSummaryCard(project: ProjectSummary): ProjectStatusCard {
 return {
  project_id: project.id, plane_project_id: project.plane_project_id ?? null,
  ...(project.plane_sync ? { plane_sync: project.plane_sync } : {}),
  name: project.name,
  phase: project.phase ?? (project.status as ProjectPhase), team_id: project.team_id,
  team_name: project.team_name ?? null, leader_name: project.leader_name ?? null,
  total_workitems: project.total_workitems ?? project.open_workitems,
  done_workitems: project.done_workitems ?? 0, in_progress_workitems: project.in_progress_workitems ?? 0,
  failed_workitems: project.failed_workitems ?? 0, active_workers: project.active_workers ?? 0,
  deliverables_count: project.deliverables_count ?? 0, updated_at: project.updated_at ?? project.recent_activity ?? null,
 };
}
/**
 * Team digest for routing: leader identity, aggregated specialty tags (persona tags + active skills, top 8),
 * roster water level and current load. Every join is a LEFT JOIN / scalar subquery so a team without
 * `member_profiles` or `member_skills` rows still yields a usable summary.
 */
export async function teamSummaries(db: Database, actor: Actor): Promise<TeamSummary[]> {
 const rows = (await db.query(`SELECT t.id,t.name,t.leader_id,
  COALESCE(mp.display_name,t.leader_id) AS leader_name,
  (SELECT count(*)::int FROM members m WHERE m.tenant_id=t.tenant_id AND m.team_id=t.id) AS member_count,
  (SELECT count(*)::int FROM members m JOIN member_profiles mp2 ON mp2.tenant_id=m.tenant_id AND mp2.member_id=m.id
    WHERE m.tenant_id=t.tenant_id AND m.team_id=t.id AND NOT mp2.is_blank_slate) AS specialist_count,
  (SELECT count(*)::int FROM members m LEFT JOIN member_profiles mp2 ON mp2.tenant_id=m.tenant_id AND mp2.member_id=m.id
    WHERE m.tenant_id=t.tenant_id AND m.team_id=t.id AND COALESCE(mp2.is_blank_slate,true)) AS blank_slate_count,
  (SELECT count(*)::int FROM project_projections p WHERE p.tenant_id=t.tenant_id AND p.team_id=t.id) AS project_count,
  (SELECT count(*)::int FROM project_projections p WHERE p.tenant_id=t.tenant_id AND p.team_id=t.id AND COALESCE(p.data->>'lifecycle','active')='active') AS active_project_count,
  (SELECT count(*)::int FROM bindings b JOIN project_projections p ON p.tenant_id=b.tenant_id AND p.id=b.project_id
    WHERE b.tenant_id=t.tenant_id AND p.team_id=t.id AND b.state<>'released') AS open_bindings,
  COALESCE((SELECT json_agg(p.data->>'name') FROM project_projections p WHERE p.tenant_id=t.tenant_id AND p.team_id=t.id AND p.data->>'name' IS NOT NULL),'[]'::json) AS project_names,
  COALESCE((SELECT json_agg(counted.tag ORDER BY counted.cnt DESC,counted.tag) FROM (
    SELECT tag,count(*)::int AS cnt FROM (
      SELECT unnest(COALESCE(mp2.specialty_tags,'{}'::text[])) AS tag
        FROM members m2 JOIN member_profiles mp2 ON mp2.tenant_id=m2.tenant_id AND mp2.member_id=m2.id
       WHERE m2.tenant_id=t.tenant_id AND m2.team_id=t.id
      UNION ALL
      SELECT ms.category FROM members m3 JOIN member_skills ms ON ms.tenant_id=m3.tenant_id AND ms.member_id=m3.id
       WHERE m3.tenant_id=t.tenant_id AND m3.team_id=t.id AND ms.status='active'
      UNION ALL
      SELECT ms.name FROM members m4 JOIN member_skills ms ON ms.tenant_id=m4.tenant_id AND ms.member_id=m4.id
       WHERE m4.tenant_id=t.tenant_id AND m4.team_id=t.id AND ms.status='active'
    ) raw WHERE length(btrim(tag))>0 GROUP BY tag
  ) counted),'[]'::json) AS specialty_tags
  FROM teams t
  LEFT JOIN member_profiles mp ON mp.tenant_id=t.tenant_id AND mp.member_id=t.leader_id
  WHERE t.tenant_id=$1 AND t.lifecycle='active' AND ($2::boolean OR EXISTS (SELECT 1 FROM project_projections p WHERE p.tenant_id=t.tenant_id AND p.team_id=t.id AND p.id=ANY($3::text[]))) ORDER BY t.created_at`, [actor.tenant, actor.projects.includes('*'), actor.projects])).rows;
 return rows.map(row => {
  const projectNames = Array.isArray(row.project_names) ? row.project_names.map(String) : [];
  const tags = Array.isArray(row.specialty_tags) ? row.specialty_tags.map(String) : [];
  const expertise = [...new Set([String(row.name), ...tags.slice(0, 8), ...projectNames.slice(0, 5)].map(value => value.trim()).filter(Boolean))];
  return {
   id: String(row.id), name: String(row.name), leader_id: String(row.leader_id ?? ''), leader_name: String(row.leader_name ?? ''),
   expertise, member_count: Number(row.member_count), specialist_count: Number(row.specialist_count ?? 0),
   blank_slate_count: Number(row.blank_slate_count ?? 0), project_count: Number(row.project_count),
   active_project_count: Number(row.active_project_count ?? 0), open_bindings: Number(row.open_bindings ?? 0),
  };
 });
}

const decisionRow = (row: DbRow): DecisionRecord => ({
 id: String(row.id), tenant_id: String(row.tenant_id), conversation_id: String(row.conversation_id), message_id: String(row.message_id),
 actor: String(row.actor), intent: row.intent as DecisionIntent, decision: row.decision as DecisionKind,
 project_id: row.project_id === null ? null : String(row.project_id), team_choice: row.team_choice === null ? null : row.team_choice as TeamChoice,
 team_id: row.team_id === null ? null : String(row.team_id), proposed_project_name: row.proposed_project_name === null ? null : String(row.proposed_project_name),
 rationale: String(row.rationale), confidence: Number(row.confidence), requires_user_confirm: Boolean(row.requires_user_confirm),
 alternatives: Array.isArray(row.alternatives) ? row.alternatives as DecisionAlternative[] : [],
 status: row.status as DecisionStatus, override_reason: row.override_reason === null ? null : String(row.override_reason),
 command_id: row.command_id === null ? null : String(row.command_id), application_error: row.application_error === null ? null : String(row.application_error),
 engine: (row.engine === 'pi' ? 'pi' : 'rules') as DecisionEngine,
 fallback_reason: row.fallback_reason === null || row.fallback_reason === undefined ? null : String(row.fallback_reason),
 reply_text: row.reply_text === null || row.reply_text === undefined ? null : String(row.reply_text),
 project_brief: row.project_brief && typeof row.project_brief === 'object' ? row.project_brief as ProjectBrief : null,
 handoff_summary: row.handoff_summary === null || row.handoff_summary === undefined ? null : String(row.handoff_summary),
 superseded_by: row.superseded_by === null || row.superseded_by === undefined ? null : String(row.superseded_by),
 confirm_key: row.confirm_key === null || row.confirm_key === undefined ? null : String(row.confirm_key),
 created_at: iso(row.created_at), updated_at: iso(row.updated_at),
});

function acceptableRationale(value: string, text: string): boolean {
 const v = value.trim();
 return v.length > 0 && v.length <= 500 && /[\u4e00-\u9fff]/.test(v) && !v.includes(text) && !/sk-[A-Za-z0-9]|api[_-]?key/i.test(v);
}

async function loadOwnedDecision(db: Database, actor: { tenant: string; id: string }, decisionId: string, lock = false): Promise<DbRow> {
 const row = (await db.query(`SELECT d.* FROM decisions d JOIN conversations c ON c.tenant_id=d.tenant_id AND c.id=d.conversation_id
  WHERE d.tenant_id=$1 AND d.id=$2 AND c.created_by=$3${lock ? ' FOR UPDATE OF d' : ''}`, [actor.tenant, decisionId, actor.id])).rows[0];
 requireRule(row, 'decision_not_found');
 return row;
}
async function recentConversationMessages(db: Database, actor: { tenant: string }, conversationId: string): Promise<{ role: string; content: string }[]> {
 // Hard isolation invariant: the Superagent never sees a Leader handoff turn or a Leader reply.
 const rows = (await db.query(`SELECT role,content FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND handoff_id IS NULL AND role IN ('user','superagent') ORDER BY seq DESC LIMIT 10`, [actor.tenant, conversationId])).rows;
 return rows.reverse().map(row => ({ role: String(row.role), content: String(row.content) }));
}
/**
 * The single unconfirmed proposal the Superagent may confirm or revise on the next user turn.
 * Only decisions raised after the last terminal boundary (an accepted decision or an ended handoff) count;
 * anything already executed, superseded or bound to a command is history.
 */
export async function loadLatestPendingDecision(db: Database, tenant: string, conversationId: string): Promise<PendingDecisionSummary | null> {
 const row = (await db.query(`SELECT d.id,d.decision,d.project_id,d.team_choice,d.team_id,d.proposed_project_name,d.rationale,
   p.data->>'name' AS project_name, t.name AS team_name
  FROM decisions d
  LEFT JOIN project_projections p ON p.tenant_id=d.tenant_id AND p.id=d.project_id
  LEFT JOIN teams t ON t.tenant_id=d.tenant_id AND t.id=COALESCE(d.team_id,p.team_id)
  WHERE d.tenant_id=$1 AND d.conversation_id=$2
   AND d.status IN ('proposed','overridden')
   AND d.command_id IS NULL
   AND d.decision <> 'ask_user'
   AND d.superseded_by IS NULL
   AND d.created_at > GREATEST(
    COALESCE((SELECT max(cd.created_at) FROM decisions cd WHERE cd.tenant_id=d.tenant_id AND cd.conversation_id=d.conversation_id AND cd.status='accepted'),to_timestamp(0)),
    COALESCE((SELECT max(h.ended_at) FROM conversation_handoffs h WHERE h.tenant_id=d.tenant_id AND h.conversation_id=d.conversation_id AND h.state='ended'),to_timestamp(0)))
  ORDER BY d.created_at DESC,d.id DESC LIMIT 1`, [tenant, conversationId])).rows[0];
 if (!row) return null;
 const projectName = row.project_name ?? row.proposed_project_name;
 return {
  id: String(row.id), decision: row.decision as DecisionKind,
  project_id: row.project_id === null || row.project_id === undefined ? null : String(row.project_id),
  project_name: projectName === null || projectName === undefined ? null : String(projectName),
  team_choice: row.team_choice === null || row.team_choice === undefined ? null : row.team_choice as TeamChoice,
  team_id: row.team_id === null || row.team_id === undefined ? null : String(row.team_id),
  team_name: row.team_name === null || row.team_name === undefined ? null : String(row.team_name),
  proposed_project_name: row.proposed_project_name === null || row.proposed_project_name === undefined ? null : String(row.proposed_project_name),
  rationale: String(row.rationale),
 };
}
interface ProposalSource {
 proposal: DecisionProposal | null; engine: DecisionEngine; fallbackReason: string | null; degradeReason: string | null;
 assistantText: string | null; traces: SuperagentToolTrace[]; attempts: number | null;
 inquiryAnswer?: { project_ids: string[]; summary?: string } | null;
}
interface TurnContext { pendingDecision: PendingDecisionSummary | null; stagedAttachments: { id: string; name: string; byte_length: number | null }[] }
async function proposeWithEngine(runtime: DecisionRuntime, actor: Actor, input: { conversationId: string; messageId: string; text: string; projects: ProjectSummary[]; teams: TeamSummary[] } & TurnContext, stream?: StreamingReply, signal?: AbortSignal): Promise<ProposalSource> {
 const rules = (): DecisionProposal => proposeDecision({ text: input.text, projects: input.projects, teams: input.teams });
 const configured = runtime.superagent;
 if (configured?.engine === 'pi') {
  try {
   const recentMessages = await recentConversationMessages(runtime.db, actor, input.conversationId);
   // Every hook is best-effort: a failed stream write must never fail the decision itself.
   const hooks: SuperagentHooks | undefined = stream || signal ? {
    ...(stream ? {
     onDelta: (delta: string) => stream.push(delta),
     onThinkingDelta: (delta: string) => stream.pushThinking(delta),
     onToolStart: (event: SuperagentToolStartEvent) => stream.pushToolStart({ toolCallId: event.toolCallId, tool: event.tool, label: event.label, ...(event.summary ? { summary: event.summary } : {}) }),
     onToolEnd: (event: SuperagentToolEndEvent) => stream.pushToolEnd({
      toolCallId: event.toolCallId, tool: event.tool, label: event.label, outcome: event.outcome,
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
      ...(event.summary ? { summary: event.summary } : {}),
     }),
    } : {}),
    ...(signal ? { signal } : {}),
   } : undefined;
   const planeStatus = runtime.planeViewStatus ? (tenant: string, projectId: string) => runtime.planeViewStatus!(tenant, projectId) : undefined;
   const outcome: SuperagentOutcome = await configured.runner.decide({
    tenant: actor.tenant, conversationId: input.conversationId, messageId: input.messageId, text: input.text,
    projects: input.projects, teams: input.teams, recentMessages, pendingDecision: input.pendingDecision,
    stagedAttachments: input.stagedAttachments,
    // The model reads live progress through the host, never by touching the database itself.
    inspectProjectStatus: (query: ProjectStatusQuery) => inspectProjectsStatus(runtime.db, actor, query, planeStatus),
   }, hooks);
   if (!outcome.proposal && !outcome.inquiryAnswer) throw new SuperagentFallback('proposal_missing');
   return {
    proposal: outcome.proposal, engine: 'pi', fallbackReason: null, degradeReason: outcome.degradeReason,
    assistantText: outcome.assistantText, traces: outcome.traces, attempts: outcome.attempts ?? 1,
    inquiryAnswer: outcome.inquiryAnswer ?? null,
   };
  } catch (error) {
   return { proposal: rules(), engine: 'rules', fallbackReason: error instanceof SuperagentFallback ? error.reason : 'superagent_failed', degradeReason: null, assistantText: null, traces: [], attempts: null, inquiryAnswer: null };
  }
 }
 return { proposal: rules(), engine: 'rules', fallbackReason: configured?.engine === 'rules' ? configured.fallbackReason : null, degradeReason: null, assistantText: null, traces: [], attempts: null, inquiryAnswer: null };
}

/** The brief the Leader receives; falls back to the user's own words when the model omitted it. */
function briefFor(proposal: DecisionProposal, text: string): ProjectBrief {
 const name = proposal.project_brief?.name?.trim() || proposal.proposed_project_name?.trim() || suggestProjectName(text);
 const description = proposal.project_brief?.description?.trim() || text.trim();
 return {
  name: name.slice(0, 120), description: description.slice(0, 4000),
  ...(proposal.project_brief?.objectives?.length ? { objectives: proposal.project_brief.objectives.slice(0, 10) } : {}),
  ...(proposal.project_brief?.constraints?.length ? { constraints: proposal.project_brief.constraints.slice(0, 10) } : {}),
 };
}

/** A pure status/information turn: answered in the bubble, never recorded as a decision. */
interface DecisionInquiry { reply: string; project_cards: ProjectStatusCard[] }
interface DecisionCreation {
 decision: DecisionRecord | null; confirmDecisionId: string | null; assistantText: string | null;
 inquiry: DecisionInquiry | null; projects: ProjectSummary[] | null;
}

/** Live-detail answer for the rules engine, which has no model to write prose for it. */
async function ruleStatusInquiry(runtime: DecisionRuntime, actor: Actor, text: string, projects: ProjectSummary[]): Promise<DecisionInquiry | null> {
 const scored = projects.map(project => projectScore(text, project)).filter(item => item.score > 0).sort((a, b) => b.score - a.score);
 const referenced = (scored.length ? scored.map(item => item.project) : projects).slice(0, 5);
 const ids = referenced.map(item => item.id);
 const planeStatus = runtime.planeViewStatus ? (tenant: string, projectId: string) => runtime.planeViewStatus!(tenant, projectId) : undefined;
 const detailed = (await inspectProjectsStatus(runtime.db, actor, {}, planeStatus).catch(() => [])).filter(item => ids.includes(item.project_id));
 const cards = (detailed.length ? detailed.map(projectStatusCard) : referenced.map(projectSummaryCard)).slice(0, 10);
 if (cards.length === 0) return null;
 const lines = detailed.length ? detailed.map(describeProjectStatus) : referenced.map(project => `「${project.name}」${PHASE_LABELS[project.phase ?? (project.status as ProjectPhase)]}，进度 ${project.done_workitems ?? 0}/${project.total_workitems ?? project.open_workitems}。`);
 return {
  reply: [`我看了下现在的项目情况：`, ...lines].join('\n').slice(0, 2000),
  project_cards: cards,
 };
}

/**
 * Cards for a model-authored status answer. Only the projects the model actually named earn a card: an
 * answer with no project ids (`answer_inquiry({ project_ids: [] })`, e.g. a greeting or a capability
 * question) must not attach every existing project underneath the bubble. `ruleStatusInquiry` builds its
 * own cards, so rules-engine status answers are unaffected.
 */
function inquiryCards(projects: ProjectSummary[], projectIds: readonly string[]): ProjectStatusCard[] {
 if (projectIds.length === 0) return [];
 const wanted = projects.filter(item => projectIds.includes(item.id));
 return (wanted.length ? wanted : projects).slice(0, 10).map(projectSummaryCard);
}

/** Query-only steps are worth showing; internal decision plumbing is not. */
const USER_VISIBLE_STEP_TOOLS = new Set(['get_project_status', 'list_projects', 'list_teams', 'answer_inquiry']);
function userVisibleSteps(steps: ProcessStepRecord[]): ProcessStepRecord[] {
 return steps.filter(step => USER_VISIBLE_STEP_TOOLS.has(step.tool)).slice(0, 12);
}

async function createOrLoadDecision(runtime: DecisionRuntime, actor: Actor, input: { conversationId: string; messageId: string; text: string; allowConfirm: boolean } & TurnContext, stream?: StreamingReply, signal?: AbortSignal): Promise<DecisionCreation> {
 const existing = (await runtime.db.query('SELECT * FROM decisions WHERE tenant_id=$1 AND message_id=$2', [actor.tenant, input.messageId])).rows[0];
 if (existing) return { decision: decisionRow(existing), confirmDecisionId: null, assistantText: null, inquiry: null, projects: null };
 const planeStatus = runtime.planeViewStatus ? (tenant: string, projectId: string) => runtime.planeViewStatus!(tenant, projectId) : undefined;
 const [projects, teams] = await Promise.all([projectSummaries(runtime.db, actor, planeStatus), teamSummaries(runtime.db, actor)]);
 // Rules engine: a read-only status question is answered directly instead of recording a noisy decision.
 if (runtime.superagent?.engine !== 'pi' && projects.length > 0 && isPureStatusInquiry(input.text)) {
  const inquiry = await ruleStatusInquiry(runtime, actor, input.text, projects);
  if (inquiry) return { decision: null, confirmDecisionId: null, assistantText: null, inquiry, projects };
 }
 const source = await proposeWithEngine(runtime, actor, { ...input, projects, teams }, stream, signal);
 const modelProposal = source.proposal;
 if (!modelProposal) {
  // The model answered a status question with `answer_inquiry`: no decision row, just the answer + cards.
  const answer = source.inquiryAnswer ?? { project_ids: [] };
  const cards = inquiryCards(projects, answer.project_ids);
  const assistantText = source.assistantText?.trim() ?? '';
  const reply = assistantText || answer.summary?.trim() || (cards.length ? `我看了下现在的项目情况：${cards.map(card => `「${card.name}」${PHASE_LABELS[card.phase]}，进度 ${card.done_workitems}/${card.total_workitems}`).join('；')}。` : '目前还没有正在运行的项目。');
  return { decision: null, confirmDecisionId: null, assistantText: source.assistantText ?? null, inquiry: { reply: reply.slice(0, 2000), project_cards: cards }, projects };
 }
 const confirmDecisionId = modelProposal.confirm_decision_id ?? null;
 // The model confirmed the pending proposal: no new decision row is written, the host executes that one.
 if (confirmDecisionId && input.allowConfirm) return { decision: null, confirmDecisionId, assistantText: source.assistantText ?? null, inquiry: null, projects };
 const proposal = { ...modelProposal, intent: intentOf(input.text, modelProposal.decision) };
 const replyText = source.assistantText && source.assistantText.trim() ? source.assistantText.trim().slice(0, 2000) : null;
 const brief = proposal.decision === 'new_project' ? briefFor(proposal, input.text) : null;
 const handoffSummary = proposal.decision === 'attach_to_existing' ? (proposal.handoff_summary?.trim() || input.text.trim()).slice(0, 800) : null;
 const decisionId=id();
 const inserted=await runtime.db.transaction(async c=>{
  const result=await c.query(`INSERT INTO decisions(tenant_id,id,conversation_id,message_id,actor,intent,decision,project_id,team_choice,team_id,proposed_project_name,rationale,confidence,requires_user_confirm,alternatives,status,application_error,engine,fallback_reason,reply_text,project_brief,handoff_summary,attempts)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'proposed',$16,$17,$18,$19,$20,$21,$22) ON CONFLICT(tenant_id,message_id) DO NOTHING RETURNING *`,
   [actor.tenant, decisionId, input.conversationId, input.messageId, actor.id, proposal.intent, proposal.decision, proposal.project_id, proposal.team_choice, proposal.team_id, proposal.proposed_project_name ?? brief?.name ?? null, proposal.rationale, proposal.confidence, proposal.requires_user_confirm, JSON.stringify(proposal.alternatives), source.degradeReason, source.engine, source.fallbackReason, replyText, brief === null ? null : JSON.stringify(brief), handoffSummary, source.attempts ?? 1]);
  if(result.rows[0]) {
   await prepareConversationEvents(c,actor.tenant,input.conversationId);
   // Option C: only the newest proposal is actionable; anything older and unconfirmed is superseded.
   const superseded=(await c.query(`UPDATE decisions SET status='superseded',superseded_by=$4,updated_at=clock_timestamp(),revision=revision+1
    WHERE tenant_id=$1 AND conversation_id=$2 AND status IN ('proposed','overridden') AND command_id IS NULL AND id<>$3 RETURNING *`,[actor.tenant,input.conversationId,decisionId,decisionId])).rows;
   for(const old of superseded){
    await appendConversationEvent(c,actor.tenant,input.conversationId,'decision.updated',{decision_id:String(old.id),revision:Number(old.revision),decision:old.decision,intent:old.intent,status:'superseded',superseded_by:decisionId,project_id:old.project_id,team_id:old.team_id,rationale:old.rationale});
   }
   const projectRef=proposal.project_id??(proposal.decision==='new_project'?`conversation-${decisionId}`:`conversation-${input.conversationId}`);
   // attempts is persisted on the decisions row (migration 008); null means the rules engine ran.
   await appendEvent(c,{tenant:actor.tenant,actor:actor.id,correlation:`decision:${decisionId}`},projectRef,'decision.recorded',{decision_id:decisionId,revision:1,decision:proposal.decision,intent:proposal.intent,status:'proposed',project_id:proposal.project_id,team_id:proposal.team_id,requires_user_confirm:proposal.requires_user_confirm,engine:source.engine,fallback_reason:source.fallbackReason,attempts:source.attempts,tool_calls:source.traces});
   await appendConversationEvent(c,actor.tenant,input.conversationId,'decision.recorded',{decision_id:decisionId,decision:proposal.decision,intent:proposal.intent,status:'proposed',project_id:proposal.project_id,team_id:proposal.team_id,rationale:proposal.rationale,requires_user_confirm:proposal.requires_user_confirm,project_brief:brief,handoff_summary:handoffSummary,engine:source.engine,fallback_reason:source.fallbackReason,attempts:source.attempts});
  }
  return result;
 });
 let row = inserted.rows[0] ?? (await runtime.db.query('SELECT * FROM decisions WHERE tenant_id=$1 AND message_id=$2', [actor.tenant, input.messageId])).rows[0];
 requireRule(row, 'decision_not_found');
 if (inserted.rows[0] && runtime.rationaleEnhancer && source.engine === 'rules') {
  try {
   const polished = await runtime.rationaleEnhancer({ text: input.text, proposal });
   if (acceptableRationale(polished, input.text)) row = (await runtime.db.query('UPDATE decisions SET rationale=$3,updated_at=clock_timestamp(),revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND status=\'proposed\' RETURNING *', [actor.tenant, row.id, polished.trim()])).rows[0] ?? row;
  } catch { /* model polishing is optional; keep the rule rationale */ }
 }
 return { decision: decisionRow(row), confirmDecisionId: null, assistantText: source.assistantText ?? null, inquiry: null, projects };
}
async function ensureTeam(runtime: DecisionRuntime, actor: Actor, decision: DecisionRecord, text: string): Promise<{ teamId: string; teamChoice: TeamChoice }> {
 if (decision.team_id) {
  const found = (await runtime.db.query("SELECT 1 FROM teams WHERE tenant_id=$1 AND id=$2 AND lifecycle='active'", [actor.tenant, decision.team_id])).rows[0];
  if (found) return { teamId: decision.team_id, teamChoice: decision.team_choice ?? 'reuse' };
 }
 requireRule(actor.projects.includes('*') || actor.canCreateProjects === true, 'project_creation_forbidden');
 const teamName = suggestTeamName(text);
 const created = await runtime.repo.createTeam({ tenant: actor.tenant, actor: actor.id, correlation: `decision:${decision.id}` }, teamName, {
  teamId: `team-${decision.id}`, leaderId: `leader-${decision.id}`, memberId: `member-${decision.id}`,
 });
 return { teamId: created.teamId, teamChoice: 'create' };
}
async function applyNewProject(runtime: DecisionRuntime, actor: Actor, decision: DecisionRecord, options: { text?: string; preserveStatus: boolean }): Promise<DecisionRecord> {
 const message = (await runtime.db.query('SELECT content FROM conversation_messages WHERE tenant_id=$1 AND id=$2', [actor.tenant, decision.message_id])).rows[0];
 const text = options.text ?? String(message?.content ?? '');
 requireRule(actor.projects.includes('*') || actor.canCreateProjects === true, 'project_creation_forbidden');
 const team = await ensureTeam(runtime, actor, decision, text);
 const projectId = decision.project_id ?? `conversation-${decision.id}`;
 const name = decision.proposed_project_name ?? suggestProjectName(text);
 const existing = (await runtime.db.query('SELECT 1 FROM project_projections WHERE tenant_id=$1 AND id=$2', [actor.tenant, projectId])).rows[0];
 let commandId = decision.command_id;
 if (!existing) {
  const command = await runtime.submit(actor, projectId, { kind: 'CreateProject', payload: { user_choice: 'new', team_id: team.teamId, name, ...(text ? { initial_message: text.slice(0, 8000) } : {}) } }, `decision:${decision.id}`);
  commandId = String(command.id);
 }
 const status: DecisionStatus = options.preserveStatus ? 'overridden' : 'accepted';
 const updated = await runtime.db.query(`UPDATE decisions SET project_id=$3,team_id=$4,team_choice=$5,proposed_project_name=$6,command_id=$7,status=$8,application_error=NULL,updated_at=clock_timestamp(),revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING *`,
  [actor.tenant, decision.id, projectId, team.teamId, team.teamChoice, name, commandId, status]);
 await runtime.db.query('UPDATE conversation_messages SET project_ref=$3 WHERE tenant_id=$1 AND id=$2', [actor.tenant, decision.message_id, projectId]);
 return decisionRow(updated.rows[0]!);
}
async function attachProject(runtime: DecisionRuntime, actor: Actor, decision: DecisionRecord): Promise<DecisionRecord> {
 requireRule(decision.project_id, 'project_id_required');
 requireRule(actor.projects.includes('*') || actor.projects.includes(decision.project_id), 'project_forbidden');
 const project = (await runtime.db.query('SELECT id,team_id FROM project_projections WHERE tenant_id=$1 AND id=$2', [actor.tenant, decision.project_id])).rows[0];
 requireRule(project, 'project_not_found');
 const updated = await runtime.db.query('UPDATE decisions SET team_id=$3,team_choice=$4,updated_at=clock_timestamp(),revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING *', [actor.tenant, decision.id, String(project.team_id), 'reuse']);
 await runtime.db.query('UPDATE conversation_messages SET project_ref=$3 WHERE tenant_id=$1 AND id=$2', [actor.tenant, decision.message_id, decision.project_id]);
 return decisionRow(updated.rows[0]!);
}
async function degradeToAsk(runtime: DecisionRuntime, actor: Actor, decision: DecisionRecord, error: unknown): Promise<DecisionRecord> {
 const reason = error instanceof Error ? error.message : 'decision_failed';
 const rationale = reason === 'project_creation_forbidden'
  ? '当前账号没有创建项目或团队的权限，需要你选择已有项目，或联系管理员开通权限。'
  : '自动归属没有完成，需要你确认项目后再继续，我不会擅自改动现有项目。';
 const planeStatus = runtime.planeViewStatus ? (tenant: string, projectId: string) => runtime.planeViewStatus!(tenant, projectId) : undefined;
 const candidates = (await projectSummaries(runtime.db, actor, planeStatus)).slice(0, 5).map(project => ({ project_id: project.id, name: project.name, team_id: project.team_id, decision: 'attach_to_existing' as const, reason: '现有项目候选' }));
 const updated = await runtime.db.query(`UPDATE decisions SET decision='ask_user',intent='clarify',project_id=NULL,team_id=NULL,team_choice=NULL,proposed_project_name=NULL,requires_user_confirm=true,rationale=$3,alternatives=$5,status='proposed',application_error=$4,reply_text=NULL,updated_at=clock_timestamp(),revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING *`, [actor.tenant, decision.id, rationale, reason, JSON.stringify(candidates)]);
 return decisionRow(updated.rows[0]!);
}
async function ensureReply(runtime: DecisionRuntime, actor: Actor, decision: DecisionRecord, messageId?: string, metadata?: Record<string, unknown> | null): Promise<void> {
 const projectName = decision.project_id
  ? String((await runtime.db.query('SELECT COALESCE(data->>\'name\',$2) AS name FROM project_projections WHERE tenant_id=$1 AND id=$3', [actor.tenant, decision.project_id, decision.project_id])).rows[0]?.name ?? decision.proposed_project_name ?? decision.project_id)
  : decision.proposed_project_name;
 const next = decision.decision === 'new_project'
  ? (decision.status === 'accepted'
    ? `下一步：已按你的确认立项${projectName ? `「${projectName}」` : ''}，可以打开项目页查看计划与执行进展。`
    : '下一步：点击下方「确认并转接 Leader」即可立项并开始规划，也可以直接告诉我更换项目或团队。')
  : decision.decision === 'attach_to_existing'
   ? (decision.status === 'accepted'
    ? `下一步：已转接项目${projectName ? `「${projectName}」` : ''}的团队统筹官，直接说出你的要求即可。`
    : '下一步：点击下方「确认并转接 Leader」即可连线项目统筹官处理，也可以直接告诉我换个项目。')
   : '下一步：请选择归属项目，或补充预算、资源范围后再继续。';
 const attachedProject = decision.decision === 'attach_to_existing' && decision.status === 'proposed' ? null : decision.project_id;
 const content = (decision.reply_text && decision.reply_text.trim() ? decision.reply_text.trim() : `${decision.rationale}\n${next}`).slice(0, 2000), clientMessageId = `superagent:${decision.message_id}`, key = `superagent:${decision.id}`, payloadDigest = digest({ decision_id: decision.id, content });
 await runtime.db.transaction(async c => {
  const conversation = await c.query('SELECT id FROM conversations WHERE tenant_id=$1 AND id=$2 AND created_by=$3 FOR UPDATE', [actor.tenant, decision.conversation_id, actor.id]);
  requireRule(conversation.rows[0], 'conversation_not_found');
  await prepareConversationEvents(c, actor.tenant, decision.conversation_id);
  const command = (await c.query(`INSERT INTO conversation_commands(tenant_id,id,conversation_id,actor_id,idempotency_key,payload_digest,status)
   VALUES($1,$2,$3,$4,$5,$6,'confirmed') ON CONFLICT(tenant_id,conversation_id,actor_id,idempotency_key) DO NOTHING RETURNING *`, [actor.tenant, id(), decision.conversation_id, actor.id, key, payloadDigest])).rows[0]
   ?? (await c.query('SELECT * FROM conversation_commands WHERE tenant_id=$1 AND conversation_id=$2 AND actor_id=$3 AND idempotency_key=$4', [actor.tenant, decision.conversation_id, actor.id, key])).rows[0];
  requireRule(command, 'conversation_command_not_found');
  const existing = messageId
   ? (await c.query('SELECT * FROM conversation_messages WHERE tenant_id=$1 AND id=$2', [actor.tenant, messageId])).rows[0]
   : (await c.query('SELECT * FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND client_message_id=ANY($3::text[])', [actor.tenant, decision.conversation_id, [clientMessageId, `superagent:${decision.id}`]])).rows[0];
  if (existing) {
   await completeStreamingReply(c, { tenant: actor.tenant, conversationId: decision.conversation_id, messageId: String(existing.id), content, decisionId: decision.id, projectRef: attachedProject, metadata: metadata ?? null });
  } else {
   const seq = (await c.query('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2', [actor.tenant, decision.conversation_id])).rows[0]?.seq;
   const inserted = (await c.query(`INSERT INTO conversation_messages(tenant_id,id,conversation_id,seq,role,content,status,client_message_id,decision_id,project_ref,command_id,idempotency_key,payload_digest,metadata)
    VALUES($1,$2,$3,$4,'superagent',$5,'complete',$6,$7,$8,$9,$10,$11,$12) RETURNING *`, [actor.tenant, id(), decision.conversation_id, String(seq), content, clientMessageId, decision.id, attachedProject, command.id, key, payloadDigest, metadata && Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : '{}'])).rows[0]!;
   const message = messageFrom(inserted);
   await appendConversationEvent(c, actor.tenant, decision.conversation_id, 'message.created', { message });
   await appendConversationEvent(c, actor.tenant, decision.conversation_id, 'message.completed', { message, decision_id: decision.id, fallback_reason: null });
  }
  await c.query('UPDATE conversations SET updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2', [actor.tenant, decision.conversation_id]);
 });
}

/** Loads the pending proposal plus staged attachments handed to the Superagent prompt. */
async function loadTurnContext(runtime: DecisionRuntime, actor: Actor, conversationId: string): Promise<TurnContext> {
 const pendingDecision = await loadLatestPendingDecision(runtime.db, actor.tenant, conversationId);
 const stagedAttachments = runtime.listPendingAttachments
  ? await runtime.listPendingAttachments({ tenant: actor.tenant, id: actor.id }, conversationId).catch(() => [])
  : [];
 return { pendingDecision, stagedAttachments };
}

/** Finalizes the streaming bubble of this turn (idempotent through completeStreamingReply). */
async function completeTurn(runtime: DecisionRuntime, actor: Actor, conversationId: string, messageId: string, content: string, decisionId: string | null, projectRef: string | null, metadata?: Record<string, unknown> | null): Promise<void> {
 await runtime.db.transaction(async c => {
  await prepareConversationEvents(c, actor.tenant, conversationId);
  await completeStreamingReply(c, { tenant: actor.tenant, conversationId, messageId, content, decisionId, projectRef, metadata: metadata ?? null });
  await c.query('UPDATE conversations SET updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2', [actor.tenant, conversationId]);
 });
}

/** Reply metadata that must survive a page refresh: visible steps, thinking excerpt and project cards. */
function replyMetadata(stream: StreamingReply, cards: ProjectStatusCard[]): Record<string, unknown> | null {
 const metadata: Record<string, unknown> = {};
 const steps = userVisibleSteps(stream.getProcessSteps());
 if (steps.length > 0) metadata.process_steps = steps;
 const thinking = stream.getThinkingSummary();
 if (thinking) metadata.thinking_summary = thinking;
 if (cards.length > 0) metadata.project_cards = cards.slice(0, 10);
 return Object.keys(metadata).length > 0 ? metadata : null;
}

const CONFIRM_REPLY_TEXT = '好的，已确认方案并为你转接团队统筹官。';

/**
 * Runs one conversation decision end to end. The caller (gateway) always reaches this through
 * the bounded model queue, so the signal aborts a model that outlived its deadline.
 *
 * Option C: this function never creates a project. It records a `proposed` decision (superseding any older
 * unconfirmed one) and waits for an explicit confirmation — a click on the card or an unambiguous natural
 * language confirmation, which is executed through `runtime.confirmDecision` here.
 */
export async function processConversationDecision(runtime: DecisionRuntime, actor: Actor, input: { conversationId: string; messageId: string }, options: { signal?: AbortSignal } = {}): Promise<DecisionRecord | null> {
 const message = (await runtime.db.query('SELECT m.content,m.role,c.created_by FROM conversation_messages m JOIN conversations c ON c.tenant_id=m.tenant_id AND c.id=m.conversation_id WHERE m.tenant_id=$1 AND m.id=$2 AND m.conversation_id=$3', [actor.tenant, input.messageId, input.conversationId])).rows[0];
 requireRule(message?.created_by === actor.id && message.role === 'user', 'conversation_not_found');
 const text = String(message.content);
 const turn = await loadTurnContext(runtime, actor, input.conversationId);
 const stream = await startStreamingReply(runtime.db, { tenant: actor.tenant, id: actor.id }, { conversationId: input.conversationId, userMessageId: input.messageId });
 try {
  const confirmKey = `nl-confirm:${input.messageId}`;
  // Rules engine (or a degraded model) can still honour an unambiguous "好的 / 确认 / 开始吧" reply.
  if (runtime.superagent?.engine !== 'pi' && turn.pendingDecision && runtime.confirmDecision && isExplicitNaturalConfirmation(text)) {
   const confirmed = await runtime.confirmDecision(actor, turn.pendingDecision.id, confirmKey);
   await stream.drain();
   await completeTurn(runtime, actor, input.conversationId, stream.messageId, CONFIRM_REPLY_TEXT, confirmed.decision.id, confirmed.project_id);
   return confirmed.decision;
  }
  const created = await createOrLoadDecision(runtime, actor, { ...input, text, ...turn, allowConfirm: Boolean(runtime.confirmDecision) }, stream, options.signal);
  if (created.inquiry) {
   // A pure status answer: no decision row, just the finished bubble plus project cards.
   await stream.drain();
   await completeTurn(runtime, actor, input.conversationId, stream.messageId, created.inquiry.reply, null, null, {
    ...(replyMetadata(stream, created.inquiry.project_cards) ?? {}), kind: 'status_inquiry',
   });
   return null;
  }
  if (!created.decision) {
   // The model answered with `confirm_decision`: execute it instead of recording another proposal.
   requireRule(created.confirmDecisionId && runtime.confirmDecision, 'decision_confirm_unavailable');
   const confirmed = await runtime.confirmDecision!(actor, created.confirmDecisionId!, confirmKey);
   await stream.drain();
   const assistantText = created.assistantText?.trim();
   const cards = confirmed.project_id ? inquiryCards(created.projects ?? [], [confirmed.project_id]) : [];
   await completeTurn(runtime, actor, input.conversationId, stream.messageId, assistantText && assistantText.length > 0 ? assistantText.slice(0, 2000) : CONFIRM_REPLY_TEXT, confirmed.decision.id, confirmed.project_id, replyMetadata(stream, cards));
   return confirmed.decision;
  }
  const decision = created.decision;
  await stream.drain();
  // Only query/inspect steps are shown; the decision plumbing stays internal.
  const cards = decision.decision === 'attach_to_existing' && decision.project_id
   ? inquiryCards(created.projects ?? [], [decision.project_id])
   : [];
  await ensureReply(runtime, actor, decision, stream.messageId, replyMetadata(stream, cards));
  return decision;
 } catch (error) {
  await failStreamingReply(runtime.db, { tenant: actor.tenant, conversationId: input.conversationId, messageId: stream.messageId, fallbackReason: error instanceof Error ? error.message : 'decision_failed' }).catch(() => {});
  throw error;
 }
}

export async function getDecision(db: Database, actor: { tenant: string; id: string }, decisionId: string): Promise<DecisionRecord> {
 return decisionRow(await loadOwnedDecision(db, actor, decisionId));
}
export async function listConversationDecisions(db: Database, actor: { tenant: string; id: string }, conversationId: string, limit = 50): Promise<{ items: DecisionRecord[]; next_cursor: null; has_more: boolean }> {
 const conversation = (await db.query('SELECT 1 FROM conversations WHERE tenant_id=$1 AND id=$2 AND created_by=$3', [actor.tenant, conversationId, actor.id])).rows[0];
 requireRule(conversation, 'conversation_not_found');
 const rows = (await db.query('SELECT * FROM decisions WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY created_at DESC,id DESC LIMIT $3', [actor.tenant, conversationId, limit + 1])).rows;
 return { items: rows.slice(0, limit).map(decisionRow), next_cursor: null, has_more: rows.length > limit };
}

export async function overrideDecision(runtime: DecisionRuntime, actor: Actor, decisionId: string, input: { choice: DecisionKind; project_id?: string; team_id?: string; reason: string; project_name?: string; confirm_immediately?: boolean }, key: string): Promise<{ decision: DecisionRecord; handoff?: unknown; project_id?: string | null; plane_project_id?: string | null; idempotent_replay: boolean }> {
 const payloadDigest = digest(input);
 const prepared = await runtime.db.transaction(async c => {
  const row = await loadOwnedDecisionIn(c, actor, decisionId);
  requireRule(row.status !== 'accepted', 'decision_already_accepted');
  requireRule(row.status !== 'superseded', 'decision_superseded');
  // Re-running the same override is an idempotent replay; a *different* override is allowed while
  // nothing has been executed yet (command_id IS NULL), so the user can revise twice before confirming.
  if (row.status === 'overridden' && row.override_digest === payloadDigest) return { row, replay: true };
  if (row.status === 'overridden') {
   // Same key with a different payload is a conflict, not a silent revision.
   requireRule(row.override_key === null || String(row.override_key) !== key, 'idempotency_payload_conflict');
   requireRule(row.command_id === null, 'decision_already_overridden');
  }
  let projectId = input.project_id ?? null, teamId = input.team_id ?? null, teamChoice: TeamChoice | null = null, proposed = row.proposed_project_name === null ? null : String(row.proposed_project_name), targetName: string | null = null;
  if (input.choice === 'attach_to_existing') {
   requireRule(projectId, 'project_id_required');
   const project = (await c.query(`SELECT p.id,p.team_id,p.data->>'name' AS name,COALESCE(p.data->>'lifecycle','active') AS lifecycle,t.lifecycle AS team_lifecycle
    FROM project_projections p JOIN teams t ON t.tenant_id=p.tenant_id AND t.id=p.team_id WHERE p.tenant_id=$1 AND p.id=$2`, [actor.tenant, projectId])).rows[0];
   requireRule(project, 'project_not_found');
   requireRule(actor.projects.includes('*') || actor.projects.includes(projectId), 'project_forbidden');
   requireRule(String(project.lifecycle) === 'active', 'project_not_active');
   requireRule(String(project.team_lifecycle) === 'active', 'team_not_active');
   teamId = teamId ?? String(project.team_id); teamChoice = 'reuse'; targetName = project.name === null ? null : String(project.name);
   if (input.team_id) requireRule((await c.query("SELECT 1 FROM teams WHERE tenant_id=$1 AND id=$2 AND lifecycle='active'", [actor.tenant, input.team_id])).rows[0], 'team_not_found');
  } else if (input.choice === 'new_project') {
   requireRule(actor.projects.includes('*') || actor.canCreateProjects === true, 'project_creation_forbidden');
   if (teamId) requireRule((await c.query("SELECT 1 FROM teams WHERE tenant_id=$1 AND id=$2 AND lifecycle='active'", [actor.tenant, teamId])).rows[0], 'team_not_found');
   projectId = projectId ?? `conversation-${row.id}`;
   requireRule(!(await c.query('SELECT 1 FROM project_projections WHERE tenant_id=$1 AND id=$2', [actor.tenant, projectId])).rows[0], 'project_already_exists');
   teamChoice = teamId ? 'reuse' : 'create';
  } else { projectId = null; teamId = null; teamChoice = null; proposed = null; }
  const overrideRationale=(input.choice==='new_project'
   ? `按你的要求改为新建项目${proposed?`「${proposed}」`:''}：${input.reason.trim()}`
   : input.choice==='attach_to_existing'
    ? `按你的要求改为附加到现有项目${targetName?`「${targetName}」`:''}：${input.reason.trim()}`
    : `按你的要求暂不自动归属项目：${input.reason.trim()}`).slice(0,500);
  // Option C: revising a proposal creates nothing; the one-way brief/summary carried to the Leader is kept.
  const originalText = String((await c.query('SELECT content FROM conversation_messages WHERE tenant_id=$1 AND id=$2', [actor.tenant, row.message_id])).rows[0]?.content ?? '');
  const brief: ProjectBrief | null = input.choice === 'new_project'
   ? (row.project_brief && typeof row.project_brief === 'object'
    ? row.project_brief as ProjectBrief
    : { name: String(input.project_name ?? proposed ?? suggestProjectName(originalText)).slice(0, 120), description: originalText.trim().slice(0, 4000) })
   : null;
  const handoffSummary = input.choice === 'attach_to_existing' ? String(row.handoff_summary ?? originalText.trim()).slice(0, 800) : null;
  const updated = await c.query(`UPDATE decisions SET status='overridden',decision=$3,project_id=$4,team_id=$5,team_choice=$6,proposed_project_name=$7,override_reason=$8,override_key=$9,override_digest=$10,requires_user_confirm=true,rationale=$11,project_brief=$12,handoff_summary=$13,updated_at=clock_timestamp(),revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING *`,
   [actor.tenant, decisionId, input.choice, projectId, teamId, teamChoice, brief?.name ?? proposed, input.reason, key, payloadDigest, overrideRationale, brief === null ? null : JSON.stringify(brief), handoffSummary]);
  const projectRef=projectId??`conversation-${row.conversation_id}`;
  await appendEvent(c,{tenant:actor.tenant,actor:actor.id,correlation:`decision:${decisionId}`},projectRef,'decision.recorded',{decision_id:decisionId,revision:Number(updated.rows[0]!.revision),decision:input.choice,status:'overridden',project_id:projectId,team_id:teamId,reason:input.reason});
  await prepareConversationEvents(c,actor.tenant,String(row.conversation_id));
  await appendConversationEvent(c,actor.tenant,String(row.conversation_id),'decision.updated',{decision_id:decisionId,revision:Number(updated.rows[0]!.revision),decision:input.choice,status:'overridden',project_id:projectId,team_id:teamId,rationale:overrideRationale,requires_user_confirm:true,project_brief:brief,handoff_summary:handoffSummary});
  return { row: updated.rows[0]!, replay: false };
 });
 const decision = decisionRow(prepared.row);
 // Nothing is created here: the project exists only once the user confirms (button or confirm_immediately).
 if (input.confirm_immediately === true && decision.decision !== 'ask_user' && runtime.confirmDecision) {
  const confirmed = await runtime.confirmDecision(actor, decision.id, `override-confirm:${key}`, { projectName: input.project_name ?? null });
  return { decision: confirmed.decision, handoff: confirmed.handoff, project_id: confirmed.project_id, plane_project_id: confirmed.plane_project_id, idempotent_replay: prepared.replay && confirmed.idempotent_replay };
 }
 await ensureReply(runtime, actor, decision);
 return { decision, project_id: decision.project_id, plane_project_id: null, idempotent_replay: prepared.replay };
}
async function loadOwnedDecisionIn(c: import('@harness/db').PoolClient, actor: { tenant: string; id: string }, decisionId: string): Promise<DbRow> {
 const row = (await c.query('SELECT d.* FROM decisions d JOIN conversations c ON c.tenant_id=d.tenant_id AND c.id=d.conversation_id WHERE d.tenant_id=$1 AND d.id=$2 AND c.created_by=$3 FOR UPDATE OF d', [actor.tenant, decisionId, actor.id])).rows[0];
 requireRule(row, 'decision_not_found');
 return row;
}

export { DomainError };
