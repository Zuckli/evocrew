import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { Type } from 'typebox';

const execFileAsync = promisify(execFile);
import {
  createAgentSession,
  createBashToolDefinition,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type CreateAgentSessionOptions,
  type ModelRuntime,
  type ToolDefinition,
  type FileEntry,
} from '@earendil-works/pi-coding-agent';
import { ProjectWorkspaceVfs } from '@harness/adapters';
import { digest, DomainError, redactPublicString, requireRule } from '@harness/domain';
import {
  ANYSEARCH_EXTENSION_SPEC,
  DEFAULT_EXTENSION_REGISTRY,
  ExtensionRegistry,
  HERMES_PERSONA_EXTENSION_SPEC,
  roleResourceLoader,
  type ExtensionRegistry as RoleRegistry,
} from '@harness/role-extensions';
import type { ContextManifest } from '@harness/contracts';
import type { EngineContext, EngineResult, PiEngine } from './engine.js';
import type { SessionTree } from './snapshot.js';
import { createStallDetector } from './stall-detector.js';
import { workerIdentity } from './role-identity.js';
import {
  assertToolAllowed,
  buildRoleHost,
  createBudgetGuard,
  planEvidence,
  promptTokenBudget,
  proposePlanParameters,
  toolViolation,
  validatePlan,
  type ProposedPlan,
  type RoleHost,
  type RoleToolName,
} from './role-host.js';

export type ControlledModelRuntime = (manifest: ContextManifest) => Promise<ModelRuntime>;
export type SessionFactory = (options: CreateAgentSessionOptions) => Promise<{ session: AgentSession; modelFallbackMessage?: string }>;

const PROMPT_TEXT: Record<RoleHost['role'], string> = {
  leader_decision: '请依据系统提示中的「# 项目背景与工作区资产」、「# 其他工作项」与「# 邮箱」（若挂载了项目沙箱则先用 ls/read 检视 PROJECT_BRIEF.md 与 inputs/，必要时可用 anysearch 检索背景）完成本轮统筹调度（注意：你只做拆解分配、指导与把关，绝不亲自写报告或代码）：① 若是新建项目且需求有关键模糊点，调用 reply_user(mode="clarifying") 用自然人话向用户简明确认；若需求清晰或已确认，调用 propose_plan 编排精干工作项（优先按实质模块/子问题并行拆分，避免凭空增设脱离用户需求的纯口径免责或繁琐多层质检节点；末端收口项设 is_final_delivery=true 交由 Worker 产出最终交付成果）并用 reply_user(mode="plan_explanation") 说明分工；② 若收到用户新消息：纯咨询直接用 reply_user(mode="discussion") 自然答复；局部微调/补充需求（非 180° 大改）优先调用 direct_worker 或 broadcast_team_notice 让原 Worker 在原会话继续改进或自检，并用 reply_user 告知用户；唯有方向大改或增删任务结构时才调用 propose_plan；③ 若收到失败复盘报告，调用 manage_failed_workitem 决定恢复策略。',
  workitem_execution: '请依据系统提示中的「# 当前工作项」执行本轮任务：若需联网搜索优先使用 anysearch；直奔核心问题与深层机制展开实质内容（除非用户要求，勿堆砌方法论/口径免责章节）；在沙箱完成产出后调用 submit_deliverable（若本工作项为最终交付项 is_final_delivery=true，先将零内部代号、完整深入的终稿写入文件并通过 submit_deliverable 校验，再调用 publish_project_delivery 传入 report_file 原字节发布该完整文件全文），若有受控动作槽请通过 propose_operation 提交。',
  direct_execution: '请依据系统提示中的「# 当前工作项」执行本轮任务：用 propose_operation 提交已签发动作槽，只有需要调整计划时才调用 propose_plan。',
  worker_reflection: '请复盘你刚完成并通过验收的工作项：仅当本轮沉淀了可跨项目复用的实质性手艺（如核心机制分析框架、工程实现模式、高效工具技巧）时调用 skill_manage 创建或修补 SKILL.md（常规执行若既有技能已覆盖则无需强行新建/膨胀技能，直接收口），并按需更新个人画像摘要。严禁把单项目的章节模板、编号代号写成死规矩，也严禁堆砌防御性免责声明或拒绝下结论的保守套话。',
  worker_failure_reflection: '你刚执行的业务工作项未能完成而终止。请查看系统提示中的失败遥测与当前工作目录下的中间文件，必要时调用 memory_manage 记录精炼避坑经验，然后必须调用 submit_failure_report 向 Leader 提交失败根因、已完成进展、可继承草稿文件与恢复建议（严禁建议下一轮将完整成果交文件而对外 publish_project_delivery 只发简短结论——终局发布必须通过 report_file 原样发布完整文件全文）。',
  leader_delivery: '请检视 PROJECT_BRIEF.md、inputs/ 与 deliverables/ 下的已验收成果，按项目体裁合成为零内部代号、普通读者直接能看懂的完整成果文件，写入工作区后调用 publish_project_delivery（优先传 report_file 原样发布完整文件全文，严禁缩写）。',
  team_dream: '请审阅系统提示中的「# 团队做梦整编摘要」，以“做减法、去方言、反官僚膨胀”为核心：用 view_team_skill / harmonize_member_skill 修剪个体技能中的项目方言、固定体裁模板与过度防御免责套话，用 manage_team_playbook 维护真正跨领域通用（代码/数据/调研皆适用）的精简高信噪比协作准则（主动删改特定领域编号/分档、繁琐多层质检仪式或“只写简短结论”等歧义规则），用 consolidate_fork_member 归并或晋升分身，最后调用 complete_team_dream 收口。',
};

/**
 * Validates that a user-facing final delivery report does not leak incomprehensible internal
 * scaffolding codes, host runtime debug metadata, or QA mutation-testing bureaucracy.
 */
export function validateUserFacingDeliveryReport(reportMarkdown: string): { ok: true } | { ok: false; issues: string[] } {
  const issues: string[] = [];
  // 1. Dangling internal ledger bracket tags like `[F-01]`, `[R-04]`, `[C1-02]`, `[Cn-01]`, `[GAP-03]`, `[GT-01]` (excluding real Markdown links `[...](...)`)
  const ledgerTagMatches = reportMarkdown.match(/\[(?:F|R|I|V|S|GAP|GT|BF|ISO|Cn|C\d+|AL|ID|CE|RD|K-[RX])-\d{1,3}\](?!\()/g) ?? [];
  if (ledgerTagMatches.length >= 2) {
    const sample = [...new Set(ledgerTagMatches)].slice(0, 5).join('、');
    issues.push(`正文残留 ${ledgerTagMatches.length} 处内部台账外键编号（如 ${sample}），普通读者无法理解悬空代号；请将其脱壳删除，需要说明信息来源时直接用自然语言写出真实公开文件或机构名称`);
  }

  // 2. Host internal reserved identifiers & debug fields
  const hostLeakMatches = reportMarkdown.match(/__(?:leader_plan|leader_deliver|worker_deliver|team_dream|reflect__|fail_reflect__)|plan_digest|policy_version|全局\s*epoch\s*\d+|沙箱\s*VFS\s*基线|plane-[0-9a-f]{8}-[0-9a-f]{4}-/gi) ?? [];
  if (hostLeakMatches.length > 0) {
    const sample = [...new Set(hostLeakMatches)].slice(0, 4).join('、');
    issues.push(`正文混入了宿主内部系统调试字段（${sample}），请彻底移除系统内部运行元数据`);
  }

  // 3. Internal QA self-test / regex exemption / backfill ticket bureaucracy
  const qaJargonMatches = reportMarkdown.match(/假\s*PASS\s*防护|反向变异自证|禁区行豁免|未豁免\s*\d+\s*处|回填请求.*BF-\d+/g) ?? [];
  if (qaJargonMatches.length > 0) {
    issues.push(`正文混入了内部机检脚本自测/豁免/回填工单过程账（${qaJargonMatches.slice(0, 3).join('、')}），最终交付报告应只呈现面向读者的完整实质成果`);
  }

  // 4. Anti-human "不可归因" taxonomy spam
  const unattributableCount = (reportMarkdown.match(/不可归因/g) ?? []).length;
  if (unattributableCount >= 3) {
    issues.push(`正文出现 ${unattributableCount} 处内部审计黑话「不可归因」，请改用自然平实的中文准确描述事实关系，切勿将客观事实贴上内部审计分档标签`);
  }

  return issues.length > 0 ? { ok: false, issues } : { ok: true };
}

/**
 * Builds the conversational turn prompt for `session.prompt(...)`.
 * Supports seamless in-thread continuation BOTH for Leader (`leader_decision`) AND for Workers (`workitem_execution`)
 * woken up in their original Pi session for review rework, Leader targeted directives, or broadcast self-checks!
 */
export function buildTurnPrompt(host: RoleHost, manifest: ContextManifest, hasRestore: boolean): string {
  if (host.role === 'workitem_execution' && host.sandboxEnabled) {
    const ctx = manifest.project_context;
    const isFinal = Boolean(manifest.workitem.meta?.is_final_delivery || ctx?.is_final_delivery);
    const finalReminder = isFinal
      ? '\n\n【终局交付提醒】本工作项负责向用户输出最终《项目交付报告》：请确保在沙箱文件中产出完整、深入、零内部代号的人类可读成果，先调用 `submit_deliverable` 通过校验，再调用 `publish_project_delivery` 传入 `report_file` 原字节发布该完整文件全文（严禁另写简短摘要替代全文）。'
      : '';

    if (hasRestore && ctx) {
      const blocks: string[] = [];
      if (ctx.reopen_mode === 'review_rework' && ctx.last_review_feedback) {
        blocks.push(
          '【Leader 评审打回改进意见（同一会话续改）】',
          ctx.last_review_feedback.trim(),
          '',
          '请直接基于当前工作目录中已保留的草稿与成果文件进行针对性修改（不要从零重做），修改完成后重新提交。',
        );
      } else if (ctx.reopen_mode === 'leader_directive' && ctx.leader_directive) {
        blocks.push(
          '【Leader 传达用户新增/调整要求（同一会话增量更新）】',
          ctx.leader_directive.trim(),
          '',
          '请在当前已有成果基础上完成增量补充或调整，完成后重新调用工具提交最新交付物。',
        );
      } else if (ctx.reopen_mode === 'broadcast_self_check') {
        const targetBc =
          (ctx.team_broadcasts ?? []).find(b => b.id === ctx.self_check_broadcast_id) ?? ctx.team_broadcasts?.at(-1);
        blocks.push(
          '【Leader 全局微调通知 · 已完成工作项快速自检】',
          targetBc ? targetBc.notice : '请对照系统提示中的最新全局微调通知自检。',
          '',
          '请快速核查你在当前工作目录下已产出的交付文件是否符合上述微调要求：① 若现有产物已满足或不受该微调影响，无需重写文件，直接调用 `submit_deliverable`（终局项同步调用 `publish_project_delivery`）确认原产物即可快速结案；② 若需局部微调，请在原文件上做最小化精准修改后重新提交。',
        );
      } else if (ctx.leader_retry_guidance) {
        blocks.push(
          '【上一轮中断后续跑指导】',
          ctx.leader_retry_guidance.trim(),
          '',
          '当前工作目录已保留你上一轮写入的草稿文件，请先检查已有文件并继续完成交付。',
        );
      }
      if (blocks.length > 0) {
        return `${blocks.join('\n')}${finalReminder}`;
      }
    }

    const initialExtras: string[] = [];
    if (ctx?.leader_directive) {
      initialExtras.push(`【Leader 特别执行指示】：${ctx.leader_directive.trim()}`);
    }
    if (ctx?.team_broadcasts?.length) {
      initialExtras.push(
        `【团队全局微调要求】：\n${ctx.team_broadcasts.slice(-3).map(b => `- ${b.notice}`).join('\n')}`,
      );
    }
    return [PROMPT_TEXT.workitem_execution, ...initialExtras].join('\n\n') + finalReminder;
  }

  if (host.role === 'leader_delivery' && host.sandboxEnabled && hasRestore && manifest.project_context?.last_review_feedback) {
    return [
      '【Leader 评审打回改进意见（同一会话续改）】',
      manifest.project_context.last_review_feedback.trim(),
      '',
      '请基于上述反馈直接修正并重新调用 `publish_project_delivery` 发布面向人类读者清晰可读的最终交付报告。',
    ].join('\n');
  }

  if (host.role !== 'leader_decision' || !host.sandboxEnabled) {
    return PROMPT_TEXT[host.role];
  }
  const userMessages: string[] = [];
  const failureNotices: string[] = [];
  for (const entry of manifest.mailbox_inputs ?? []) {
    const raw = String(entry.text ?? '').trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as {
        kind?: unknown;
        text?: unknown;
        workitem_id?: unknown;
        workitem_title?: unknown;
        failure_report?: { root_cause?: unknown; recommended_action?: unknown };
      };
      if (parsed.kind === 'Message' && typeof parsed.text === 'string' && parsed.text.trim()) {
        const msg = parsed.text.trim();
        if (!msg.startsWith('项目上下文与附件已就绪，请纵览')) {
          userMessages.push(msg);
        }
      } else if (parsed.failure_report && typeof parsed.workitem_id === 'string') {
        failureNotices.push(
          `子任务「${String(parsed.workitem_title ?? parsed.workitem_id)}」（${parsed.workitem_id}）运行受阻，根因：${String(parsed.failure_report.root_cause ?? '待查')}（建议动作：${String(parsed.failure_report.recommended_action ?? 'retry_same_worker')}）`,
        );
      }
    } catch {
      /* ignore non-json mailbox payloads */
    }
  }
  // Fallback: if mailbox entry came from a legacy row without `text`, pull the newest user turn from `leader_dialogue`
  if (userMessages.length === 0 && failureNotices.length === 0 && hasRestore) {
    const lastDialogue = manifest.project_context?.leader_dialogue?.at(-1);
    if (lastDialogue?.role === 'user' && lastDialogue.text.trim()) {
      userMessages.push(lastDialogue.text.trim());
    }
  }

  if (hasRestore && userMessages.length > 0) {
    return [
      userMessages.join('\n\n'),
      '',
      '---',
      '（宿主提示：你正在与用户的同一个连续对话中续聊，最新工作项状态已在系统提示同步。① 纯咨询无需改任务时直接调用 reply_user(mode="discussion")；② 用户提出局部需求补充或口径微调（非 180° 大改）时，优先调用 direct_worker 或 broadcast_team_notice 让原 Worker 在原会话继续改进或自检，无需重规划换人，并用 reply_user 同步用户；③ 用户要求方向大改或增删合并工作项结构时，调用 propose_plan 提交完整工作项清单并用 reply_user(mode="plan_explanation") 说明。调用 reply_user 后直接结束本轮，不要重复输出机械模板。）',
    ].join('\n');
  }

  if (hasRestore && failureNotices.length > 0) {
    return [
      '【收到子任务失败复盘报告】',
      ...failureNotices.map(f => `- ${f}`),
      '',
      '请结合系统提示中的最新状态，调用 manage_failed_workitem 决定恢复策略（或调用 propose_plan 拆分过重工作项），并用 reply_user 简明同步你的恢复安排。',
    ].join('\n');
  }

  if (!hasRestore && userMessages.length > 0) {
    return [userMessages.join('\n\n'), '', '---', PROMPT_TEXT.leader_decision].join('\n');
  }

  return PROMPT_TEXT.leader_decision;
}

