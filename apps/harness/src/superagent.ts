import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { z } from 'zod';
import { Type } from 'typebox';
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type CreateAgentSessionOptions,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { DEFAULT_EXTENSION_REGISTRY, agentIdentity, roleResourceLoader, type ExtensionRegistry } from '@harness/role-extensions';
import { requireRule } from '@harness/domain';
import type { DecisionAlternative, DecisionKind, DecisionProposal, DetailedProjectStatus, ProjectBrief, ProjectSummary, TeamChoice, TeamSummary } from './decisions.js';

/** Structured project brief handed to the Leader; re-exported so the runner and the decision lane share one shape. */
export type { ProjectBrief };

/** Fixed system prompt for the Superagent lane. Kept in code so deployments cannot widen the role. */
export const SUPERAGENT_SYSTEM_PROMPT = `你是 AgentOS 的项目经理（Superagent），工作在零表单、单一对话驱动的空间里。用户只发一句自然语言，你负责判断这件事落在哪个项目、由哪支团队承接，并把安排讲清楚。
规则：
- 下方「项目摘要」「团队摘要」已经足够做归属判断，不要为了看一眼列表而重复调用 list_projects / list_teams（每次多调用都会让用户多等一轮模型）。
- 当用户询问当前正在运行或已有项目的状态、进度、任务分工、负责人或交付成果时：先调用 get_project_status 拿到最新实时明细，再调用 answer_inquiry 填入涉及的项目 id，然后用清晰有条理的中文直接回答（分点说明每个项目的阶段、进度、正在推进的任务与产物）。系统会自动在消息下方附带「打开项目主页」快捷入口，你不要手写链接、不要要求用户建项。
- 若某项目的 plane_project_id 为空或 plane_sync 显示 lagging / conflict / rejected / outcome_unknown，说明该项目尚未同步到 Plane 左侧项目目录或同步受阻；当用户询问为什么在左侧目录看不到或打不开项目主页时，必须如实告知当前同步状态与具体原因，严禁编造「项目已交付被列表过滤或归档隐藏」等不实解释。
- 当用户只是打招呼、寒暄，或随口问你能做什么 / 你是谁（例如「你好」「在吗」「你能做什么」「hello」）时：本轮就调用 answer_inquiry（project_ids 传空数组 []），然后用自然、简短的中文回应即可。绝不为了凑一个工具调用而提议新建「你好」这类占位项目，也不要一句工具都不调用地直接输出正文。
- 当用户要立项、补充需求、修改任务，或要求连线/转接统筹官时：按下面的规则调用 propose_decision / confirm_decision / ask_user。
- 判断用户这句话是 new_project（新目标）还是 attach_to_existing（补充或跟进现有项目），以及团队是复用（team_choice=reuse，必须给出真实 team_id）还是新建（team_choice=create）；并用一句话中文说明依据（rationale）。
- 只有目标确实有歧义、涉及多个项目、或涉及预算/算力/权限扩大与删除销毁等操作时，才调用 ask_user 追问；其余情况一律调用 propose_decision 给出明确的归属、团队选择和一句话依据。
- 提 new_project 时填写 project_brief（{ name, description, constraints? }），把用户的口语需求整理成清晰、结构化、可直接交给 Leader 的项目简报。
- 提 attach_to_existing 时填写 handoff_summary，只概括用户本轮请求的意图（不超过 800 字），用于转交给该项目 Leader，不要夹带历史闲聊。
- 所有提案都必须先经用户确认（requires_user_confirm 为 true），你不能直接创建项目或团队；propose_decision 只是提案，由宿主校验、落库并在用户确认后执行。
- 上下文里已有「当前待确认提案」时：用户明确同意（例如「好的」「确认」「可以」「开始吧」「就按这个来」「可以，转给 Leader」）就调用 confirm_decision 并传入该 decision_id；用户要换项目或换团队（例如「不，放到项目 B」「换一支团队」「建个新团队」）就调用 propose_decision 给出修订后的安排。
- alternatives 最多 5 条，只放你认真考虑过的备选。
- 严禁泄露内部工具名或工程黑话。
输出风格（写给用户看，不是写给系统看）：
- 工具调用静默，不要复述调用了什么工具、不要写"已完成提案 / 决策已提交 / 参数如下"这类内部流程。
- 直接说三件事：结论（新项目还是挂到哪个项目）、为什么（一句话）、下一步（用户要做什么）。
- 状态询问类回答例外：可以分点列出各项目的阶段、进度与产物，仍然不要用 Markdown 标题或加粗，不要 emoji，总长不超过 400 字。`;

export const SUPERAGENT_TOOL_NAMES = ['list_projects', 'list_teams', 'get_project_status', 'answer_inquiry', 'propose_decision', 'confirm_decision', 'ask_user'] as const;

/** Human-friendly Chinese labels so the UI can show "正在查询项目实时进度" instead of a tool name. */
export const SUPERAGENT_TOOL_LABELS: Record<(typeof SUPERAGENT_TOOL_NAMES)[number], string> = {
  get_project_status: '查询项目实时进度',
  list_projects: '查看项目清单',
  list_teams: '查看团队与成员',
  answer_inquiry: '整理状态答复',
  propose_decision: '生成项目归属方案',
  confirm_decision: '确认并转接统筹官',
  ask_user: '整理待确认问题',
};