/**
 * 上一轮被输出上限截断（stop_reason='length'）后的续跑指令。
 * 关键要求：**先落盘再思考**、单次写小文件、禁止再输出长篇 thinking —— 直接针对
 * "把整张表在脑子里推完、预算耗尽、零工具调用" 这个失效模式。
 */
const LENGTH_CONTINUATION_LIMIT = 1;
const LENGTH_CONTINUATION_PROMPT: Record<RoleHost['role'], string> = {
  leader_decision: '上一轮回复被输出长度上限截断（reasoning 与答案共享 max_tokens）。请立刻用工具把已经想好的内容落盘，不要再输出长篇思考：先调用 propose_plan（或 manage_failed_workitem）提交当前已确定的内容，一次一个工具调用。',
  workitem_execution: '上一轮回复被输出长度上限截断（thinking 吃满了 max_tokens，没有任何工具调用）。请立刻用工具把已经想好的内容落盘，禁止再输出长篇思考：先用 write/bash 把当前段落写成小文件（单文件 ≤120 行，可分多次），写完立刻调用 submit_deliverable。',
  direct_execution: '上一轮回复被输出长度上限截断。请立刻调用 propose_operation 提交已签发动作槽，不要再输出长篇思考。',
  worker_reflection: '上一轮回复被输出长度上限截断。请立刻调用 skill_manage 写入已提炼的技能内容（一次一个文件），不要再输出长篇思考。',
  worker_failure_reflection: '上一轮回复被输出长度上限截断。请立刻调用 submit_failure_report 提交已掌握的根因与进展，不要再输出长篇思考。',
  leader_delivery: '上一轮回复被输出长度上限截断。请立刻调用 publish_project_delivery 提交已整理的交付报告，不要再输出长篇思考。',
  team_dream: '上一轮回复被输出长度上限截断。请立刻调用 complete_team_dream 提交整编总结，不要再输出长篇思考。',
};

const SENSITIVE_ENV_PREFIXES = [
  'DATABASE_URL',
  'TEST_DATABASE_URL',
  'BFF_SIGNING_KEY',
  'PLANE_API_KEY',
  'HARNESS_SERVICE_TOKENS',
  'HARNESS_API_TOKEN',
  'HARNESS_WORKER_TOKEN',
  'HARNESS_SCHEDULER_TOKEN',
  'ANYSEARCH_API_KEY',
  'OPENAI_API_KEY',
  'BRAVE_API_KEY',
  'EXA_API_KEY',
  'TAVILY_API_KEY',
  'PERPLEXITY_API_KEY',
  'GEMINI_API_KEY',
];

function sanitizeChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (SENSITIVE_ENV_PREFIXES.some(prefix => key === prefix || key.startsWith(`${prefix}_`))) continue;
    clean[key] = value;
  }
  return clean;
}

function truncateVerifyOutput(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 8192) return trimmed;
  return `${trimmed.slice(0, 2048)}\n... [truncated ${trimmed.length - 8192} chars] ...\n${trimmed.slice(-6144)}`;
}

async function runSandboxVerifyCommand(workspace: string, command: string): Promise<{ exitCode: number; output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('/bin/sh', ['-c', command], {
      cwd: workspace,
      env: sanitizeChildEnv(process.env),
      timeout: 60000,
      maxBuffer: 1024 * 1024,
    });
    const combined = [stdout, stderr].filter(Boolean).join('\n');
    return { exitCode: 0, output: truncateVerifyOutput(combined) };
  } catch (error) {
    const err = error as { code?: unknown; killed?: boolean; stdout?: string; stderr?: string; message?: string };
    const exitCode = typeof err.code === 'number' ? err.code : err.killed ? 124 : 1;
    const combined = [err.stdout ?? '', err.stderr ?? '', !err.stdout && !err.stderr ? (err.message ?? '') : '']
      .filter(Boolean)
      .join('\n');
    return { exitCode, output: truncateVerifyOutput(combined) };
  }
}

function summarizeArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v.length > 240 ? `${v.slice(0, 240)}…` : v;
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
    else if (Array.isArray(v)) out[k] = `[${v.length} items]`;
    else out[k] = '[object]';
  }
  return out;
}

function extractToolText(result: unknown): string {
  if (!result || typeof result !== 'object') return '';
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return '';
  return content
    .map(item => (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string' ? (item as { text: string }).text : ''))
    .filter(Boolean)
    .join('\n')
    .slice(0, 600);
}

const HERMES_DEFAULT_REGISTRY = new ExtensionRegistry([HERMES_PERSONA_EXTENSION_SPEC]);
const SANDBOX_ANYSEARCH_REGISTRY = new ExtensionRegistry([ANYSEARCH_EXTENSION_SPEC]);
const SANDBOX_FULL_REGISTRY = new ExtensionRegistry([HERMES_PERSONA_EXTENSION_SPEC, ANYSEARCH_EXTENSION_SPEC]);

/** Real SDK boundary. Runtime/credentials must be explicitly injected by the deployment. */
export class PiSdkAdapter implements PiEngine {
  constructor(
    readonly workspaceRoot: string,
    readonly runtime: ControlledModelRuntime,
    readonly factory: SessionFactory = createAgentSession,
    readonly runTimeoutMs = 600000,
    readonly registry: RoleRegistry = DEFAULT_EXTENSION_REGISTRY,
    readonly vfs?: ProjectWorkspaceVfs,
    /** 单个工具调用「完全无输出」的上限；抓长页面/写大文件只要还在出流式输出就不会被判死。 */
    readonly toolTimeoutMs = 900000,
  ) {}

  async run(c: EngineContext): Promise<EngineResult> {
    requireRule(c.manifest.pi_version === '1.4.0', 'pi_version_incompatible');
    // 先解析模型，提示装配的 token 预算按模型的真实窗口来定，而不是写死的常数。
    const runtime = await this.runtime(c.manifest);
    const model = runtime.getModel(c.manifest.model.provider, c.manifest.model.id);
    requireRule(model, 'configured_model_unavailable');
    const host = buildRoleHost(c.manifest, { token_budget: promptTokenBudget(model.contextWindow) });
    const guard = createBudgetGuard(host.budget);

    let workspace: string;
    if (host.sandboxEnabled && this.vfs) {
      if (
        (host.role === 'worker_reflection' || host.role === 'worker_failure_reflection') &&
        c.manifest.project_context?.reflection_source_attempt_id
      ) {
        const sourceLayer = this.vfs.layerPath(c.manifest.project_context.reflection_source_attempt_id);
        const sourceMeta = await this.vfs.readLayerMeta(c.manifest.project_context.reflection_source_attempt_id);
        workspace = sourceMeta ? sourceLayer : (await this.vfs.mountAttemptLayer({
          tenantId: c.manifest.tenant_id,
          projectId: c.manifest.project_id,
          attemptId: c.manifest.attempt_id,
          workitemId: c.manifest.workitem.id,
        })).layerPath;
      } else {
        const carryFrom =
          host.role === 'workitem_execution' && c.manifest.project_context?.carry_over_attempt_id
            ? c.manifest.project_context.carry_over_attempt_id
            : undefined;
        const mounted = await this.vfs.mountAttemptLayer({
          tenantId: c.manifest.tenant_id,
          projectId: c.manifest.project_id,
          attemptId: c.manifest.attempt_id,
          workitemId: c.manifest.workitem.id,
          ...(carryFrom ? { seedFromAttemptId: carryFrom } : {}),
        });
        workspace = mounted.layerPath;
      }
    } else {
      workspace = resolve(this.workspaceRoot, digest([c.manifest.tenant_id, c.manifest.project_id, c.manifest.attempt_id]).slice(7));
      await mkdir(workspace, { recursive: true });
    }
    const agentDir = resolve(this.workspaceRoot, '.agents', digest([c.manifest.tenant_id, c.manifest.attempt_id]).slice(7));
    await mkdir(agentDir, { recursive: true });

    if (host.context.truncated) {
      c.emit({
        kind: 'context_truncated',
        payload: {
          role: host.role,
          dropped: host.context.dropped,
          mailbox: host.context.mailbox,
          estimated_tokens: host.context.estimated_tokens,
          token_budget: host.context.token_budget,
          labels: host.labels,
        },
      });
    }

    const manager = c.restore
      ? SessionManager.inMemory(workspace, undefined, [c.restore.header, ...c.restore.entries] as unknown as FileEntry[])
      : SessionManager.inMemory(workspace);
    if (c.restore) {
      if (c.restore.active_leaf_id === null) manager.resetLeaf();
      else manager.branch(c.restore.active_leaf_id);
    }

    let session: AgentSession | null = null;
    let pause = false;
    let settled = false;
    let aborted = false;
    let stopReason: EngineResult['stopReason'] = 'stop';
    let lastAssistantStopReason = 'stop';
    let lengthContinuations = 0;
    const evidence: string[] = [];
    let planAttempts = 0;
    let acceptedPlan: ProposedPlan | null = null;
    let planKept = false;
    let failureDecisionMade = false;
    let workerDirectiveIssued = false;
    let teamBroadcastPublished = false;
    let leaderReplySubmitted = false;
    // 本轮已经用 `reply_user` 把答案交给用户了：其后模型再多说的一两句内部收尾（“已按要求停止推进…”）
    // 是自言自语，不是给用户的答复，必须打上 source 标记，避免覆盖聊天窗里真正的 reply_user 正文。
    let leaderRepliedInAttempt = false;
    let failureReportSubmitted = false;
    let deliveryPublished = false;
    let dreamCompleted = false;
    let dreamActions = 0;
    let reflectionActions = 0;
    let stalledExhaustion: { limit: 'timeout'; value: number } | null = null;
    const selfManagedToolNames = new Set([
      'propose_operation',
      'propose_plan',
      'keep_current_plan',
      'manage_failed_workitem',
      'direct_worker',
      'broadcast_team_notice',
      'reply_user',
      'submit_deliverable',
      'submit_failure_report',
      'inspect_team_profiles',
      'publish_project_delivery',
      'view_team_skill',
      'manage_team_playbook',
      'harmonize_member_skill',
      'consolidate_fork_member',
      'complete_team_dream',
    ]);

    const abort = () => { void session?.abort(); };
    const exhaust = (failure: 'budget' | 'plan'): never => {
      if (failure === 'budget') {
        const exhaustion = guard.exhausted ?? { limit: 'max_turns' as const, value: host.budget.maxTurns };
        c.emit({ kind: 'budget_exhausted', payload: { ...exhaustion, used: guard.used, labels: host.labels } });
      } else {
        c.emit({ kind: 'plan_rejected', payload: { role: host.role, reason_code: 'plan_invalid', attempts: planAttempts } });
      }
      pause = true;
      setTimeout(abort, 0);
      throw new DomainError(failure === 'budget' ? 'budget_exhausted' : 'plan_rejected');
    };
    const authorize = (tool: RoleToolName, toolCallId: string): void => {
      try {
        assertToolAllowed(host, tool);
      } catch (error) {
        c.emit({ kind: 'role_tool_violation', payload: { ...toolViolation(host, tool), tool_call_id: toolCallId } });
        throw error;
      }
    };
    const spend = (): void => {
      try {
        guard.beginToolCall();
      } catch (error) {
        exhaust('budget');
        throw error;
      }
    };

    const customTools: ToolDefinition[] = [];

    if (host.tools.includes('bash')) {
      const safeBash = createBashToolDefinition(workspace, {
        exposeSessionEnvironment: false,
        spawnHook: ctx => ({
          command: ctx.command,
          cwd: workspace,
          env: sanitizeChildEnv(ctx.env),
        }),
      });
      customTools.push(safeBash as unknown as ToolDefinition);
    }

    if (host.tools.includes('propose_operation')) {
      const parameters = Type.Object(
        { effect_id: Type.String(), payload_digest: Type.String(), args: Type.Record(Type.String(), Type.Unknown()) },
        { additionalProperties: false },
      );
      const operationTool: ToolDefinition<typeof parameters> = {
        name: 'propose_operation',
        label: '受控动作提案',
        description: 'Propose one host-issued action slot through the Gateway.',
        parameters,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('propose_operation', callId);
          spend();
          const slot = c.manifest.action_slots.find(s => s.effect_id === args.effect_id);
          requireRule(slot && slot.payload_digest === args.payload_digest, 'unissued_action_slot');
          const startedAt = Date.now();
          const started = {
            tool_call_id: callId,
            effect_id: args.effect_id,
            tool: 'propose_operation',
            action: redactPublicString(String(slot.action), 120),
            target: redactPublicString(String(slot.target), 240),
          };
          c.emit({ kind: 'tool.started', payload: started });
          try {
            const result = await c.propose(args.effect_id, args.payload_digest, args.args as Record<string, unknown>, callId);
            c.emit({ kind: 'tool.finished', payload: { ...started, outcome: result.disposition, duration_ms: Date.now() - startedAt } });
            if (result.disposition === 'confirmed' || result.disposition === 'existing') evidence.push(`effect:${args.effect_id}`);
            else {
              pause = true;
              setTimeout(() => { void session?.abort(); }, 0);
            }
            return { content: [{ type: 'text', text: JSON.stringify(result) }], details: { effect_id: args.effect_id, disposition: result.disposition } };
          } catch (error) {
            c.emit({
              kind: 'tool.finished',
              payload: {
                ...started,
                outcome: 'error',
                duration_ms: Date.now() - startedAt,
                reason_code: redactPublicString(error instanceof Error ? error.message : 'tool_failed', 120),
              },
            });
            throw error;
          }
        },
      };
      customTools.push(operationTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('propose_plan')) {
      const planTool: ToolDefinition<typeof proposePlanParameters> = {
        name: 'propose_plan',
        label: '结构化计划提案',
        description: 'Submit one structured plan (workitems with acceptance criteria, dependencies, and optional worker matching hints) for host validation.',
        parameters: proposePlanParameters,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('propose_plan', callId);
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'propose_plan' } });
          if (teamBroadcastPublished) {
            c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'propose_plan', outcome: 'invalid', reason_code: 'broadcast_replan_conflict', duration_ms: Date.now() - startedAt } });
            return {
              content: [{ type: 'text', text: JSON.stringify({ ok: false, status: 'broadcast_incompatible_with_replan', instruction: '同一轮内已发布全局微调通知（broadcast_team_notice），禁止同时调用 propose_plan 重规划；微调通知仅用于不改变任务结构的局部调整。' }) }],
              details: { ok: false },
            };
          }
          planAttempts += 1;
          const acceptedWorkitems = (c.manifest.project_context?.current_workitems ?? [])
            .filter(w => w.accepted)
            .map(w => ({ id: w.id, title: w.title }));
          const validation = validatePlan(args, { acceptedWorkitems });
          if (!validation.ok) {
            c.emit({
              kind: 'tool.finished',
              payload: {
                tool_call_id: callId,
                tool: 'propose_plan',
                outcome: 'invalid',
                reason_code: 'plan_invalid',
                errors: validation.errors.slice(0, 20),
                duration_ms: Date.now() - startedAt,
              },
            });
            if (planAttempts > 1) exhaust('plan');
            return {
              content: [{ type: 'text', text: JSON.stringify({ ok: false, status: 'plan_rejected_by_host', errors: validation.errors, attempts_left: 1, instruction: '请修正上述问题后再次调用 propose_plan；只有一次修正机会。' }) }],
              details: { ok: false, errors: validation.errors, attempts_left: 1 },
            };
          }
          acceptedPlan = validation.plan as ProposedPlan;
          evidence.push(planEvidence(acceptedPlan));
          c.emit({
            kind: 'plan.proposed',
            payload: {
              role: host.role,
              workitems: acceptedPlan.workitems,
              rationale: acceptedPlan.rationale,
              digest: digest(acceptedPlan),
              labels: host.labels,
            },
          });
          c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'propose_plan', outcome: 'accepted', duration_ms: Date.now() - startedAt } });
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, status: 'plan_accepted_by_host', workitems: acceptedPlan.workitems.length, digest: digest(acceptedPlan) }) }],
            details: { ok: true },
          };
        },
      };
      customTools.push(planTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('keep_current_plan')) {
      const keepParams = Type.Object(
        {
          reason: Type.String({ description: '经核查当前计划无需改动的原因说明' }),
        },
        { additionalProperties: false },
      );
      const keepTool: ToolDefinition<typeof keepParams> = {
        name: 'keep_current_plan',
        label: '维持当前计划不变并收口',
        description: 'Acknowledge the wake batch and explicitly keep the current execution plan unchanged when no replanning or user question is needed.',
        parameters: keepParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('keep_current_plan', callId);
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'keep_current_plan' } });
          const cleanReason = args.reason.trim().slice(0, 2000);
          requireRule(cleanReason.length > 0, 'keep_plan_reason_empty');
          const payload = { reason: cleanReason };
          const d = digest(payload);
          planKept = true;
          evidence.push(`plan_kept:${d}`);
          c.emit({ kind: 'leader.plan_kept', payload: { ...payload, digest: d } });
          c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'keep_current_plan', outcome: 'accepted', duration_ms: Date.now() - startedAt } });
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, digest: d }) }],
            details: { ok: true, digest: d },
          };
        },
      };
      customTools.push(keepTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('inspect_team_profiles')) {
      const inspectParams = Type.Object({}, { additionalProperties: false });
      const inspectTool: ToolDefinition<typeof inspectParams> = {
        name: 'inspect_team_profiles',
        label: '查看绑定团队成员画像库',
        description: 'Inspect bound team worker personas, blank-slate status, specialty tags, and distilled Hermes skills.',
        parameters: inspectParams,
        executionMode: 'sequential',
        execute: async callId => {
          authorize('inspect_team_profiles', callId);
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'inspect_team_profiles' } });
          const personas = c.inspectTeamProfiles ? await c.inspectTeamProfiles() : (c.manifest.project_context?.team_personas ?? []);
          c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'inspect_team_profiles', outcome: 'ok', duration_ms: Date.now() - startedAt } });
          return { content: [{ type: 'text', text: JSON.stringify({ team_personas: personas }) }], details: { ok: true } };
        },
      };
      customTools.push(inspectTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('reply_user')) {
      const replyUserParams = Type.Object(
        {
          mode: Type.Union(
            [
              Type.Literal('clarifying'),
              Type.Literal('discussion'),
              Type.Literal('plan_explanation'),
            ],
            { description: 'clarifying=需求存在模糊点需先向用户提问澄清（暂不生成计划）；discussion=直接回复用户咨询或沟通而不改动计划；plan_explanation=配合 propose_plan 向用户补充说明本次计划或调整要点' },
          ),
          message: Type.String({ description: '向用户展示的清晰、自然、结构化中文回复正文' }),
          questions: Type.Optional(
            Type.Array(Type.String({ description: '需要用户确认或回答的具体问题（最多 4 条，简明直白）' }), { maxItems: 4 }),
          ),
          suggested_defaults: Type.Optional(
            Type.String({ description: '当 mode="clarifying" 时，给出你推荐的默认口径（方便用户一键点「按推荐默认直接规划」）' }),
          ),
        },
        { additionalProperties: false },
      );
      const replyUserTool: ToolDefinition<typeof replyUserParams> = {
        name: 'reply_user',
        label: '向用户发送澄清问题或统筹回复',
        description:
          'Send a direct conversational reply or requirement-clarification questions to the user in the Leader workspace without mutating the execution plan.',
        parameters: replyUserParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('reply_user', callId);
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'reply_user', mode: args.mode } });
          const cleanMessage = args.message.trim().slice(0, 6000);
          const cleanQuestions = (args.questions ?? []).map(q => q.trim().slice(0, 500)).filter(Boolean);
          const cleanDefaults = args.suggested_defaults?.trim().slice(0, 1500) ?? '';
          if (!cleanMessage) {
            c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'reply_user', outcome: 'invalid', duration_ms: Date.now() - startedAt } });
            return {
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'message must be non-empty' }) }],
              details: { ok: false },
            };
          }
          const payload = {
            mode: args.mode,
            message: cleanMessage,
            questions: cleanQuestions,
            ...(cleanDefaults ? { suggested_defaults: cleanDefaults } : {}),
          };
          const d = digest(payload);
          leaderReplySubmitted = true;
          leaderRepliedInAttempt = true;
          evidence.push(`leader_reply:${d}`);
          c.emit({ kind: 'leader.replied', payload: { ...payload, digest: d } });
          c.emit({
            kind: 'tool.finished',
            payload: { tool_call_id: callId, tool: 'reply_user', outcome: 'accepted', mode: args.mode, duration_ms: Date.now() - startedAt },
          });
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  digest: d,
                  mode: args.mode,
                  instruction: '该回复已直接展示在用户聊天窗口中。若无其他工具调用，请直接结束本轮（不要再在正文中重复输出相同内容或工作区核查总结）。',
                }),
              },
            ],
            details: { ok: true, digest: d },
          };
        },
      };
      customTools.push(replyUserTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('manage_failed_workitem')) {
      const manageFailedParams = Type.Object(
        {
          workitem_id: Type.String({ description: '失败的工作项 ID' }),
          action: Type.Union(
            [
              Type.Literal('retry_same_worker'),
              Type.Literal('reassign_worker'),
              Type.Literal('pause_for_human'),
            ],
            { description: '恢复动作：同人保留草稿重试 / 释放原 Worker 改派其他成员 / 暂停并等待人工介入' },
          ),
          preferred_member_id: Type.Optional(
            Type.String({ description: '当 action="reassign_worker" 时，可选指定接手的其他 Worker ID；不填则自动分配其他空闲或白板成员' }),
          ),
          preserve_drafts: Type.Optional(
            Type.Boolean({ description: '重试时是否克隆保留上一轮沙箱已写入的中间草稿文件（默认 retry_same_worker 为 true）' }),
          ),
          guidance: Type.String({ description: '给下一轮执行 Worker 的针对性避坑指导与策略调整说明（必填）' }),
          reason: Type.String({ description: '作出该恢复决策的中文理由' }),
        },
        { additionalProperties: false },
      );
      const manageFailedTool: ToolDefinition<typeof manageFailedParams> = {
        name: 'manage_failed_workitem',
        label: '处置失败子任务（重试/释放换人/暂停）',
        description:
          'Decide how to recover a failed worker subtask after reading its failure reflection report: retry with the same worker (preserving intermediate sandbox drafts), release and reassign to another worker, or pause for human intervention.',
        parameters: manageFailedParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('manage_failed_workitem', callId);
          spend();
          const startedAt = Date.now();
          c.emit({
            kind: 'tool.started',
            payload: { tool_call_id: callId, tool: 'manage_failed_workitem', workitem_id: args.workitem_id, action: args.action },
          });
          const wid = args.workitem_id.trim();
          const guidance = args.guidance.trim().slice(0, 4000);
          const reason = args.reason.trim().slice(0, 2000);
          if (!wid || !guidance || !reason) {
            c.emit({
              kind: 'tool.finished',
              payload: { tool_call_id: callId, tool: 'manage_failed_workitem', outcome: 'invalid', duration_ms: Date.now() - startedAt },
            });
            return {
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'workitem_id, guidance, and reason must be non-empty' }) }],
              details: { ok: false },
            };
          }
          const payload = {
            workitem_id: wid,
            action: args.action,
            ...(args.preferred_member_id?.trim() ? { preferred_member_id: args.preferred_member_id.trim() } : {}),
            preserve_drafts: args.preserve_drafts ?? (args.action === 'retry_same_worker'),
            guidance,
            reason,
          };
          const d = digest(payload);
          failureDecisionMade = true;
          evidence.push(`failure_decision:${d}`);
          c.emit({ kind: 'failure_recovery.decided', payload: { ...payload, digest: d } });
          c.emit({
            kind: 'tool.finished',
            payload: { tool_call_id: callId, tool: 'manage_failed_workitem', outcome: 'accepted', action: args.action, duration_ms: Date.now() - startedAt },
          });
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, digest: d, decision: payload }) }],
            details: { ok: true, digest: d },
          };
        },
      };
      customTools.push(manageFailedTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('direct_worker')) {
      const directWorkerParams = Type.Object(
        {
          workitem_id: Type.String({ description: '目标工作项 ID（来自「# 其他工作项」）' }),
          instruction: Type.String({ description: '下发给该工作项原负责 Worker 的具体补充要求或改进指导（运行中实时作为 steering 插入，已完成则唤醒同一 Worker 会话增量修改）' }),
          reason: Type.String({ description: '结合用户本轮新增/修改需求下发该指导的简明原因' }),
        },
        { additionalProperties: false },
      );
      const directWorkerTool: ToolDefinition<typeof directWorkerParams> = {
        name: 'direct_worker',
        label: '向工作项负责 Worker 下发同会话指导/Steering',
        description:
          'Send a targeted instruction to the Worker owning a specific workitem in response to a user requirement addition/refinement: injects live steering if running, or wakes the exact same Worker session with its drafts intact if already completed.',
        parameters: directWorkerParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('direct_worker', callId);
          requireRule(c.manifest.project_context?.has_user_message_wake === true, 'steering_requires_user_message_wake');
          spend();
          const startedAt = Date.now();
          const wid = args.workitem_id.trim();
          const instruction = args.instruction.trim().slice(0, 4000);
          const reason = args.reason.trim().slice(0, 1000);
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'direct_worker', workitem_id: wid } });
          const knownWork = (c.manifest.project_context?.current_workitems ?? []).find(w => w.id === wid);
          if (!wid || !instruction || !reason || !knownWork) {
            c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'direct_worker', outcome: 'invalid', duration_ms: Date.now() - startedAt } });
            return {
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: !knownWork ? `unknown workitem_id: ${wid}` : 'workitem_id, instruction, and reason are required' }) }],
              details: { ok: false },
            };
          }
          const payload = { workitem_id: wid, instruction, reason };
          const d = digest(payload);
          workerDirectiveIssued = true;
          evidence.push(`worker_directive:${d}`);
          c.emit({ kind: 'worker_directive.issued', payload: { ...payload, digest: d } });
          c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'direct_worker', outcome: 'accepted', workitem_id: wid, duration_ms: Date.now() - startedAt } });
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, digest: d, target_workitem: wid, note: '指导指令已记录：运行中 Worker 将实时收到 steering，已完成 Worker 将在原会话唤醒增量修改。别忘了调用 reply_user 向用户确认。' }) }],
            details: { ok: true, digest: d },
          };
        },
      };
      customTools.push(directWorkerTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('broadcast_team_notice')) {
      const broadcastParams = Type.Object(
        {
          notice: Type.String({
            description:
              '向全项目所有 Worker 发布的统一微调通知（≤500 字，仅限传达用户在既有目标下的口径、篇幅、侧重点或约束微调；严禁用于 180° 大转弯！）',
          }),
          scope_summary: Type.String({ description: '简述本次全局微调影响的方面（≤200 字）' }),
        },
        { additionalProperties: false },
      );
      const broadcastTool: ToolDefinition<typeof broadcastParams> = {
        name: 'broadcast_team_notice',
        label: '向全团队广播需求微调通知',
        description:
          'Broadcast a minor user requirement refinement (never a 180-degree pivot!) to all Workers: running Workers receive it as live steering, and already-completed Workers wake in their original session for a quick self-check.',
        parameters: broadcastParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('broadcast_team_notice', callId);
          requireRule(c.manifest.project_context?.has_user_message_wake === true, 'steering_requires_user_message_wake');
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'broadcast_team_notice' } });
          if (acceptedPlan) {
            c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'broadcast_team_notice', outcome: 'invalid', duration_ms: Date.now() - startedAt } });
            return {
              content: [{ type: 'text', text: JSON.stringify({ ok: false, status: 'broadcast_incompatible_with_replan', instruction: '你已调用 propose_plan 调整任务结构，禁止在同一轮混用 broadcast_team_notice（大改走重规划，微调才走广播）。' }) }],
              details: { ok: false },
            };
          }
          if (teamBroadcastPublished) {
            c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'broadcast_team_notice', outcome: 'invalid', duration_ms: Date.now() - startedAt } });
            return {
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'only one team broadcast allowed per turn' }) }],
              details: { ok: false },
            };
          }
          const cleanNotice = args.notice.trim();
          const cleanScope = args.scope_summary.trim().slice(0, 300);
          if (!cleanNotice || cleanNotice.length > 600) {
            c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'broadcast_team_notice', outcome: 'invalid', duration_ms: Date.now() - startedAt } });
            return {
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'notice must be 1..600 characters (concise refinement only, not a full replan)' }) }],
              details: { ok: false },
            };
          }
          const payload = { notice: cleanNotice, scope_summary: cleanScope };
          const d = digest(payload);
          teamBroadcastPublished = true;
          evidence.push(`team_broadcast:${d}`);
          c.emit({ kind: 'team_broadcast.published', payload: { ...payload, digest: d } });
          c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'broadcast_team_notice', outcome: 'accepted', duration_ms: Date.now() - startedAt } });
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, digest: d, note: '全局微调通知已排入投递：运行中 Worker 将实时收到 steering，已完成 Worker 将在原会话执行快速自检。请记得调用 reply_user 回复用户。' }) }],
            details: { ok: true, digest: d },
          };
        },
      };
      customTools.push(broadcastTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('submit_failure_report')) {
      const failReportParams = Type.Object(
        {
          failure_category: Type.Union([
            Type.Literal('budget_max_turns'),
            Type.Literal('budget_timeout'),
            Type.Literal('budget_max_tool_calls'),
            Type.Literal('upstream_model_timeout'),
            Type.Literal('tool_or_network_blocked'),
            Type.Literal('task_too_broad'),
            Type.Literal('other'),
          ]),
          root_cause: Type.String({ description: '精准诊断本次执行未能完成的根本原因' }),
          completed_progress: Type.String({ description: '已经完成的调研/计算进展与关键发现，避免下一轮重复劳动' }),
          draft_files: Type.Optional(
            Type.Array(Type.String({ description: '沙箱写层中可被下一轮继承复用的中间文件相对路径' }), { maxItems: 30 }),
          ),
          recommended_action: Type.Union([
            Type.Literal('retry_same_worker'),
            Type.Literal('reassign_worker'),
            Type.Literal('replan_split'),
            Type.Literal('pause_for_human'),
          ]),
          next_attempt_guidance: Type.String({ description: '给 Leader 及下一轮执行者的具体改进建议（例如改用 anysearch 批量查询、直接基于已有草稿合成终稿等）' }),
        },
        { additionalProperties: false },
      );
      const failReportTool: ToolDefinition<typeof failReportParams> = {
        name: 'submit_failure_report',
        label: '提交运行失败根因复盘报告',
        description:
          'Submit a structured post-failure reflection report (root cause, completed progress, reusable sandbox draft files, and recovery recommendation) back to the team Leader.',
        parameters: failReportParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('submit_failure_report', callId);
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'submit_failure_report', category: args.failure_category } });
          const cleanDrafts = (args.draft_files ?? [])
            .map(p => p.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
            .filter(p => p && !p.startsWith('..') && !p.startsWith('/'));
          const payload = {
            workitem_id: c.manifest.workitem.id,
            source_attempt_id: c.manifest.project_context?.reflection_source_attempt_id ?? null,
            failure_category: args.failure_category,
            root_cause: args.root_cause.trim().slice(0, 2000),
            completed_progress: args.completed_progress.trim().slice(0, 3000),
            draft_files: cleanDrafts,
            recommended_action: args.recommended_action,
            next_attempt_guidance: args.next_attempt_guidance.trim().slice(0, 2000),
          };
          requireRule(payload.root_cause.length > 0 && payload.next_attempt_guidance.length > 0, 'failure_report_empty');
          const d = digest(payload);
          failureReportSubmitted = true;
          evidence.push(`failure_report:${d}`);
          c.emit({ kind: 'failure.reported', payload: { ...payload, digest: d } });
          c.emit({
            kind: 'tool.finished',
            payload: { tool_call_id: callId, tool: 'submit_failure_report', outcome: 'accepted', duration_ms: Date.now() - startedAt },
          });
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, digest: d }) }],
            details: { ok: true, digest: d },
          };
        },
      };
      customTools.push(failReportTool as unknown as ToolDefinition);
    }

    const submittedMarkdownByPath = new Map<string, string>();
    let verifyPassedInSession = !(c.manifest.workitem.meta?.verify_command?.trim());

    if (host.tools.includes('submit_deliverable')) {
      let verifyFailures = 0;
      const submitParams = Type.Object(
        {
          files: Type.Array(Type.String({ description: 'Relative file paths inside your sandbox workspace' }), { minItems: 1, maxItems: 30 }),
          summary: Type.String({ description: 'Concise summary of deliverables produced and verification performed' }),
          bypass_failed_verify_reason: Type.Optional(
            Type.String({
              description:
                '可选逃生舱：仅当上游 verify_command 自身存在缺陷且已在当前会话连续失败 ≥2 次时，填写具体技术原因申请交由 Leader 人工复核',
            }),
          ),
        },
        { additionalProperties: false },
      );
      const submitTool: ToolDefinition<typeof submitParams> = {
        name: 'submit_deliverable',
        label: '提交工作项沙箱交付产物',
        description: 'Verify and register deliverable files written inside your sandbox workspace as cryptographic evidence for Leader review.',
        parameters: submitParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('submit_deliverable', callId);
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'submit_deliverable', files: args.files } });
          const verifiedFiles: { path: string; sha256: string; bytes: number }[] = [];
          const candidateMarkdowns: Array<{ path: string; text: string }> = [];
          for (const rawPath of args.files) {
            const target = resolve(workspace, rawPath);
            const rel = relative(workspace, target).split(sep).join('/');
            requireRule(!rel.startsWith('..') && !rel.startsWith('/') && rel !== 'PROJECT_BRIEF.md' && !rel.startsWith('inputs/'), 'deliverable_path_outside_workspace');
            const st = await lstat(target).catch(() => null);
            requireRule(Boolean(st && st.isFile() && !st.isSymbolicLink()), `deliverable_file_missing:${rel}`);
            const bytes = await readFile(target);
            const sha = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
            verifiedFiles.push({ path: rel, sha256: sha, bytes: bytes.byteLength });
            if (/\.(?:md|markdown)$/i.test(rel)) {
              candidateMarkdowns.push({ path: rel, text: bytes.toString('utf8').trim() });
            }
          }

          const verifyCmd = c.manifest.workitem.meta?.verify_command?.trim() ?? '';
          let verificationRecord:
            | {
                command: string;
                exit_code: number;
                output_excerpt: string;
                bypassed?: boolean;
                bypass_reason?: string;
              }
            | undefined;

          if (verifyCmd) {
            const verifyRes = await runSandboxVerifyCommand(workspace, verifyCmd);
            if (verifyRes.exitCode !== 0) {
              verifyFailures += 1;
              const bypassReason = args.bypass_failed_verify_reason?.trim() ?? '';
              if (verifyFailures < 2 || !bypassReason) {
                c.emit({
                  kind: 'tool.finished',
                  payload: {
                    tool_call_id: callId,
                    tool: 'submit_deliverable',
                    outcome: 'contract_verification_failed',
                    duration_ms: Date.now() - startedAt,
                    exit_code: verifyRes.exitCode,
                    failures: verifyFailures,
                  },
                });
                return {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        ok: false,
                        status: 'contract_verification_failed',
                        verify_command: verifyCmd,
                        exit_code: verifyRes.exitCode,
                        failures: verifyFailures,
                        output: verifyRes.output,
                        instruction:
                          '交付物未通过当前项目契约自检命令（verify_command）。请根据上述报错修复文件后重新调用 submit_deliverable（若确认是自检脚本自身缺陷，连续失败 ≥2 次后可附 bypass_failed_verify_reason 提交 Leader 裁决）。',
                      }),
                    },
                  ],
                  details: { ok: false, status: 'contract_verification_failed', exit_code: verifyRes.exitCode, failures: verifyFailures },
                };
              }
              verificationRecord = {
                command: verifyCmd,
                exit_code: verifyRes.exitCode,
                output_excerpt: verifyRes.output.slice(0, 1200),
                bypassed: true,
                bypass_reason: bypassReason.slice(0, 1000),
              };
              verifyPassedInSession = true;
            } else {
              verificationRecord = {
                command: verifyCmd,
                exit_code: 0,
                output_excerpt: verifyRes.output.slice(0, 600),
              };
              verifyPassedInSession = true;
            }
          } else {
            verifyPassedInSession = true;
          }

          for (const md of candidateMarkdowns) {
            if (md.text.length > 0) submittedMarkdownByPath.set(md.path, md.text);
          }

          const payload = {
            files: verifiedFiles,
            summary: args.summary.trim().slice(0, 2000),
            ...(verificationRecord ? { verification: verificationRecord } : {}),
            ...(verificationRecord?.bypassed ? { verification_bypassed: true, bypass_reason: verificationRecord.bypass_reason } : {}),
          };
          const d = digest(payload);
          evidence.push(`deliverable:${d}`);
          c.emit({ kind: 'deliverable.submitted', payload: { ...payload, digest: d } });
          c.emit({
            kind: 'tool.finished',
            payload: {
              tool_call_id: callId,
              tool: 'submit_deliverable',
              outcome: verificationRecord?.bypassed ? 'accepted_with_bypass' : 'accepted',
              duration_ms: Date.now() - startedAt,
              files_count: verifiedFiles.length,
            },
          });
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, digest: d, verified_files: verifiedFiles, ...(verificationRecord ? { verification: verificationRecord } : {}) }) }],
            details: { ok: true, digest: d },
          };
        },
      };
      customTools.push(submitTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('publish_project_delivery')) {
      let readabilityGateFailures = 0;
      const pubParams = Type.Object(
        {
          title: Type.String({ description: '面向人类读者的最终交付报告标题（简洁清晰，勿带内部版本号或截止时间戳堆砌）' }),
          summary: Type.String({ description: '写回项目概览页的精炼执行摘要（自然人类语言，无内部代号）' }),
          report_file: Type.Optional(
            Type.String({
              description:
                '推荐首选：工作区内已落盘并通过校验的完整最终成果 Markdown 文件相对路径（如 deliverables/final-report.md）。宿主将原字节读取该文件全文作为 DELIVERY_REPORT.md，避免手写长参数截断或缩水！',
            }),
          ),
          report_markdown: Type.Optional(
            Type.String({
              description:
                '仅当项目无独立 Markdown 终稿文件（如纯代码/二进制工程交付）时填写完整交付说明与运行指南；若工作区已产出完整 Markdown 报告文件，必须传 report_file 原样发布，严禁在此另写缩写版正文！',
            }),
          ),
          bypass_readability_gate_reason: Type.Optional(
            Type.String({
              description: '可选逃生舱：仅当技术报告本身探讨的客观主题必须包含类似格式且连续被拦截 ≥2 次时填写说明',
            }),
          ),
        },
        { additionalProperties: false },
      );
      const pubTool: ToolDefinition<typeof pubParams> = {
        name: 'publish_project_delivery',
        label: '发布面向用户的项目最终交付报告',
        description: 'Publish the human-readable final project delivery report (preferably directly from a verified workspace Markdown file via report_file) to Plane Pages and Project Deliverables Center.',
        parameters: pubParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('publish_project_delivery', callId);
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'publish_project_delivery', ...(args.report_file ? { report_file: args.report_file } : {}) } });

          // Discover candidate Markdown deliverables in this workspace (submitted in-session or declared in output_paths)
          const candidateMdMap = new Map<string, string>(submittedMarkdownByPath);
          if (host.sandboxEnabled) {
            for (const declaredOut of c.manifest.workitem.meta?.output_paths ?? []) {
              const target = resolve(workspace, declaredOut);
              const rel = relative(workspace, target).split(sep).join('/');
              if (!rel || rel.startsWith('..') || rel.startsWith('/') || rel === 'PROJECT_BRIEF.md' || rel.startsWith('inputs/')) continue;
              if (!/\.(?:md|markdown)$/i.test(rel) || candidateMdMap.has(rel)) continue;
              const st = await lstat(target).catch(() => null);
              if (st && st.isFile() && !st.isSymbolicLink()) {
                const txt = (await readFile(target, 'utf8').catch(() => '')).trim();
                if (txt.length > 0) candidateMdMap.set(rel, txt);
              }
            }
          }
          let largestWorkspaceMd: { path: string; text: string } | null = null;
          for (const [p, txt] of candidateMdMap.entries()) {
            if (!largestWorkspaceMd || txt.length > largestWorkspaceMd.text.length) {
              largestWorkspaceMd = { path: p, text: txt };
            }
          }

          const requestedFile = args.report_file?.trim() ?? '';
          const inlineMd = args.report_markdown?.trim() ?? '';
          let resolvedMarkdown = '';
          let resolvedSourceFile: string | null = null;

          const verifyCmd = c.manifest.workitem.meta?.verify_command?.trim() ?? '';
          const ensureVerifyPassed = async (): Promise<{ ok: true } | { ok: false; exitCode: number; output: string }> => {
            if (!host.sandboxEnabled || !verifyCmd || verifyPassedInSession) return { ok: true };
            const res = await runSandboxVerifyCommand(workspace, verifyCmd);
            if (res.exitCode === 0) {
              verifyPassedInSession = true;
              return { ok: true };
            }
            return { ok: false, exitCode: res.exitCode, output: res.output };
          };

          if (requestedFile) {
            const target = resolve(workspace, requestedFile);
            const rel = relative(workspace, target).split(sep).join('/');
            requireRule(!rel.startsWith('..') && !rel.startsWith('/') && rel !== 'PROJECT_BRIEF.md' && !rel.startsWith('inputs/'), 'delivery_file_outside_workspace');
            const st = await lstat(target).catch(() => null);
            if (!st || !st.isFile() || st.isSymbolicLink()) {
              c.emit({
                kind: 'tool.finished',
                payload: { tool_call_id: callId, tool: 'publish_project_delivery', outcome: 'report_file_missing', duration_ms: Date.now() - startedAt },
              });
              return {
                content: [{ type: 'text', text: JSON.stringify({ ok: false, status: 'report_file_missing', report_file: rel, instruction: `工作区内未找到文件 ${rel}，请确认文件路径正确并已写入完整终稿后再调用 publish_project_delivery。` }) }],
                details: { ok: false, status: 'report_file_missing' },
              };
            }
            const verif = await ensureVerifyPassed();
            if (!verif.ok) {
              c.emit({
                kind: 'tool.finished',
                payload: { tool_call_id: callId, tool: 'publish_project_delivery', outcome: 'contract_verification_failed', exit_code: verif.exitCode, duration_ms: Date.now() - startedAt },
              });
              return {
                content: [{ type: 'text', text: JSON.stringify({ ok: false, status: 'contract_verification_failed', verify_command: verifyCmd, exit_code: verif.exitCode, output: verif.output, instruction: '最终成果文件尚未通过当前工作项的 verify_command 自检，请先修复文件并通过 submit_deliverable 自检后再发布。' }) }],
                details: { ok: false, status: 'contract_verification_failed', exit_code: verif.exitCode },
              };
            }
            resolvedMarkdown = (await readFile(target, 'utf8')).trim();
            resolvedSourceFile = rel;
          } else if (!inlineMd && largestWorkspaceMd) {
            const verif = await ensureVerifyPassed();
            if (!verif.ok) {
              c.emit({
                kind: 'tool.finished',
                payload: { tool_call_id: callId, tool: 'publish_project_delivery', outcome: 'contract_verification_failed', exit_code: verif.exitCode, duration_ms: Date.now() - startedAt },
              });
              return {
                content: [{ type: 'text', text: JSON.stringify({ ok: false, status: 'contract_verification_failed', verify_command: verifyCmd, exit_code: verif.exitCode, output: verif.output, instruction: '最终成果文件尚未通过当前工作项的 verify_command 自检，请先修复文件并通过 submit_deliverable 自检后再发布。' }) }],
                details: { ok: false, status: 'contract_verification_failed', exit_code: verif.exitCode },
              };
            }
            resolvedMarkdown = largestWorkspaceMd.text;
            resolvedSourceFile = largestWorkspaceMd.path;
          } else {
            // Guard against #3-style dual-output abridgement: block short inline `report_markdown` when a larger Markdown deliverable exists in workspace!
            if (largestWorkspaceMd && largestWorkspaceMd.text.length >= 1500 && inlineMd.length < largestWorkspaceMd.text.length * 0.75) {
              c.emit({
                kind: 'tool.finished',
                payload: {
                  tool_call_id: callId,
                  tool: 'publish_project_delivery',
                  outcome: 'abridged_inline_rejected',
                  inline_chars: inlineMd.length,
                  file_chars: largestWorkspaceMd.text.length,
                  candidate_file: largestWorkspaceMd.path,
                  duration_ms: Date.now() - startedAt,
                },
              });
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      ok: false,
                      status: 'abridged_inline_markdown_rejected',
                      candidate_file: largestWorkspaceMd.path,
                      candidate_file_chars: largestWorkspaceMd.text.length,
                      inline_chars: inlineMd.length,
                      instruction: `检测到工作区已存在完整 Markdown 成果文件 \`${largestWorkspaceMd.path}\`（${largestWorkspaceMd.text.length} 字符），而你传入的内联 report_markdown 仅有 ${inlineMd.length} 字符。严禁另写简短结论摘要替代完整终稿！请直接传入 \`report_file: "${largestWorkspaceMd.path}"\`（不传 report_markdown）原字节发布该文件全文；若该文件内含内部编号痕迹，请先在原文件内清理并运行 submit_deliverable 后再通过 report_file 发布。`,
                    }),
                  },
                ],
                details: { ok: false, status: 'abridged_inline_markdown_rejected', candidate_file: largestWorkspaceMd.path },
              };
            }
            resolvedMarkdown = inlineMd;
          }

          const payload = {
            title: args.title.trim().slice(0, 200) || '项目交付报告',
            summary: args.summary.trim().slice(0, 2000),
            report_markdown: resolvedMarkdown,
            ...(resolvedSourceFile ? { report_file: resolvedSourceFile } : {}),
          };
          requireRule(payload.summary.length > 0 && payload.report_markdown.length > 0, 'delivery_report_empty');

          const check = validateUserFacingDeliveryReport(payload.report_markdown);
          if (!check.ok) {
            readabilityGateFailures += 1;
            const bypass = args.bypass_readability_gate_reason?.trim() ?? '';
            if (readabilityGateFailures < 2 || !bypass) {
              c.emit({
                kind: 'tool.finished',
                payload: {
                  tool_call_id: callId,
                  tool: 'publish_project_delivery',
                  outcome: 'readability_gate_rejected',
                  failures: readabilityGateFailures,
                  issues: check.issues,
                  ...(resolvedSourceFile ? { report_file: resolvedSourceFile } : {}),
                  duration_ms: Date.now() - startedAt,
                },
              });
              const fileHint = resolvedSourceFile
                ? `请直接修改工作区文件 \`${resolvedSourceFile}\` 清除上述内部痕迹（必要时重新运行 submit_deliverable），然后再次调用 publish_project_delivery({ report_file: "${resolvedSourceFile}", ... })。`
                : '请将上述内部工程代号、分档黑话与机检过程账彻底改写为自然通顺的人类语言后重新调用 publish_project_delivery。';
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      ok: false,
                      status: 'user_readability_gate_failed',
                      issues: check.issues,
                      ...(resolvedSourceFile ? { report_file: resolvedSourceFile } : {}),
                      instruction: `你提交的最终交付报告未通过「面向人类读者脱壳门禁」：${fileHint}`,
                    }),
                  },
                ],
                details: { ok: false, status: 'user_readability_gate_failed', issues: check.issues },
              };
            }
          }

          const d = digest(payload);
          deliveryPublished = true;
          evidence.push(`delivery:${d}`);
          c.emit({ kind: 'delivery.published', payload: { ...payload, digest: d } });
          c.emit({
            kind: 'tool.finished',
            payload: {
              tool_call_id: callId,
              tool: 'publish_project_delivery',
              outcome: 'accepted',
              ...(resolvedSourceFile ? { report_file: resolvedSourceFile } : {}),
              chars: payload.report_markdown.length,
              duration_ms: Date.now() - startedAt,
            },
          });
          return {
            content: [{ type: 'text', text: JSON.stringify({ ok: true, digest: d, ...(resolvedSourceFile ? { report_file: resolvedSourceFile } : {}), chars: payload.report_markdown.length }) }],
            details: { ok: true, digest: d },
          };
        },
      };
      customTools.push(pubTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('view_team_skill')) {
      const viewParams = Type.Object(
        {
          member_id: Type.String({ description: '目标团队成员 ID' }),
          slug: Type.String({ description: '技能 slug' }),
          file_path: Type.Optional(Type.String({ description: '可选：查看附属脚本或模板相对路径（如 scripts/check.py）' })),
        },
        { additionalProperties: false },
      );
      const viewTool: ToolDefinition<typeof viewParams> = {
        name: 'view_team_skill',
        label: '查看团队成员技能全文',
        description: 'Read the full SKILL.md or supporting file of any member in your team during Team Dream consolidation.',
        parameters: viewParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('view_team_skill', callId);
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'view_team_skill', member_id: args.member_id, slug: args.slug } });
          requireRule(Boolean(c.dreamBridge), 'dream_bridge_unavailable');
          const res = await c.dreamBridge!.viewTeamSkill({
            member_id: args.member_id.trim(),
            slug: args.slug.trim(),
            ...(args.file_path?.trim() ? { file_path: args.file_path.trim() } : {}),
          });
          c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'view_team_skill', outcome: 'ok', duration_ms: Date.now() - startedAt } });
          return { content: [{ type: 'text', text: JSON.stringify(res) }], details: { ok: true } };
        },
      };
      customTools.push(viewTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('manage_team_playbook')) {
      const pbOp = Type.Union([
        Type.Object({ action: Type.Literal('add'), content: Type.String() }, { additionalProperties: false }),
        Type.Object({ action: Type.Literal('patch'), old_text: Type.String(), content: Type.String() }, { additionalProperties: false }),
        Type.Object({ action: Type.Literal('remove'), old_text: Type.String() }, { additionalProperties: false }),
        Type.Object({ action: Type.Literal('rewrite'), content: Type.String() }, { additionalProperties: false }),
      ]);
      const assetOp = Type.Union([
        Type.Object({ action: Type.Literal('write_file'), file_path: Type.String(), file_content: Type.String() }, { additionalProperties: false }),
        Type.Object({ action: Type.Literal('remove_file'), file_path: Type.String() }, { additionalProperties: false }),
      ]);
      const pbParams = Type.Object(
        {
          playbook_ops: Type.Optional(Type.Array(pbOp, { description: '更新团队通用公约（总长 ≤2000 字，仅写跨领域通用协作准则）' })),
          asset_ops: Type.Optional(Type.Array(assetOp, { description: '维护团队共享模板/脚本（如 templates/... 或 scripts/...，自动物化进新项目 team-assets/）' })),
        },
        { additionalProperties: false },
      );
      const pbTool: ToolDefinition<typeof pbParams> = {
        name: 'manage_team_playbook',
        label: '维护有界团队通用公约与共享模板',
        description: 'Update the bounded (<= 2,000 chars) domain-agnostic Team Playbook and shared team-assets templates.',
        parameters: pbParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('manage_team_playbook', callId);
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'manage_team_playbook' } });
          requireRule(Boolean(c.dreamBridge), 'dream_bridge_unavailable');
          const res = await c.dreamBridge!.managePlaybook({
            ...(args.playbook_ops ? { playbook_ops: args.playbook_ops } : {}),
            ...(args.asset_ops ? { asset_ops: args.asset_ops } : {}),
          });
          dreamActions += 1;
          c.emit({ kind: 'team_playbook.managed', payload: { result: res } });
          c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'manage_team_playbook', outcome: 'ok', duration_ms: Date.now() - startedAt } });
          return { content: [{ type: 'text', text: JSON.stringify(res) }], details: { ok: true } };
        },
      };
      customTools.push(pbTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('harmonize_member_skill')) {
      const harmParams = Type.Object(
        {
          member_id: Type.String({ description: '目标成员 ID' }),
          slug: Type.String({ description: '待去方言化的技能 slug' }),
          old_string: Type.Optional(Type.String({ description: '局部替换的原文本片段' })),
          new_string: Type.Optional(Type.String({ description: '参数化/优先服从项目 contract_refs 的新文本片段' })),
          content: Type.Optional(Type.String({ description: '整篇重写 SKILL.md 时提供（与 old_string 二选一）' })),
          file_path: Type.Optional(Type.String({ description: '若修剪附属脚本/模板，提供其相对路径' })),
          file_content: Type.Optional(Type.String({ description: '修剪后的附属脚本/模板内容' })),
          reason: Type.String({ description: '去方言化修剪理由' }),
        },
        { additionalProperties: false },
      );
      const harmTool: ToolDefinition<typeof harmParams> = {
        name: 'harmonize_member_skill',
        label: '修剪成员技能中的硬编码方言',
        description: 'Strip project-specific hardcoded dialects from a member SKILL.md so it defers to active project contracts first.',
        parameters: harmParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('harmonize_member_skill', callId);
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'harmonize_member_skill', member_id: args.member_id, slug: args.slug } });
          requireRule(Boolean(c.dreamBridge), 'dream_bridge_unavailable');
          const res = await c.dreamBridge!.harmonizeSkill({
            member_id: args.member_id.trim(),
            slug: args.slug.trim(),
            ...(args.old_string !== undefined ? { old_string: args.old_string } : {}),
            ...(args.new_string !== undefined ? { new_string: args.new_string } : {}),
            ...(args.content !== undefined ? { content: args.content } : {}),
            ...(args.file_path !== undefined ? { file_path: args.file_path } : {}),
            ...(args.file_content !== undefined ? { file_content: args.file_content } : {}),
            reason: args.reason.trim(),
          });
          dreamActions += 1;
          c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'harmonize_member_skill', outcome: 'ok', duration_ms: Date.now() - startedAt } });
          return { content: [{ type: 'text', text: JSON.stringify(res) }], details: { ok: true } };
        },
      };
      customTools.push(harmTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('consolidate_fork_member')) {
      const consParams = Type.Object(
        {
          fork_member_id: Type.String({ description: '待处置的临时并行分身（ephemeral_fork）成员 ID' }),
          decision: Type.Union([Type.Literal('merge_and_retire'), Type.Literal('promote')]),
          target_member_id: Type.Optional(Type.String({ description: '可选：指定合流目标常驻核心成员 ID（默认自动沿血缘追溯母体）' })),
          skills_to_merge: Type.Optional(Type.Array(Type.String({ description: '指定要合流的技能 slug 列表；不填默认合流全部新增/修改技能' }))),
          merged_skills: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  slug: Type.String(),
                  content: Type.String(),
                  supporting_files: Type.Optional(Type.Record(Type.String(), Type.String())),
                },
                { additionalProperties: false },
              ),
              { description: '当遇到母体与分身双边并发修改同名技能冲突（skill_merge_conflict）时，提供融合后的完整内容' },
            ),
          ),
          promoted_display_name: Type.Optional(Type.String({ description: '当 decision="promote" 时的新专长常驻名称' })),
          promoted_bio: Type.Optional(Type.String({ description: '当 decision="promote" 时的新专长简介' })),
          reason: Type.String({ description: '归并退役或转正晋升的理由' }),
        },
        { additionalProperties: false },
      );
      const consTool: ToolDefinition<typeof consParams> = {
        name: 'consolidate_fork_member',
        label: '合流退役或转正晋升临时并行分身',
        description: 'Merge an ephemeral fork worker skills back into its core parent and retire the clone, or promote a genuinely distinct new domain specialist to permanent core roster.',
        parameters: consParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('consolidate_fork_member', callId);
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'consolidate_fork_member', fork_member_id: args.fork_member_id, decision: args.decision } });
          requireRule(Boolean(c.dreamBridge), 'dream_bridge_unavailable');
          const res = await c.dreamBridge!.consolidateFork({
            fork_member_id: args.fork_member_id.trim(),
            decision: args.decision,
            ...(args.target_member_id?.trim() ? { target_member_id: args.target_member_id.trim() } : {}),
            ...(args.skills_to_merge ? { skills_to_merge: args.skills_to_merge } : {}),
            ...(args.merged_skills
              ? {
                  merged_skills: args.merged_skills.map(ms => ({
                    slug: ms.slug,
                    content: ms.content,
                    ...(ms.supporting_files !== undefined ? { supporting_files: ms.supporting_files } : {}),
                  })),
                }
              : {}),
            ...(args.promoted_display_name?.trim() ? { promoted_display_name: args.promoted_display_name.trim() } : {}),
            ...(args.promoted_bio !== undefined ? { promoted_bio: args.promoted_bio } : {}),
            reason: args.reason.trim(),
          });
          dreamActions += 1;
          c.emit({ kind: 'fork.consolidated', payload: { fork_member_id: args.fork_member_id, decision: args.decision, result: res } });
          c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'consolidate_fork_member', outcome: 'ok', duration_ms: Date.now() - startedAt } });
          return { content: [{ type: 'text', text: JSON.stringify(res) }], details: { ok: true } };
        },
      };
      customTools.push(consTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('complete_team_dream')) {
      const doneParams = Type.Object(
        {
          summary: Type.String({ description: '本次团队做梦整编总结（修剪了哪些方言、沉淀了哪条通用公约、归并/晋升了哪些分身）' }),
        },
        { additionalProperties: false },
      );
      const doneTool: ToolDefinition<typeof doneParams> = {
        name: 'complete_team_dream',
        label: '完成团队做梦整编并收口',
        description: 'Finalize the Team Dream consolidation session with a concise summary.',
        parameters: doneParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('complete_team_dream', callId);
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'complete_team_dream' } });
          const cleanSummary = args.summary.trim().slice(0, 2000);
          requireRule(cleanSummary.length > 0, 'dream_summary_empty');
          const payload = { summary: cleanSummary, actions_count: dreamActions };
          const d = digest(payload);
          dreamCompleted = true;
          evidence.push(`team_dream:${d}`);
          c.emit({ kind: 'team_dream.completed', payload: { ...payload, digest: d } });
          c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'complete_team_dream', outcome: 'accepted', duration_ms: Date.now() - startedAt } });
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, digest: d }) }], details: { ok: true, digest: d } };
        },
      };
      customTools.push(doneTool as unknown as ToolDefinition);
    }

    const effectiveRegistry =
      this.registry !== DEFAULT_EXTENSION_REGISTRY
        ? this.registry
        : host.sandboxEnabled && host.hermesEnabled && c.personaBridge
          ? SANDBOX_FULL_REGISTRY
          : host.sandboxEnabled
            ? SANDBOX_ANYSEARCH_REGISTRY
            : host.hermesEnabled && c.personaBridge
              ? HERMES_DEFAULT_REGISTRY
              : DEFAULT_EXTENSION_REGISTRY;

    const bridgedPersona = c.personaBridge
      ? {
          ...c.personaBridge,
          onPersonaEvent: (idInfo: Parameters<NonNullable<typeof c.personaBridge.onPersonaEvent>>[0], evt: { kind: string; payload: Record<string, unknown> }) => {
            if (evt.kind === 'skill.managed' || evt.kind === 'memory.managed' || evt.kind === 'persona.updated') {
              reflectionActions += 1;
            }
            c.emit(evt);
            c.personaBridge?.onPersonaEvent?.(idInfo, evt);
          },
        }
      : undefined;

    const extensions = await roleResourceLoader({
      identity: workerIdentity(c.manifest, host.role),
      registry: effectiveRegistry,
      cwd: workspace,
      agentDir,
      systemPrompt: host.systemPrompt,
      ...(bridgedPersona ? { ports: { hermesPersona: bridgedPersona } } : {}),
    });

    const thinkingLevel = c.manifest.persona_snapshot?.runner_config?.thinking_level ?? 'off';
    const options: CreateAgentSessionOptions = {
      cwd: workspace,
      agentDir,
      modelRuntime: runtime,
      model,
      thinkingLevel,
      settingsManager: SettingsManager.inMemory({
        cacheWarming: 'off',
        // 与 Pi 默认一致：3 次重试、2s 起指数退避、单次重试最长 60s。
        retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 60000 },
        // 压缩完全用 Pi 默认（reserveTokens 16384 / keepRecentTokens 20000），此处只决定开关。
        compaction: { enabled: host.sandboxEnabled },
      }),
      resourceLoader: extensions.loader,
      sessionManager: manager,
      tools: [...host.tools],
      customTools,
    };

    const created = await this.factory(options);
    session = created.session;
    let unsubscribe = () => {};
    // Pi 的 loop 没有墙钟上限：宿主只判「静默」，不判「跑了多久」。
    // idleMs = 完全没有任何引擎事件的容忍窗口；toolCapMs = 单个工具完全无输出的容忍窗口。
    const idleMs = [this.runTimeoutMs, host.budget.timeoutMs].filter(ms => ms > 0).sort((a, b) => a - b)[0] ?? 0;
    const liveness = createStallDetector({ idleMs, toolCapMs: this.toolTimeoutMs });
    const tickMs = Math.max(1000, Math.min(30000, Math.floor((idleMs || this.toolTimeoutMs || 60000) / 20)));
    const watchdog = setInterval(() => {
      const signal = liveness.check();
      if (signal === null) return;
      clearInterval(watchdog);
      stalledExhaustion = { limit: 'timeout', value: signal.value };
      c.emit({
        kind: 'engine.warning',
        payload: {
          code: signal.reason === 'tool' ? 'tool_stalled' : 'run_stalled',
          cause: signal.reason,
          limit_ms: signal.value,
          idle_ms: idleMs,
          tool_cap_ms: this.toolTimeoutMs,
          active_tools: liveness.toolCount,
          used: guard.used,
        },
      });
      c.emit({ kind: 'budget_exhausted', payload: { limit: 'timeout', value: signal.value, cause: signal.reason, used: guard.used, labels: host.labels } });
      pause = true;
      abort();
    }, tickMs);
    c.signal.addEventListener('abort', abort, { once: true });
    // Leader 的正文走 `reply_user` 工具调用，SDK 只会在 `toolcall_delta` / `toolcall_end` 里增量解析参数，
    // 所以按 content block 索引记录「已推出的字符数」，把新增部分实时转成 text_delta，让用户在聊天窗里逐字看到回复。
    const replyUserStreamedLen = new Map<number, number>();

    try {
      requireRule(
        !created.modelFallbackMessage && session.model?.id === c.manifest.model.id && session.model.provider === c.manifest.model.provider,
        'model_fallback_rejected',
      );
      unsubscribe = session.subscribe(event => {
        liveness.touch();
        if (event.type === 'agent_settled') {
          settled = true;
          aborted = event.aborted;
        }
        if (event.type === 'turn_start') {
          try {
            guard.beginTurn();
          } catch {
            try {
              exhaust('budget');
            } catch {
              /* 预算已记录并已调度 abort */
            }
          }
        }
        if (event.type === 'message_update') {
          const ae = event.assistantMessageEvent as { type?: string; delta?: string; toolCall?: { name?: string } } | undefined;
          if (ae?.type === 'text_delta' && typeof ae.delta === 'string' && ae.delta.length > 0) {
            // Leader 的 reply_user 已经说过话之后，正文再往外冒的只能是内部收尾语：打标记让宿主/UI 不把它
            // 当成用户可见答案（否则会把真正的 reply_user 正文覆盖成一句“已按用户要求停止推进…”）。
            c.emit({
              kind: 'assistant.text_delta',
              payload:
                leaderRepliedInAttempt && host.role === 'leader_decision'
                  ? { delta: ae.delta, source: 'post_reply_wrapup' }
                  : { delta: ae.delta },
            });
          } else if (ae?.type === 'thinking_delta' && typeof ae.delta === 'string' && ae.delta.length > 0) {
            c.emit({ kind: 'assistant.thinking_delta', payload: { delta: ae.delta } });
          } else if (ae?.type === 'toolcall_start' && ae.toolCall?.name) {
            c.emit({ kind: 'assistant.toolcall_start', payload: { tool: ae.toolCall.name } });
          }
          // `reply_user({ message })` 的正文在工具参数里逐段生成：toolcall_delta 携带已解析的增量参数，
          // toolcall_end 兜住最后几个只在收尾时才到达的字符。两者共用同一份长度水位，避免重复推送。
          const streamed = event.assistantMessageEvent;
          if (streamed.type === 'toolcall_delta' || streamed.type === 'toolcall_end') {
            const block = streamed.type === 'toolcall_end' ? streamed.toolCall : streamed.partial.content[streamed.contentIndex];
            const message = block?.type === 'toolCall' && block.name === 'reply_user' ? block.arguments.message : undefined;
            // `toolcall_end` 是 reply_user 正文最终定稿的时刻：从这里开始，后续正文都属于收尾语。
            if (streamed.type === 'toolcall_end' && block?.type === 'toolCall' && block.name === 'reply_user') leaderRepliedInAttempt = true;
            if (typeof message === 'string') {
              const prevLen = replyUserStreamedLen.get(streamed.contentIndex) ?? 0;
              if (message.length > prevLen) {
                replyUserStreamedLen.set(streamed.contentIndex, message.length);
                c.emit({ kind: 'assistant.text_delta', payload: { delta: message.slice(prevLen), source: 'reply_user' } });
              }
            }
          }
        }
        if (event.type === 'tool_execution_start') {
          liveness.toolStarted();
          if (!selfManagedToolNames.has(event.toolName)) {
            try {
              spend();
            } catch {
              /* budget_exhausted already scheduled abort */
              return;
            }
            c.emit({
              kind: 'tool.started',
              payload: { tool_call_id: event.toolCallId, tool: event.toolName, args: summarizeArgs(event.args) },
            });
          }
        }
        if (event.type === 'tool_execution_update') {
          const text = extractToolText(event.partialResult);
          if (text) {
            c.emit({ kind: 'tool.output_delta', payload: { tool_call_id: event.toolCallId, tool: event.toolName, delta: text } });
          }
        }
        if (event.type === 'bash_execution_update' && typeof event.delta === 'string' && event.delta.length > 0) {
          c.emit({ kind: 'tool.output_delta', payload: { tool_call_id: event.id ?? 'bash', tool: 'bash', delta: event.delta } });
        }
        if (event.type === 'tool_execution_end') {
          liveness.toolEnded();
          if (!selfManagedToolNames.has(event.toolName)) {
            c.emit({
              kind: 'tool.finished',
              payload: {
                tool_call_id: event.toolCallId,
                tool: event.toolName,
                outcome: event.isError ? 'error' : 'ok',
                duration_ms: event.durationMs ?? 0,
                summary: extractToolText(event.result),
              },
            });
          }
        }
        if (event.type === 'message_end') {
          replyUserStreamedLen.clear();
          const message = event.message as { role?: string; stopReason?: string; content?: unknown };
          if (message.role === 'assistant' && typeof message.stopReason === 'string') {
            lastAssistantStopReason = message.stopReason;
            if (message.stopReason === 'error') stopReason = 'error';
            else if (message.stopReason === 'stop' || message.stopReason === 'toolUse') stopReason = 'stop';
          }
          c.emit({ kind: 'message_end', payload: { role: message.role ?? 'unknown', stop_reason: message.stopReason ?? 'unknown', content: message.content ?? [] } });
        }
      });

      await session.bindExtensions({});
      requireRule(!c.signal.aborted, 'activation_aborted');
      c.onSteerReady?.(async (msg, sourceKind) => {
        if (pause || c.signal.aborted || !session || session.isIdle) return;
        const prefix =
          sourceKind === 'team_broadcast'
            ? '【📢 Leader 全局微调通知（运行中实时同步）】'
            : '【⚡ Leader 定向指导意见（运行中实时同步）】';
        const formatted = `${prefix}\n${msg}\n\n（请在当前进度上自然吸收上述微调要求继续推进，无需推倒重做。）`;
        await session.steer(formatted);
        c.emit({ kind: 'worker.steered', payload: { source_kind: sourceKind ?? 'direct_worker', message: msg } });
      });
      await session.prompt(buildTurnPrompt(host, c.manifest, Boolean(c.restore)));
      if (pause || c.signal.aborted) await session.abort();
      await session.waitForIdle();
      requireRule(session.isIdle && settled, 'pi_not_settled');

      // 输出被 max_tokens 截断（stop_reason='length'）时，模型往往把预算全花在 thinking 上、
      // 一个工具调用都没发出来。Pi 自己的 recoverable-length 只在 output < 上限时触发，
      // 顶满上限的情况交回宿主——所以这里补一次有界续跑，逼它把已经想好的东西落盘，
      // 而不是把整轮 attempt 判死（历史故障：t1b 连续三次 0 交付）。
      while (lastAssistantStopReason === 'length' && lengthContinuations < LENGTH_CONTINUATION_LIMIT && !pause && !c.signal.aborted) {
        lengthContinuations += 1;
        c.emit({ kind: 'agent.length_continuation', payload: { attempt: lengthContinuations, limit: LENGTH_CONTINUATION_LIMIT, stop_reason: 'length', used: guard.used } });
        lastAssistantStopReason = 'stop';
        await session.prompt(LENGTH_CONTINUATION_PROMPT[host.role]);
        if (pause || c.signal.aborted) await session.abort();
        await session.waitForIdle();
        requireRule(session.isIdle && settled, 'pi_not_settled');
      }

      if (host.role === 'worker_reflection' && stopReason === 'stop' && !aborted) {
        const refPayload = { workitem_id: c.manifest.workitem.id, actions_count: reflectionActions };
        const refDigest = digest(refPayload);
        c.emit({ kind: 'reflection.completed', payload: { ...refPayload, digest: refDigest } });
        evidence.push(`reflection:${refDigest}`);
      }

      if (host.role === 'team_dream' && stopReason === 'stop' && !aborted && !dreamCompleted) {
        const autoPayload = { summary: `已完成团队做梦整编（共执行 ${dreamActions} 次整编操作）。`, actions_count: dreamActions };
        const autoDigest = digest(autoPayload);
        dreamCompleted = true;
        c.emit({ kind: 'team_dream.completed', payload: { ...autoPayload, digest: autoDigest } });
        evidence.push(`team_dream:${autoDigest}`);
      }

      if (host.role === 'worker_failure_reflection' && stopReason === 'stop' && !aborted && !failureReportSubmitted) {
        const fallbackPayload = {
          workitem_id: c.manifest.workitem.id,
          source_attempt_id: c.manifest.project_context?.reflection_source_attempt_id ?? null,
          failure_category: c.manifest.project_context?.failure_telemetry?.budget_exhausted
            ? (`budget_${c.manifest.project_context.failure_telemetry.budget_exhausted.limit}` as const)
            : 'other',
          root_cause:
            c.manifest.project_context?.failure_telemetry?.error_message ||
            (c.manifest.project_context?.failure_telemetry?.budget_exhausted
              ? `执行耗尽预算上限 ${c.manifest.project_context.failure_telemetry.budget_exhausted.limit}=${c.manifest.project_context.failure_telemetry.budget_exhausted.value}`
              : '子任务运行中途异常终止'),
          completed_progress: '已完成失败遥测复盘。',
          draft_files: c.manifest.project_context?.failure_telemetry?.draft_files ?? [],
          recommended_action: 'retry_same_worker' as const,
          next_attempt_guidance: '优先使用 anysearch 批量检索并复用已有沙箱草稿文件，在预算轮次内尽快落盘并调用 submit_deliverable。',
        };
        const fbDigest = digest(fallbackPayload);
        failureReportSubmitted = true;
        c.emit({ kind: 'failure.reported', payload: { ...fallbackPayload, digest: fbDigest } });
        evidence.push(`failure_report:${fbDigest}`);
      }

      // If a sandbox Leader answered the user in plain prose without calling `reply_user` / `propose_plan` / `manage_failed_workitem`,
      // synthesize a structured `leader.replied` evidence record from its assistant prose so natural conversation never falsely errors out!
      if (
        host.sandboxEnabled &&
        host.role === 'leader_decision' &&
        stopReason === 'stop' &&
        !aborted &&
        !acceptedPlan &&
        !planKept &&
        !failureDecisionMade &&
        !workerDirectiveIssued &&
        !teamBroadcastPublished &&
        !leaderReplySubmitted
      ) {
        const entries = manager.getEntries() as unknown as { type?: string; message?: { role?: string; content?: unknown } }[];
        const assistantTexts: string[] = [];
        for (const entry of entries) {
          if (entry?.message?.role === 'assistant' && Array.isArray(entry.message.content)) {
            for (const block of entry.message.content as { type?: string; text?: string }[]) {
              if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
                assistantTexts.push(block.text.trim());
              }
            }
          }
        }
        const combined = assistantTexts.at(-1)?.slice(0, 6000) ?? '';
        if (combined.length > 0) {
          const hasPriorWorkitems = (c.manifest.project_context?.current_workitems?.length ?? 0) > 0;
          const inferredMode = !hasPriorWorkitems ? 'clarifying' : 'discussion';
          const fallbackReply = {
            mode: inferredMode,
            message: combined,
            questions: [] as string[],
          };
          const replyDigest = digest(fallbackReply);
          leaderReplySubmitted = true;
          evidence.push(`leader_reply:${replyDigest}`);
          c.emit({ kind: 'leader.replied', payload: { ...fallbackReply, digest: replyDigest } });
        }
      }

      const effectiveExhausted = guard.exhausted ?? stalledExhaustion;
      // 「跑完了但没提交交付物」不再是宿主判定的失败：这不是 Pi 异常，交给 Leader 复核
      // （review.ts 对沙箱无交付物的 attempt 会给出 rework + required_changes）。
      const missingDeliverable =
        host.sandboxEnabled &&
        host.role === 'workitem_execution' &&
        c.manifest.action_slots.length === 0 &&
        !evidence.some(e => e.startsWith('deliverable:'));
      const lengthTruncated = lastAssistantStopReason === 'length';
      const contractUnmet =
        (host.role === 'leader_decision' &&
          !acceptedPlan &&
          !planKept &&
          !failureDecisionMade &&
          !workerDirectiveIssued &&
          !teamBroadcastPublished &&
          !leaderReplySubmitted) ||
        (host.role === 'leader_delivery' && !deliveryPublished) ||
        (host.role === 'team_dream' && !dreamCompleted) ||
        lengthTruncated;
      if ((contractUnmet || missingDeliverable) && !effectiveExhausted) {
        // `output_truncated`（旧名 context_length_truncated）曾把排查带偏：它不是输入超窗口，
        // 而是模型回复被 max_tokens 截断（reasoning 与答案共享同一份预算）。
        const reasonCode = lengthTruncated
          ? 'output_truncated'
          : missingDeliverable
            ? 'deliverable_required'
            : host.role === 'leader_delivery'
              ? 'delivery_required'
              : 'plan_required';
        c.emit({
          kind: 'role_contract_unmet',
          payload: { role: host.role, reason_code: reasonCode, used: guard.used, fatal: contractUnmet, continuations: lengthContinuations },
        });
      }
      aborted = !effectiveExhausted && !contractUnmet && (aborted || pause || c.signal.aborted);
      if (effectiveExhausted || contractUnmet) stopReason = 'error';
      else if (aborted) stopReason = 'aborted';

      const tree: SessionTree = structuredClone({
        header: manager.getHeader(),
        entries: manager.getEntries(),
        active_leaf_id: manager.getLeafId(),
      }) as unknown as SessionTree;
      c.emit({
        kind: 'agent_settled',
        payload: {
          aborted,
          stop_reason: stopReason,
          role: host.role,
          tools: host.tools,
          budget: { ...host.budget, used: guard.used, exhausted: effectiveExhausted },
        },
      });
      return { tree, aborted, stopReason, evidence };
    } finally {
      clearInterval(watchdog);
      c.signal.removeEventListener('abort', abort);
      unsubscribe();
      session.dispose();
    }
  }
}