export interface SuperagentRecentMessage { role: string; content: string }
export interface SuperagentContext {
  conversationId: string;
  messageId: string;
  text: string;
  projects: ProjectSummary[];
  teams: TeamSummary[];
  recentMessages: SuperagentRecentMessage[];
  /** The single unconfirmed proposal of this conversation, if any; the model may confirm or revise it. */
  pendingDecision?: { id: string; decision: DecisionKind; project_id: string | null; project_name: string | null; team_choice: TeamChoice | null; team_id: string | null; team_name: string | null; proposed_project_name: string | null; rationale: string } | null;
  /** Files already uploaded for this turn; they are materialized into the project VFS once confirmed. */
  stagedAttachments?: { id: string; name: string; byte_length: number | null }[];
  /** Routing identity for role extensions; the host supplies it, the runner never guesses. */
  tenant?: string | null;
  /** Live project status reader; the host supplies it (db + actor ACL), the runner never queries the DB itself. */
  inspectProjectStatus?: (input: { project_id?: string | undefined; query?: string | undefined }) => Promise<DetailedProjectStatus[]>;
}

export type SuperagentToolName = (typeof SUPERAGENT_TOOL_NAMES)[number];
export interface SuperagentToolTrace {
  tool: SuperagentToolName;
  call: number;
  outcome: 'ok' | 'rejected' | 'ignored';
  reason: string | null;
}
export interface SuperagentOutcome {
  /** Null ONLY for a pure status/information turn (`inquiryAnswer` set); every decision turn carries a proposal. */
  proposal: DecisionProposal | null;
  assistantText: string | null;
  traces: SuperagentToolTrace[];
  /** Set when host validation downgraded the model proposal to ask_user. */
  degradeReason: string | null;
  /** Set when the model answered a read-only status question instead of proposing a decision. */
  inquiryAnswer?: { project_ids: string[]; summary?: string } | null;
  /** 1 = the first prompt produced a proposal; 2 = one same-session nudge was required. Optional so simple runner doubles need not set it. */
  attempts?: 1 | 2;
}

/** Same-session corrective user message sent when the model answered without calling propose_decision. */
export const SUPERAGENT_NUDGE_PROMPT = '你没有调用 propose_decision；如果用户是在确认「当前待确认提案」，请调用 confirm_decision。请只通过工具提交一条决策，不要再输出解释文字。';
/** Optional streaming hook: receives assistant text deltas while the model is generating. */
export interface SuperagentToolStartEvent { toolCallId: string; tool: string; label: string; summary?: string }
export interface SuperagentToolEndEvent {
  toolCallId: string; tool: string; label: string;
  outcome: 'ok' | 'rejected' | 'ignored' | 'error'; durationMs?: number; summary?: string;
}
export interface SuperagentHooks {
  onDelta?: (delta: string) => void;
  /** Reasoning tokens; the host streams them separately so the answer bubble stays clean. */
  onThinkingDelta?: (delta: string) => void;
  onToolStart?: (event: SuperagentToolStartEvent) => void;
  onToolEnd?: (event: SuperagentToolEndEvent) => void;
  /** Set by the bounded model queue so a deadline can abort the live session. */
  signal?: AbortSignal;
}
export interface SuperagentRunner { decide(ctx: SuperagentContext, hooks?: SuperagentHooks): Promise<SuperagentOutcome> }

export class SuperagentFallback extends Error {
  constructor(readonly reason: string, message?: string) { super(message ?? reason); this.name = 'SuperagentFallback'; }
}

/** Tool argument contract. Host validates every call with these schemas. */
export const decisionAlternativeArgsSchema = z.object({
  project_id: z.string().min(1).max(120).optional(),
  team_id: z.string().min(1).max(120).optional(),
  name: z.string().min(1).max(80),
  reason: z.string().min(1).max(200),
});
/** The structured brief a `new_project` proposal hands to the Leader. */
export const projectBriefArgsSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().min(1).max(4000),
  objectives: z.array(z.string().min(1).max(200)).max(10).optional(),
  constraints: z.array(z.string().min(1).max(200)).max(10).optional(),
}).strict();
export const proposeDecisionArgsSchema = z.object({
  decision: z.enum(['new_project', 'attach_to_existing', 'ask_user']),
  project_id: z.string().min(1).max(120).optional(),
  team_choice: z.enum(['reuse', 'create', 'fork_member']).optional(),
  team_id: z.string().min(1).max(120).optional(),
  project_name: z.string().min(1).max(60).optional(),
  rationale: z.string().min(1).max(200),
  confidence: z.number().min(0).max(1),
  requires_user_confirm: z.boolean().optional(),
  project_brief: projectBriefArgsSchema.optional(),
  handoff_summary: z.string().min(1).max(800).optional(),
  alternatives: z.array(decisionAlternativeArgsSchema).max(5).optional(),
}).strict();
export const confirmDecisionArgsSchema = z.object({
  decision_id: z.string().min(1).max(120),
  note: z.string().max(300).optional(),
}).strict();
export const askUserArgsSchema = z.object({
  question: z.string().min(1).max(200),
  candidates: z.array(z.object({ name: z.string().min(1).max(80), reason: z.string().min(1).max(200) })).max(5).optional(),
}).strict();
/** Live project status lookup: one project by id, a fuzzy query, or everything visible. */
export const getProjectStatusArgsSchema = z.object({
  project_id: z.string().min(1).max(120).optional(),
  query: z.string().min(1).max(200).optional(),
}).strict();
/** Registers a pure status/information turn and the projects it refers to (the host attaches the cards). */
export const answerInquiryArgsSchema = z.object({
  project_ids: z.array(z.string().min(1).max(120)).max(10).optional(),
  summary: z.string().max(1200).optional(),
}).strict();
export type ProposeDecisionArgs = z.infer<typeof proposeDecisionArgsSchema>;
export type ConfirmDecisionArgs = z.infer<typeof confirmDecisionArgsSchema>;
export type AskUserArgs = z.infer<typeof askUserArgsSchema>;
export type GetProjectStatusArgs = z.infer<typeof getProjectStatusArgsSchema>;
export type AnswerInquiryArgs = z.infer<typeof answerInquiryArgsSchema>;

function alternativesFrom(args: ProposeDecisionArgs): DecisionAlternative[] {
  return (args.alternatives ?? []).flatMap(item => {
    if (item.project_id) return [{ project_id: item.project_id, name: item.name, reason: item.reason, decision: 'attach_to_existing' as const }];
    if (item.team_id) return [{ team_id: item.team_id, name: item.name, reason: item.reason, decision: 'new_project' as const }];
    return [{ name: item.name, reason: item.reason }];
  });
}

function askUserProposal(input: { text: string; rationale: string; alternatives: DecisionAlternative[] }): DecisionProposal {
  return {
    intent: 'clarify', decision: 'ask_user', project_id: null, team_choice: null, team_id: null, proposed_project_name: null,
    rationale: input.rationale.slice(0, 200) || '需要你确认这条消息的归属，我不会自动改动任何项目。',
    confidence: 0.4, requires_user_confirm: true, alternatives: input.alternatives.slice(0, 5),
  };
}

/** Validate a model proposal against host state. Invalid references degrade the whole decision to ask_user. */
export function validateModelProposal(args: ProposeDecisionArgs, ctx: SuperagentContext): { proposal: DecisionProposal; degradeReason: string | null } {
  const project = args.project_id ? ctx.projects.find(item => item.id === args.project_id) : undefined;
  const team = args.team_id ? ctx.teams.find(item => item.id === args.team_id) : undefined;
  const alternatives = alternativesFrom(args);
  let degradeReason: string | null = null;
  if (args.decision === 'attach_to_existing') {
    if (!args.project_id) degradeReason = 'project_id_required';
    else if (!project) degradeReason = 'project_not_found';
  } else if (args.decision === 'new_project' && args.team_choice === 'reuse') {
    if (!args.team_id) degradeReason = 'team_id_required';
    else if (!team) degradeReason = 'team_not_found';
  }
  if (degradeReason) {
    const candidates: DecisionAlternative[] = ctx.projects.slice(0, 5).map(item => ({ project_id: item.id, name: item.name, team_id: item.team_id, decision: 'attach_to_existing' as const, reason: '现有项目候选' }));
    return { proposal: askUserProposal({ text: ctx.text, rationale: args.rationale, alternatives: candidates.length ? candidates : alternatives }), degradeReason };
  }
  const decision: DecisionKind = args.decision === 'ask_user' ? 'ask_user' : args.decision;
  return {
    proposal: {
      intent: 'clarify',
      decision,
      project_id: args.decision === 'attach_to_existing' ? args.project_id! : null,
      team_choice: args.decision === 'attach_to_existing' ? 'reuse' : (args.team_choice as TeamChoice | undefined) ?? null,
      team_id: args.team_id ?? (args.decision === 'attach_to_existing' ? project?.team_id ?? null : null),
      proposed_project_name: args.decision === 'new_project' ? args.project_name ?? args.project_brief?.name ?? null : null,
      rationale: args.rationale.trim(),
      confidence: args.confidence,
      // Option C: every executable proposal waits for an explicit user confirmation; nothing is created here.
      requires_user_confirm: args.requires_user_confirm ?? true,
      alternatives,
      project_brief: args.project_brief ?? null,
      handoff_summary: args.handoff_summary ?? null,
    },
    degradeReason: null,
  };
}

export function superagentPrompt(ctx: SuperagentContext): string {
  const recent = ctx.recentMessages.slice(-10).map(item => `- [${item.role}] ${item.content.slice(0, 500)}`);
  const projects = ctx.projects.slice(0, 50).map(item => {
    const phase = item.phase ?? item.status;
    const team = item.team_name
      ? `team=${item.team_name}${item.leader_name ? ` (Leader: ${item.leader_name})` : ''}`
      : `team=${item.team_id}`;
    const total = item.total_workitems ?? item.open_workitems;
    const done = item.done_workitems ?? 0;
    const running = item.in_progress_workitems ?? 0;
    const workers = item.active_workers ?? 0;
    const deliverables = item.deliverables_count ?? 0;
    const plane = item.plane_project_id
      ? ` plane=${item.plane_project_id}${item.plane_sync && item.plane_sync.status !== 'synced' ? ` plane_sync=${item.plane_sync.status}${item.plane_sync.reason ? `(${item.plane_sync.reason})` : ''}` : ''}`
      : item.plane_sync
        ? ` plane=unsynced(${item.plane_sync.status}${item.plane_sync.reason ? `:${item.plane_sync.reason}` : ''})`
        : '';
    return `- ${item.id}${plane} | ${item.name} | ${phase} | progress=${done}/${total} (running=${running}, workers=${workers}) | deliverables=${deliverables} | ${team} | desc=${item.description.replace(/\s+/g, ' ').trim().slice(0, 160)}`;
  });
  const teams = ctx.teams.slice(0, 50).map(item => `- ${item.id} | ${item.name} | leader=${item.leader_name ?? item.leader_id ?? '未知'} | specialties=${item.expertise.slice(0, 6).join('/')} | members=${item.member_count} (specialists=${item.specialist_count ?? 0}, blank=${item.blank_slate_count ?? 0}) | active_projects=${item.active_project_count ?? 0} | busy_bindings=${item.open_bindings ?? 0}`);
  const pending = ctx.pendingDecision ? (() => {
    const p = ctx.pendingDecision!;
    const project = p.project_name ?? p.proposed_project_name ?? '（尚未创建）';
    const team = p.team_name ?? (p.team_choice === 'create' ? '（新建团队）' : '（待定）');
    return [
      '当前待确认提案：',
      `- decision_id=${p.id} | decision=${p.decision}`,
      `- 目标项目=${project}${p.project_id ? ` (${p.project_id})` : ''} | 团队=${team}${p.team_id ? ` (${p.team_id})` : ''} | 团队策略=${p.team_choice ?? '待定'}`,
      `- 依据=${p.rationale}`,
      '用户明确同意则调用 confirm_decision（传上面这个 decision_id）；用户要换项目或换团队则调用 propose_decision 提交修订后的安排。',
    ];
  })() : [];
  const attachments = ctx.stagedAttachments?.length
    ? ['本轮附带附件：', ...ctx.stagedAttachments.map(item => `- ${item.name}${item.byte_length === null ? '' : ` (${item.byte_length} bytes)`}`)]
    : [];
  return [
    `用户消息：${ctx.text}`,
    '最近会话消息（最多 10 条）：', ...(recent.length ? recent : ['- （无）']),
    '项目摘要（id | name | phase | progress | deliverables | team | desc）：', ...(projects.length ? projects : ['- （无）']),
    '团队摘要（id | name | leader | specialties | members | active_projects | busy_bindings）：', ...(teams.length ? teams : ['- （无）']),
    ...pending,
    ...attachments,
    '请按系统提示调用工具：状态/进度类问题用 get_project_status + answer_inquiry 直接回答；打招呼、寒暄、问能力边界这类闲聊直接调用 answer_inquiry（project_ids 传 []）再自然回一句；立项或转接类需求用 propose_decision / confirm_decision / ask_user。',
  ].join('\n');
}

export type SuperagentSessionFactory = (options: CreateAgentSessionOptions) => Promise<{ session: AgentSession; modelFallbackMessage?: string }>;
export type SuperagentRuntimeFactory = (options: { modelsPath: string; authPath: string; modelsStorePath: string; allowModelNetwork: boolean }) => Promise<ModelRuntime>;

export interface SuperagentModelConfig {
  model: { provider: string; id: string };
  runtime: ModelRuntime;
  workspaceRoot: string;
  timeoutMs: number;
}

const textResult = (value: unknown) => ({ content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }], details: {} });

/** Reasoning budget: explicit env wins, otherwise only reasoning models think (and only one notch). */
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type SuperagentThinkingLevel = (typeof THINKING_LEVELS)[number];
export function superagentThinkingLevel(model?: unknown): SuperagentThinkingLevel {
 const configured = (process.env.SUPERAGENT_THINKING_LEVEL ?? '').trim();
 if ((THINKING_LEVELS as readonly string[]).includes(configured)) return configured as SuperagentThinkingLevel;
 return (model as { reasoning?: boolean } | undefined)?.reasoning ? 'low' : 'off';
}

/** One short human-readable hint about what a tool call is touching (shown next to its Chinese label). */
function toolArgSummary(tool: string, args: unknown): string | undefined {
 const record = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {};
 const clip = (value: unknown, max = 60): string | undefined => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined);
 if (tool === 'get_project_status') return clip(record.query) ?? clip(record.project_id) ?? '全部进行中的项目';
 if (tool === 'propose_decision') return clip(record.project_name) ?? clip(record.project_id) ?? clip(record.decision);
 if (tool === 'answer_inquiry') {
  const count = Array.isArray(record.project_ids) ? record.project_ids.length : 0;
  return count > 0 ? `${count} 个项目` : undefined;
 }
 return undefined;
}

class ToolCallLedger {
  private readonly counts = new Map<SuperagentToolName, number>();
  readonly traces: SuperagentToolTrace[] = [];
  private decided = false;
  call(tool: SuperagentToolName): number { const next = (this.counts.get(tool) ?? 0) + 1; this.counts.set(tool, next); return next; }
  record(tool: SuperagentToolName, call: number, outcome: SuperagentToolTrace['outcome'], reason: string | null = null): void { this.traces.push({ tool, call, outcome, reason }); }
  /** First valid decision tool call wins; later decision calls are ignored. */
  claimDecision(): boolean { if (this.decided) return false; this.decided = true; return true; }
}

export class PiSuperagent implements SuperagentRunner {
  constructor(readonly config: SuperagentModelConfig, readonly factory: SuperagentSessionFactory = createAgentSession, readonly registry: ExtensionRegistry = DEFAULT_EXTENSION_REGISTRY) {}

  private tools(ctx: SuperagentContext, ledger: ToolCallLedger): { tools: ToolDefinition[]; result: () => { proposal: DecisionProposal | null; degradeReason: string | null; inquiryAnswer: { project_ids: string[]; summary?: string } | null } } {
    let proposal: DecisionProposal | null = null, degradeReason: string | null = null;
    let inquiryAnswer: { project_ids: string[]; summary?: string } | null = null;
    // Remembers which projects the status tool actually touched so `answer_inquiry` can omit ids.
    const inspectedProjectIds: string[] = [];
    const listProjects: ToolDefinition = {
      name: 'list_projects', label: SUPERAGENT_TOOL_LABELS.list_projects, description: '列出当前账号可见的项目摘要。', parameters: Type.Object({}, { additionalProperties: false }),
      execute: async () => { const call = ledger.call('list_projects'); ledger.record('list_projects', call, call === 1 ? 'ok' : 'ignored'); return textResult(ctx.projects.map(item => ({ id: item.id, name: item.name, lifecycle: item.status, phase: item.phase ?? item.status, team_name: item.team_name ?? null, leader_name: item.leader_name ?? null, open_workitems: item.open_workitems, total_workitems: item.total_workitems ?? null, done_workitems: item.done_workitems ?? null, in_progress_workitems: item.in_progress_workitems ?? null, active_workers: item.active_workers ?? null, deliverables_count: item.deliverables_count ?? null, plane_project_id: item.plane_project_id ?? null, plane_sync: item.plane_sync ?? null, description: item.description.slice(0, 300) }))); },
    };
    const listTeams: ToolDefinition = {
      name: 'list_teams', label: SUPERAGENT_TOOL_LABELS.list_teams, description: '列出当前账号可见的团队摘要。', parameters: Type.Object({}, { additionalProperties: false }),
      execute: async () => { const call = ledger.call('list_teams'); ledger.record('list_teams', call, call === 1 ? 'ok' : 'ignored'); return textResult(ctx.teams.map(item => ({ id: item.id, name: item.name, leader_name: item.leader_name ?? item.leader_id ?? null, specialties: item.expertise.slice(0, 8), member_count: item.member_count, specialist_count: item.specialist_count ?? 0, blank_slate_count: item.blank_slate_count ?? 0, projects: item.project_count, active_projects: item.active_project_count ?? 0, busy_bindings: item.open_bindings ?? 0 }))); },
    };
    const statusTool: ToolDefinition = {
      name: 'get_project_status', label: SUPERAGENT_TOOL_LABELS.get_project_status,
      description: '查询项目的实时状态明细：阶段、任务完成情况、正在推进的任务、活跃 Worker、已交付产物与最近关键事件。不传参数则返回所有进行中的项目。',
      parameters: Type.Object({ project_id: Type.Optional(Type.String()), query: Type.Optional(Type.String()) }, { additionalProperties: false }),
      execute: async (_callId, args) => {
        const call = ledger.call('get_project_status');
        const parsed = getProjectStatusArgsSchema.safeParse(args ?? {});
        if (!parsed.success) { ledger.record('get_project_status', call, 'rejected', 'invalid_arguments'); return textResult('rejected: 参数不合法'); }
        if (!ctx.inspectProjectStatus) { ledger.record('get_project_status', call, 'rejected', 'status_unavailable'); return textResult('rejected: 当前无法查询实时进度，请使用下方项目摘要'); }
        try {
          const items = await ctx.inspectProjectStatus(parsed.data);
          for (const item of items) if (!inspectedProjectIds.includes(item.project_id)) inspectedProjectIds.push(item.project_id);
          ledger.record('get_project_status', call, 'ok');
          return textResult({ items });
        } catch {
          ledger.record('get_project_status', call, 'rejected', 'status_query_failed');
          return textResult('rejected: 实时进度查询失败，请基于下方项目摘要回答，并说明进度可能不是最新的');
        }
      },
    };
    const answerInquiry: ToolDefinition = {
      name: 'answer_inquiry', label: SUPERAGENT_TOOL_LABELS.answer_inquiry,
      description: '本次是纯状态/信息询问，或只是打招呼、寒暄、问你能做什么（不新建立项、不需要转接）：登记涉及的项目 id 后直接用中文回答；没有涉及任何具体项目（如「你好」「在吗」「你能做什么」）时传空数组 []。宿主会自动在消息下方附带「打开项目主页」入口。',
      parameters: Type.Object({ project_ids: Type.Optional(Type.Array(Type.String())), summary: Type.Optional(Type.String()) }, { additionalProperties: false }),
      execute: async (_callId, args) => {
        const call = ledger.call('answer_inquiry');
        const parsed = answerInquiryArgsSchema.safeParse(args ?? {});
        if (!parsed.success) { ledger.record('answer_inquiry', call, 'rejected', 'invalid_arguments'); return textResult('rejected: 参数不合法'); }
        if (inquiryAnswer) { ledger.record('answer_inquiry', call, 'ignored', 'inquiry_already_answered'); return textResult('ignored: 本轮已登记状态答复'); }
        if (!ledger.claimDecision()) { ledger.record('answer_inquiry', call, 'ignored', 'decision_already_proposed'); return textResult('ignored: 已提交决策，本次询问登记被忽略'); }
        const ids = (parsed.data.project_ids ?? inspectedProjectIds).slice(0, 10);
        inquiryAnswer = { project_ids: ids, ...(parsed.data.summary ? { summary: parsed.data.summary } : {}) };
        ledger.record('answer_inquiry', call, 'ok');
        return textResult({ accepted: true, project_ids: ids });
      },
    };
    const propose: ToolDefinition = {
      name: 'propose_decision', label: SUPERAGENT_TOOL_LABELS.propose_decision, description: '提交唯一一条项目归属决策提案，由宿主校验并落库。',
      parameters: Type.Object({
        decision: Type.Union([Type.Literal('new_project'), Type.Literal('attach_to_existing'), Type.Literal('ask_user')]),
        project_id: Type.Optional(Type.String()),
        team_choice: Type.Optional(Type.Union([Type.Literal('reuse'), Type.Literal('create'), Type.Literal('fork_member')])),
        team_id: Type.Optional(Type.String()),
        project_name: Type.Optional(Type.String()),
        rationale: Type.String(),
        confidence: Type.Number(),
        requires_user_confirm: Type.Optional(Type.Boolean()),
        project_brief: Type.Optional(Type.Object({ name: Type.String(), description: Type.String(), objectives: Type.Optional(Type.Array(Type.String())), constraints: Type.Optional(Type.Array(Type.String())) }, { additionalProperties: false })),
        handoff_summary: Type.Optional(Type.String()),
        alternatives: Type.Optional(Type.Array(Type.Object({ project_id: Type.Optional(Type.String()), team_id: Type.Optional(Type.String()), name: Type.String(), reason: Type.String() }))),
      }, { additionalProperties: false }),
      execute: async (_callId, args) => {
        const call = ledger.call('propose_decision');
        if (inquiryAnswer) { ledger.record('propose_decision', call, 'ignored', 'inquiry_already_answered'); return textResult('ignored: 本轮已作为状态询问答复，不再提交决策'); }
        if (proposal) { ledger.record('propose_decision', call, 'ignored', 'decision_already_proposed'); return textResult('ignored: 已有有效决策，本次调用被忽略'); }
        const parsed = proposeDecisionArgsSchema.safeParse(args);
        if (!parsed.success) { ledger.record('propose_decision', call, 'rejected', 'invalid_arguments'); return textResult('rejected: 参数不合法，请修正后不要重复提交'); }
        const validated = validateModelProposal(parsed.data, ctx);
        proposal = validated.proposal; degradeReason = validated.degradeReason;
        ledger.claimDecision();
        ledger.record('propose_decision', call, 'ok', validated.degradeReason);
        return textResult({ accepted: true, degraded: validated.degradeReason });
      },
    };
    const confirm: ToolDefinition = {
      name: 'confirm_decision', label: SUPERAGENT_TOOL_LABELS.confirm_decision, description: '当用户明确同意上下文中的「当前待确认提案」时，确认它并转接该项目的 Leader。',
      parameters: Type.Object({ decision_id: Type.String(), note: Type.Optional(Type.String()) }, { additionalProperties: false }),
      execute: async (_callId, args) => {
        const call = ledger.call('confirm_decision');
        const pending = ctx.pendingDecision ?? null;
        if (!pending || pending.decision === 'ask_user') { ledger.record('confirm_decision', call, 'rejected', 'no_pending_decision'); return textResult('rejected: 当前没有可确认的待定提案，请改用 propose_decision 或 ask_user'); }
        const parsed = confirmDecisionArgsSchema.safeParse(args);
        if (!parsed.success) { ledger.record('confirm_decision', call, 'rejected', 'invalid_arguments'); return textResult('rejected: 参数不合法，请修正后不要重复提交'); }
        if (parsed.data.decision_id !== pending.id) { ledger.record('confirm_decision', call, 'rejected', 'decision_id_mismatch'); return textResult('rejected: 当前没有可确认的待定提案，请改用 propose_decision 或 ask_user'); }
        if (!ledger.claimDecision()) { ledger.record('confirm_decision', call, 'ignored', 'decision_already_proposed'); return textResult('ignored: 已有有效决策，本次调用被忽略'); }
        // The host executes confirmDecision; the proposal only carries the id of the pending decision.
        proposal = {
          intent: 'clarify', decision: pending.decision, project_id: pending.project_id, team_choice: pending.team_choice,
          team_id: pending.team_id, proposed_project_name: pending.proposed_project_name, rationale: pending.rationale,
          confidence: 1, requires_user_confirm: false, alternatives: [], confirm_decision_id: pending.id,
        };
        degradeReason = null;
        ledger.record('confirm_decision', call, 'ok');
        return textResult({ accepted: true, decision_id: pending.id });
      },
    };
    const ask: ToolDefinition = {
      name: 'ask_user', label: SUPERAGENT_TOOL_LABELS.ask_user, description: '当目标或项目归属不确定时，向用户提一个明确问题。',
      parameters: Type.Object({ question: Type.String(), candidates: Type.Optional(Type.Array(Type.Object({ name: Type.String(), reason: Type.String() }))) }, { additionalProperties: false }),
      execute: async (_callId, args) => {
        const call = ledger.call('ask_user');
        const parsed = askUserArgsSchema.safeParse(args);
        if (!parsed.success) { ledger.record('ask_user', call, 'rejected', 'invalid_arguments'); return textResult('rejected: 参数不合法'); }
        if (!ledger.claimDecision()) { ledger.record('ask_user', call, 'ignored', 'decision_already_proposed'); return textResult('ignored: 已有有效决策，本次调用被忽略'); }
        proposal = askUserProposal({
          text: ctx.text,
          rationale: parsed.data.question,
          alternatives: (parsed.data.candidates ?? []).map(item => ({ name: item.name, reason: item.reason })),
        });
        degradeReason = null;
        ledger.record('ask_user', call, 'ok');
        return textResult({ accepted: true });
      },
    };
    return { tools: [listProjects, listTeams, statusTool, answerInquiry, propose, confirm, ask], result: () => ({ proposal, degradeReason, inquiryAnswer }) };
  }

  async decide(ctx: SuperagentContext, hooks: SuperagentHooks = {}): Promise<SuperagentOutcome> {
    const ledger = new ToolCallLedger();
    const definitions = this.tools(ctx, ledger);
    const workspace = resolve(this.config.workspaceRoot, ctx.conversationId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120) || 'conversation');
    const agentDir = resolve(workspace, 'agent');
    await mkdir(agentDir, { recursive: true });
    const model = this.config.runtime.getModel(this.config.model.provider, this.config.model.id);
    if (!model) throw new SuperagentFallback('superagent_model_unavailable');
    // 角色路由：PM 身份的实例键是会话，扩展状态落在本次会话自己的闭包里。
    const extensions = await roleResourceLoader({
      identity: agentIdentity({
        role: 'pm',
        tenant: ctx.tenant ?? null,
        instance_id: ctx.conversationId,
        project_id: null,
        attempt_id: ctx.messageId,
        fence: null,
      }),
      registry: this.registry,
      cwd: workspace,
      agentDir,
      systemPrompt: SUPERAGENT_SYSTEM_PROMPT,
    });
    const options: CreateAgentSessionOptions = {
      cwd: workspace,
      agentDir,
      modelRuntime: this.config.runtime,
      model,
      // Fast first token: reasoning models still stream their thinking, non-reasoning models skip it entirely.
      thinkingLevel: superagentThinkingLevel(model),
      settingsManager: SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false, maxRetries: 0 }, compaction: { enabled: false } }),
      resourceLoader: extensions.loader,
      sessionManager: SessionManager.inMemory(workspace),
      tools: [...SUPERAGENT_TOOL_NAMES],
      customTools: definitions.tools,
    };
    const created = await this.factory(options);
    const session = created.session;
    if (created.modelFallbackMessage) { session.dispose(); throw new SuperagentFallback('superagent_model_fallback'); }
    if (session.model && (session.model.provider !== this.config.model.provider || session.model.id !== this.config.model.id)) {
      session.dispose(); throw new SuperagentFallback('superagent_model_fallback');
    }
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    let removeAbort: (() => void) | undefined;
    const signal = hooks.signal;
    const aborted = signal
      ? new Promise<never>((_resolve, reject) => {
        const onAbort = (): void => { void Promise.resolve(session.abort()).catch(() => {}); reject(new SuperagentFallback('superagent_aborted')); };
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
        removeAbort = () => signal.removeEventListener('abort', onAbort);
      })
      : null;
    /** Each attempt (first prompt, then the single nudge) gets its own SUPERAGENT_TIMEOUT_MS budget. */
    const withTimeout = async (task: () => Promise<void>): Promise<void> => {
      if (deadline) clearTimeout(deadline);
      const timeout = new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => {
          void Promise.resolve(session.abort()).catch(() => {});
          reject(new SuperagentFallback('superagent_timeout'));
        }, this.config.timeoutMs);
      });
      const run = task();
      run.catch(() => {});
      await Promise.race(aborted ? [run, timeout, aborted] : [run, timeout]);
    };
    let attempts: 1 | 2 = 1;
    const toolStarts = new Map<string, { startedAt: number; tool: string; label: string }>();
    const toolLabel = (tool: string): string => (SUPERAGENT_TOOL_LABELS as Record<string, string | undefined>)[tool] ?? tool;
    try {
      await withTimeout(async () => {
        await session.bindExtensions({});
        unsubscribe = session.subscribe(event => {
          if (event.type === 'message_update') {
            const delta = event.assistantMessageEvent;
            if (delta.type === 'text_delta') hooks.onDelta?.(delta.delta);
            else if (delta.type === 'thinking_delta') hooks.onThinkingDelta?.(delta.delta);
            return;
          }
          if (event.type === 'tool_execution_start') {
            const tool = String(event.toolName ?? ''), label = toolLabel(tool);
            const summary = toolArgSummary(tool, event.args);
            toolStarts.set(String(event.toolCallId), { startedAt: Date.now(), tool, label });
            hooks.onToolStart?.({ toolCallId: String(event.toolCallId), tool, label, ...(summary ? { summary } : {}) });
            return;
          }
          if (event.type === 'tool_execution_end') {
            const recorded = toolStarts.get(String(event.toolCallId));
            const tool = String(event.toolName ?? recorded?.tool ?? ''), label = recorded?.label ?? toolLabel(tool);
            const durationMs = typeof event.durationMs === 'number' ? event.durationMs : recorded ? Date.now() - recorded.startedAt : undefined;
            hooks.onToolEnd?.({
              toolCallId: String(event.toolCallId), tool, label,
              outcome: event.isError ? 'error' : 'ok',
              ...(durationMs !== undefined ? { durationMs } : {}),
            });
          }
        });
        await session.prompt(superagentPrompt(ctx));
        await session.waitForIdle();
      });
      let produced = definitions.result();
      // A status answer is a complete turn: never spend a second model round on a nudge.
      if (!produced.proposal && !produced.inquiryAnswer) {
        // Legal but off-contract model output: nudge once in the same session, then re-check.
        attempts = 2;
        await withTimeout(async () => {
          await session.prompt(SUPERAGENT_NUDGE_PROMPT, { streamingBehavior: 'followUp' });
          await session.waitForIdle();
        });
        produced = definitions.result();
      }
      const assistantText = session.getLastAssistantText()?.trim() || null;
      if (!produced.proposal && !produced.inquiryAnswer) throw new SuperagentFallback('proposal_missing', `proposal_missing after ${attempts} attempt(s)`);
      return {
        proposal: produced.proposal, assistantText, traces: ledger.traces, degradeReason: produced.degradeReason,
        inquiryAnswer: produced.inquiryAnswer ?? null, attempts,
      };
    } finally {
      if (deadline) clearTimeout(deadline);
      removeAbort?.();
      unsubscribe?.();
      session.dispose();
    }
  }
}

export type ConfiguredSuperagent = { engine: 'pi'; runner: SuperagentRunner } | { engine: 'rules'; fallbackReason: string | null };

export interface SuperagentEnv { [key: string]: string | undefined }

/** Build the Superagent lane from environment. Any misconfiguration falls back to the rules engine. */
export async function configureSuperagent(
  env: SuperagentEnv,
  deps: { createRuntime?: SuperagentRuntimeFactory; factory?: SuperagentSessionFactory; root?: string } = {},
): Promise<ConfiguredSuperagent> {
  const mode = env.SUPERAGENT_ENGINE ?? 'rules';
  requireRule(mode === 'rules' || mode === 'pi', 'SUPERAGENT_ENGINE must be rules or pi');
  if (mode === 'rules') return { engine: 'rules', fallbackReason: null };
  const provider = env.SUPERAGENT_MODEL_PROVIDER ?? env.PI_MODEL_PROVIDER;
  const modelId = env.SUPERAGENT_MODEL_ID ?? env.PI_MODEL_ID;
  if (!provider || !modelId) return { engine: 'rules', fallbackReason: 'superagent_model_unconfigured' };
  const timeoutMs = Number(env.SUPERAGENT_TIMEOUT_MS ?? 60000);
  requireRule(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 600000, 'invalid_superagent_timeout');
  const root = resolve(deps.root ?? env.DATA_DIR ?? '.data');
  const modelsPath = resolve(env.PI_MODELS_PATH ?? resolve(homedir(), '.pi/agent/models.json'));
  const authPath = resolve(env.PI_AUTH_PATH ?? resolve(homedir(), '.pi/agent/auth.json'));
  const workspaceRoot = resolve(env.SUPERAGENT_WORKSPACE_ROOT ?? resolve(root, 'superagent-workspaces'));
  try {
    const runtime = await (deps.createRuntime ?? (options => ModelRuntime.create(options)))({
      modelsPath, authPath, modelsStorePath: resolve(workspaceRoot, 'models-store.json'), allowModelNetwork: false,
    });
    if (!runtime.getModel(provider, modelId)) return { engine: 'rules', fallbackReason: 'superagent_model_unavailable' };
    const config: SuperagentModelConfig = { model: { provider, id: modelId }, runtime, workspaceRoot, timeoutMs };
    return { engine: 'pi', runner: new PiSuperagent(config, deps.factory) };
  } catch {
    return { engine: 'rules', fallbackReason: 'superagent_model_init_failed' };
  }
}