import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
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
  ACADEMIC_SEARCH_EXTENSION_SPEC,
  ANYSEARCH_EXTENSION_SPEC,
  DEEP_READ_EXTENSION_SPEC,
  DEFAULT_EXTENSION_REGISTRY,
  ExtensionRegistry,
  HERMES_PERSONA_EXTENSION_SPEC,
  NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE,
  resolveBlockedSourceGuard,
  roleResourceLoader,
  type ExtensionRegistry as RoleRegistry,
} from '@harness/role-extensions';
import type { ContextManifest } from '@harness/contracts';
import type { EngineContext, EngineResult, MergeHandoverBundleData, PiEngine } from './engine.js';
import { RuntimeGuardrail, computeWorkspaceSignature, type GuardrailDecision } from './runtime-guardrail.js';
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
  resolveRole,
  toolViolation,
  validatePlan,
  type ProposedPlan,
  type RoleHost,
  type RoleKind,
  type RoleToolName,
} from './role-host.js';

export type ControlledModelRuntime = (manifest: ContextManifest) => Promise<ModelRuntime>;
export type SessionFactory = (options: CreateAgentSessionOptions) => Promise<{ session: AgentSession; modelFallbackMessage?: string }>;

const PROMPT_TEXT: Record<RoleHost['role'], string> = {
  leader_decision: '请依据系统提示中的「# 项目背景与工作区资产」、「# 全队能力名片」、「# 其他工作项」与「# 邮箱」（若挂载了项目沙箱则先用 ls/read 检视 PROJECT_BRIEF.md 与 inputs/，必要时可用 anysearch 检索背景）完成本轮统筹调度（注意：你只做拆解分配、明确角色期望、过程指导与把关，绝不亲自写报告或代码）：① 若是新建项目且需求有关键模糊点，调用 reply_user(mode="clarifying") 用自然人话向用户简明确认；若需求清晰或已确认，结合能力名片（拿不准候选人可先调 inspect_member_dossier）按任务需要自由拆解工作项，指派匹配的已有专才或按需雇佣任意数量的新白板成员（设 assignment_mode="blank_slate" 且留空 preferred_member_id，不设人数上限），调用 propose_plan 提交计划（推荐填写 role_expectation，末端收口项设 is_final_delivery=true 交由 Worker 产出最终交付成果）并用 reply_user(mode="plan_explanation") 说明分工；② 若收到用户新消息：纯咨询直接用 reply_user(mode="discussion") 自然答复；局部微调/补充需求（非 180° 大改）优先调用 direct_worker 或 broadcast_team_notice 让原 Worker 在原会话继续改进或自检，并用 reply_user 告知用户；唯有方向大改或增删任务结构时才调用 propose_plan；③ 若收到失败复盘报告，调用 manage_failed_workitem 决定恢复策略。',
  workitem_execution: '请依据系统提示中的「# 当前工作项」（含 Leader 的 role_expectation）执行本轮任务：动手前若个人技能目录中有与本任务匹配或部分相关的技能，优先调用 skill_view 加载参考；需要联网搜索时优先使用 anysearch，按需用 notes_search 检索个人工作笔记；直奔核心问题与深层机制展开实质内容（除非用户要求，勿堆砌方法论/口径免责章节）；在沙箱完成产出后调用 submit_deliverable（若本工作项为最终交付项 is_final_delivery=true，先将零内部代号、完整深入的终稿写入文件并通过 submit_deliverable 校验，再调用 publish_project_delivery 传入 report_file 原字节发布该完整文件全文），若有受控动作槽请通过 propose_operation 提交。',
  direct_execution: '请依据系统提示中的「# 当前工作项」执行本轮任务：用 propose_operation 提交已签发动作槽，只有需要调整计划时才调用 propose_plan。',
  worker_reflection: '请回顾刚完成的工作项（可参考系统提示中的 Leader 角色期望 `role_expectation`）：如本次只是常规执行、没有新增可复用经验，直接简短收口即可；若你自发觉得有值得今后保留的方法论、脚本模板、避坑笔记或通用原则，再按需调用 `skill_manage`、`note_manage`、`memory_manage`（或已有技能时按需维护 `update_persona_summary`）进行整理。',
  worker_failure_reflection: '你刚执行的业务工作项未能完成而终止。请查看系统提示中的失败遥测与当前工作目录下的中间文件，必要时调用 note_manage 或 memory_manage 记录精炼避坑经验，然后必须调用 submit_failure_report 向 Leader 提交失败根因、已完成进展、可继承草稿文件与恢复建议（严禁建议下一轮将完整成果交文件而对外 publish_project_delivery 只发简短结论——终局发布必须通过 report_file 原样发布完整文件全文）。',
  worker_merge_absorption: '你已被团队选定为本次合岗交接的留任主干专才。请先用 `ls`/`read` 查阅工作目录下 `handover/LEADER_EXPECTATION.md` 与 `handover/sources/` 中待退役同事的档案、技能与笔记，再对照你自己的已有技能与笔记**自主择优吸收、果断做减法**——你**没有义务**全盘保留退役同事的全部经验，只吸纳对你长期角色真正有增益的精华部分，重复、过时或过窄内容直接舍弃；优先将有益片段融入你现有主干技能（`SKILL.md` + `references/`）而非堆砌多份平行技能（严禁脱离自己与同事的真实已有资产凭空虚构），最后用 `skill_manage` / `note_manage` / `memory_manage` / `update_persona_summary` 完成整理并简短汇报吸收与精简结果即可。',
  leader_delivery: '请检视 PROJECT_BRIEF.md、inputs/ 与 deliverables/ 下的已验收成果，按项目体裁合成为零内部代号、普通读者直接能看懂的完整成果文件，写入工作区后调用 publish_project_delivery（优先传 report_file 原样发布完整文件全文，严禁缩写）。',
  team_dream: '请客观审阅系统提示中的「## 项目健康报告与团队整编摘要」（注意本次触发层级 `project_dream` vs `global_org_dream`）：① 若团队配置与技能已然合理无需改动，直接调用 `complete_team_dream(team_adjustment_needed=false)` 轻量收口（0 合并完全合理）；② 仅当确实观察到高价值沉淀机会、超长/冗余技能、窄域低频常驻席位或明显同质重叠时，再按需调用 `view_team_skill` / `view_member_notes` / `harmonize_member_skill` / `prune_team_skill` / `manage_team_playbook`，或用 `manage_team_roster` 将窄域低频专才转入储备池（`move_to_reserve`）或发起合岗交接（`plan_merge_handover`：注意 `role_expectation` 只写清晰单一长期角色，严禁罗列退役同事承接清单、绝不要求全盘保留）；③ 最后调用 `complete_team_dream` 收口。',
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
    if (ctx?.leader_retry_guidance) {
      initialExtras.push(
        `【上一轮失败后的干净会话续跑指导】：\n${ctx.leader_retry_guidance.trim()}\n（当前工作目录已保留上一轮草稿文件，但会话上下文已重置干净；请先检查已有文件，避开先前误区后继续完成交付。）`,
      );
    }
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
const DEFAULT_EMPTY_STOP_CONTINUATION_LIMIT = 3;
const DELIVERABLE_CONTINUATION_LIMIT = 1;
const EMPTY_STOP_CONTINUATION_PROMPT =
  '上一轮模型仅输出了思考过程而未返回实际内容或工具调用（空响应停机）。请不要重复冗长思考，直接继续执行当前步骤并调用所需工具推进任务。';

function isEmptyOrThinkingOnlyContent(content: unknown): boolean {
  if (!Array.isArray(content) || content.length === 0) return true;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const rec = block as { type?: unknown; text?: unknown };
    if (rec.type === 'toolCall') return false;
    if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim().length > 0) return false;
  }
  return true;
}

const LENGTH_CONTINUATION_PROMPT: Record<RoleHost['role'], string> = {
  leader_decision: '上一轮回复被输出长度上限截断（reasoning 与答案共享 max_tokens）。请立刻用工具把已经想好的内容落盘，不要再输出长篇思考：先调用 propose_plan（或 manage_failed_workitem）提交当前已确定的内容，一次一个工具调用。',
  workitem_execution: '上一轮回复被输出长度上限截断（thinking 吃满了 max_tokens，没有任何工具调用）。请立刻用工具把已经想好的内容落盘，禁止再输出长篇思考：先用 write/bash 把当前段落写成小文件（单文件 ≤120 行，可分多次），写完立刻调用 submit_deliverable。',
  direct_execution: '上一轮回复被输出长度上限截断。请立刻调用 propose_operation 提交已签发动作槽，不要再输出长篇思考。',
  worker_reflection: '上一轮回复被输出长度上限截断。请立刻调用 skill_manage 写入已提炼的技能内容（一次一个文件），不要再输出长篇思考。',
  worker_failure_reflection: '上一轮回复被输出长度上限截断。请立刻调用 submit_failure_report 提交已掌握的根因与进展，不要再输出长篇思考。',
  worker_merge_absorption: '上一轮回复被输出长度上限截断。请立刻调用 skill_manage / note_manage / update_persona_summary 落盘已完成整合的能力与画像（一次一个工具调用），不要再输出长篇思考。',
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
  'DRB2_BLOCKED_FILE',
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
const SANDBOX_ANYSEARCH_REGISTRY = new ExtensionRegistry([
  ANYSEARCH_EXTENSION_SPEC,
  ACADEMIC_SEARCH_EXTENSION_SPEC,
  DEEP_READ_EXTENSION_SPEC,
]);
const SANDBOX_FULL_REGISTRY = new ExtensionRegistry([
  HERMES_PERSONA_EXTENSION_SPEC,
  ANYSEARCH_EXTENSION_SPEC,
  ACADEMIC_SEARCH_EXTENSION_SPEC,
  DEEP_READ_EXTENSION_SPEC,
]);

export type ValidThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const VALID_THINKING_LEVELS: ReadonlySet<string> = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export interface ModelRef {
  readonly provider: string;
  readonly id: string;
}

export interface RoleModelRouting {
  readonly leader?: ModelRef | undefined;
  readonly editor?: ModelRef | undefined;
  readonly leaderThinkingLevel?: ValidThinkingLevel | undefined;
  readonly editorThinkingLevel?: ValidThinkingLevel | undefined;
}

export function resolveDefaultThinkingLevel(raw: string | undefined): ValidThinkingLevel {
  const normalized = raw?.trim().toLowerCase();
  if (normalized && VALID_THINKING_LEVELS.has(normalized)) return normalized as ValidThinkingLevel;
  return 'off';
}

function parseOptionalThinkingLevel(raw: string | undefined): ValidThinkingLevel | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (normalized && VALID_THINKING_LEVELS.has(normalized)) return normalized as ValidThinkingLevel;
  return undefined;
}

function parseOptionalModelRef(provider: string | undefined, id: string | undefined): ModelRef | undefined {
  const p = provider?.trim();
  const i = id?.trim();
  if (p && i) return { provider: p, id: i };
  return undefined;
}

export function resolveRoleModelRoutingFromEnv(env: Record<string, string | undefined> = process.env): RoleModelRouting {
  const leader = parseOptionalModelRef(env.PI_LEADER_MODEL_PROVIDER, env.PI_LEADER_MODEL_ID);
  const editor = parseOptionalModelRef(env.PI_EDITOR_MODEL_PROVIDER, env.PI_EDITOR_MODEL_ID);
  const leaderThinkingLevel = parseOptionalThinkingLevel(env.PI_LEADER_THINKING_LEVEL);
  const editorThinkingLevel = parseOptionalThinkingLevel(env.PI_EDITOR_THINKING_LEVEL);
  return {
    ...(leader ? { leader } : {}),
    ...(editor ? { editor } : {}),
    ...(leaderThinkingLevel ? { leaderThinkingLevel } : {}),
    ...(editorThinkingLevel ? { editorThinkingLevel } : {}),
  };
}

export function resolveEffectiveModelAndThinking(
  manifest: ContextManifest,
  role: RoleKind,
  routing?: RoleModelRouting,
  env: Record<string, string | undefined> = process.env,
): {
  modelRef: ModelRef;
  thinkingLevel: ValidThinkingLevel;
  routeSource: 'persona_override' | 'leader_route' | 'editor_route' | 'default_manifest';
} {
  const envRouting = routing ?? resolveRoleModelRoutingFromEnv(env);
  const personaCfg = manifest.persona_snapshot?.runner_config;
  const personaModel = parseOptionalModelRef(personaCfg?.model_provider, personaCfg?.model_id);
  const isLeaderRole = role === 'leader_decision' || role === 'leader_delivery' || role === 'team_dream';
  const isFinalEditorWorkitem = role === 'workitem_execution' && manifest.workitem.meta?.is_final_delivery === true;

  let modelRef: ModelRef = { provider: manifest.model.provider, id: manifest.model.id };
  let routeSource: 'persona_override' | 'leader_route' | 'editor_route' | 'default_manifest' = 'default_manifest';

  if (personaModel) {
    modelRef = personaModel;
    routeSource = 'persona_override';
  } else if (isLeaderRole && envRouting.leader) {
    modelRef = envRouting.leader;
    routeSource = 'leader_route';
  } else if (isFinalEditorWorkitem && envRouting.editor) {
    modelRef = envRouting.editor;
    routeSource = 'editor_route';
  }

  const thinkingLevel: ValidThinkingLevel =
    personaCfg?.thinking_level ??
    (routeSource === 'leader_route' ? envRouting.leaderThinkingLevel : undefined) ??
    (routeSource === 'editor_route' ? envRouting.editorThinkingLevel : undefined) ??
    resolveDefaultThinkingLevel(env.PI_DEFAULT_THINKING_LEVEL);

  return { modelRef, thinkingLevel, routeSource };
}

function sanitizeFsSegment(raw: string, fallback = 'item'): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\.\.+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return cleaned || fallback;
}

/**
 * Materialize the read-only `handover/` directory for a `worker_merge_absorption` attempt.
 * Purely written inside an isolated handover workspace (never touching project VFS).
 */
export async function materializeMergeHandoverWorkspace(
  workspaceDir: string,
  bundle: MergeHandoverBundleData,
): Promise<string> {
  const handoverRoot = resolve(workspaceDir, 'handover');
  await mkdir(handoverRoot, { recursive: true });

  const sourceListLines = bundle.sources.map(
    s =>
      `- ${s.display_name} (${s.member_id}, ${s.rank_tier_label}) — 技能 ${s.skills.length} 项、笔记 ${s.notes.length} 条`,
  );
  const expectationMd = [
    '# Leader 合岗交接与未来角色期望',
    '',
    `- **合岗组 ID**：\`${bundle.group_id}\``,
    `- **留任主干专才**：${bundle.target_display_name} (\`${bundle.target_member_id}\`)`,
    `- **来源项目**：\`${bundle.project_id}\``,
    '',
    '## 未来角色期望（Role Expectation）',
    bundle.role_expectation.trim(),
    '',
    '## 待承接交接同事清单（详见 `handover/sources/`）',
    ...(sourceListLines.length > 0 ? sourceListLines : ['- （无来源同事）']),
    '',
    '## 择优吸收与做减法原则（主干优先）',
    '1. **无全盘继承义务**：你**不需要、也不应该**把退役同事的全部技能和笔记照单全收。只挑选对你未来长期角色真正有增益的高价值方法论、实证避坑点或可复用脚本模板；与你已有能力重叠、过时、或仅限单一旧题的琐碎细节，**果断舍弃**。',
    '2. **主干优先，避免平行技能拼盘**：优先把吸收到的精华片段有机融入你已有核心技能的 `SKILL.md` 主干或拆入 `references/`、`scripts/`、`templates/` 附属文件（建议单份 `SKILL.md` 保持精炼在 ~10,000 字符以内，长细节下沉至 `references/`）；**不要**机械地把每位退役同事的技能原样 `create` 成一堆互不融合的平行技能。',
    '3. **阅读步骤**：先用 `ls`/`read` 查阅 `handover/sources/` 下每位同事的 `PROFILE.md`、`skills/` 和 `notes/`，并调用 `skill_view` 对照你自己的核心技能。',
    '4. **真实溯源底线**：严禁脱离你自己与同事的真实已有资产凭空虚构方法论或脚本；完成择优融合与精简后，用 `skill_manage` / `note_manage` / `memory_manage` / `update_persona_summary` 落盘，并在最终汇报中说明你**吸收了哪些精华、主动舍弃了哪些冗余**。',
    '',
  ].join('\n');
  await writeFile(resolve(handoverRoot, 'LEADER_EXPECTATION.md'), expectationMd, 'utf8');

  const sourcesRoot = resolve(handoverRoot, 'sources');
  await mkdir(sourcesRoot, { recursive: true });

  for (const src of bundle.sources) {
    const shortId = sanitizeFsSegment(src.member_id.slice(0, 8), 'src');
    const dirName = `${sanitizeFsSegment(src.display_name, 'colleague')}__${shortId}`;
    const srcDir = resolve(sourcesRoot, dirName);
    await mkdir(srcDir, { recursive: true });

    const profileMd = [
      `# 同事交接档案：${src.display_name}`,
      '',
      `- **成员 ID**：\`${src.member_id}\``,
      `- **段位**：${src.rank_tier_label}`,
      `- **专长标签**：${src.specialty_tags.length > 0 ? src.specialty_tags.join('、') : '（无）'}`,
      '',
      '## 个人简介（Bio）',
      src.bio.trim() || '（暂无简介）',
      '',
      '## 近期项目履历',
      ...(src.recent_projects.length > 0
        ? src.recent_projects.map(
            p => `- \`${p.project_id}\` · ${p.workitem_title}${p.role_expectation ? `（期望：${p.role_expectation}）` : ''}`,
          )
        : ['- （暂无近期履历）']),
      '',
      '## 资产概览',
      `- 技能数：${src.skills.length}`,
      `- 工作笔记数：${src.notes.length}`,
      '',
    ].join('\n');
    await writeFile(resolve(srcDir, 'PROFILE.md'), profileMd, 'utf8');

    const skillsDir = resolve(srcDir, 'skills');
    await mkdir(skillsDir, { recursive: true });
    for (const sk of src.skills) {
      const skDir = resolve(skillsDir, sanitizeFsSegment(sk.slug, 'skill'));
      await mkdir(skDir, { recursive: true });
      await writeFile(resolve(skDir, 'SKILL.md'), sk.skill_md, 'utf8');
      for (const [relPath, fileContent] of Object.entries(sk.supporting_files ?? {})) {
        const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!cleanRel || cleanRel.includes('..')) continue;
        const absFile = resolve(skDir, cleanRel);
        if (!absFile.startsWith(`${skDir}${sep}`)) continue;
        await mkdir(dirname(absFile), { recursive: true });
        await writeFile(absFile, String(fileContent ?? ''), 'utf8');
      }
    }

    const notesDir = resolve(srcDir, 'notes');
    await mkdir(notesDir, { recursive: true });
    for (const nt of src.notes) {
      const noteFileName = `${sanitizeFsSegment(nt.id.slice(0, 12), 'note')}.md`;
      const noteMd = [
        `# ${nt.topic}`,
        '',
        `- **笔记 ID**：\`${nt.id}\``,
        `- **标签**：${nt.tags.length > 0 ? nt.tags.join('、') : '（无）'}`,
        `- **实战命中次数**：${nt.hit_count}`,
        `- **验证项目数**：${nt.verified_project_ids.length}`,
        '',
        nt.content,
        '',
      ].join('\n');
      await writeFile(resolve(notesDir, noteFileName), noteMd, 'utf8');
    }
  }

  return handoverRoot;
}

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
    readonly modelRouting?: RoleModelRouting,
  ) {}

  async run(c: EngineContext): Promise<EngineResult> {
    requireRule(c.manifest.pi_version === '1.4.0', 'pi_version_incompatible');
    // 先解析角色与异构模型路由，提示装配的 token 预算按实际执行模型的真实窗口来定。
    const runtime = await this.runtime(c.manifest);
    const roleKind = resolveRole(c.manifest);
    const routed = resolveEffectiveModelAndThinking(c.manifest, roleKind, this.modelRouting);
    const model = runtime.getModel(routed.modelRef.provider, routed.modelRef.id);
    requireRule(model, 'configured_model_unavailable');
    const host = buildRoleHost(c.manifest, { token_budget: promptTokenBudget(model.contextWindow) });
    const guard = createBudgetGuard(host.budget);

    let workspace: string;
    if (host.role === 'worker_merge_absorption') {
      workspace = resolve(
        this.workspaceRoot,
        'handovers',
        digest([c.manifest.tenant_id, c.manifest.project_id, c.manifest.attempt_id]).slice(7),
      );
      await mkdir(workspace, { recursive: true });
      if (c.fetchMergeHandoverBundle) {
        const bundle = await c.fetchMergeHandoverBundle();
        await materializeMergeHandoverWorkspace(workspace, bundle);
      }
    } else if (host.sandboxEnabled && this.vfs) {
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
    let lastAssistantEmptyStop = false;
    let lengthContinuations = 0;
    let emptyStopContinuations = 0;
    let deliverableContinuations = 0;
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
    let guardrailExhaustion: { limit: 'wall_clock' | 'stagnation_loop'; value: number } | null = null;
    const guardrail = new RuntimeGuardrail({
      wallClockMs: host.budget.wallClockMs,
      enableSoftWallClockSteer: host.role === 'workitem_execution' || host.role === 'direct_execution',
      enableLoopSentinel: host.sandboxEnabled,
    });
    if (host.sandboxEnabled) {
      const initialSig = await computeWorkspaceSignature(workspace).catch(() => null);
      if (initialSig) guardrail.seedWorkspaceSignature(initialSig);
    }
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
      'inspect_member_dossier',
      'publish_project_delivery',
      'view_team_skill',
      'view_member_notes',
      'manage_team_roster',
      'manage_team_playbook',
      'harmonize_member_skill',
      'prune_team_skill',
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
      const rawDefaultSec = Number(process.env.WORKER_BASH_DEFAULT_TIMEOUT_SEC ?? 180);
      const defaultBashTimeoutSec =
        Number.isFinite(rawDefaultSec) && rawDefaultSec >= 10
          ? Math.min(600, Math.trunc(rawDefaultSec))
          : 180;
      const workTmpDir = resolve(workspace, '.work_tmp');
      const netCommandPattern =
        /\b(?:curl|wget|httpie|aria2c)\b|urllib\.request|requests\.(?:get|post|head)|httpx\.|aiohttp\.|fetch\s*\(/i;
      const netFailurePattern =
        /\b(?:403|404|410|429|500|502|503|504)\b|Could not resolve|timed out|Connection refused|Connection reset|SSL|Empty reply|size[=:]\s*0\b|0 bytes|Command exited with code [1-9]/i;
      let consecutiveFailedNetBashCalls = 0;

      const safeBash = createBashToolDefinition(workspace, {
        exposeSessionEnvironment: false,
        spawnHook: ctx => ({
          command: ctx.command,
          cwd: workspace,
          env: {
            ...sanitizeChildEnv(ctx.env),
            TMPDIR: workTmpDir,
            TEMP: workTmpDir,
            TMP: workTmpDir,
          },
        }),
      });
      const boundedBash = {
        ...safeBash,
        description: `${safeBash.description} Workspace-local TMPDIR (.work_tmp/) is preconfigured so temporary data/scripts stay inside your sandbox. For fetching web pages or downloading datasets (CSV/JSON/Excel/PDF), prefer deep_read(action="fetch"|"download"|"resolve_urls") or anysearch before hand-rolling curl loops.`,
        execute: async (
          callId: string,
          params: { command: string; timeout?: number },
          signal: AbortSignal | undefined,
          onUpdate: Parameters<typeof safeBash.execute>[3],
          ctx: Parameters<typeof safeBash.execute>[4],
        ) => {
          const blockedGuard = resolveBlockedSourceGuard();
          if (blockedGuard.isBlockedBashCommand(params.command)) {
            return {
              content: [{ type: 'text' as const, text: NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE }],
              details: { ok: false, blocked: true },
            };
          }
          await mkdir(workTmpDir, { recursive: true }).catch(() => {});
          const explicitTimeout =
            typeof params.timeout === 'number' && Number.isFinite(params.timeout) && params.timeout > 0
              ? Math.min(600, params.timeout)
              : defaultBashTimeoutSec;
          const result = await safeBash.execute(callId, { ...params, timeout: explicitTimeout }, signal, onUpdate, ctx);
          if (netCommandPattern.test(params.command)) {
            const textJoined = (result.content ?? [])
              .filter(
                (item): item is { type: 'text'; text: string } =>
                  Boolean(item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string'),
              )
              .map(item => item.text)
              .join('\n');
            const detailsObj =
              result.details && typeof result.details === 'object' ? (result.details as Record<string, unknown>) : null;
            const nonZeroExit =
              typeof detailsObj?.exitCode === 'number' && detailsObj.exitCode !== 0;
            if (nonZeroExit || netFailurePattern.test(textJoined)) {
              consecutiveFailedNetBashCalls += 1;
              if (consecutiveFailedNetBashCalls >= 3) {
                const hint = `\n\n[工具提示] 当前已连续 ${consecutiveFailedNetBashCalls} 次通过 bash 联网探测遇阻（HTTP 403/404/429/5xx、超时或非零退出）。建议优先改用 \`deep_read(action="fetch"|"download"|"resolve_urls")\`（内置超时保护、HTML 自动抽取数据链接与落盘 \`.sources/data/\`）或 \`anysearch\` 检索，减少无效重试。`;
                return {
                  ...result,
                  content: [...(result.content ?? []), { type: 'text' as const, text: hint }],
                };
              }
            } else {
              consecutiveFailedNetBashCalls = 0;
            }
          }
          return result;
        },
      };
      customTools.push(boundedBash as unknown as ToolDefinition);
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
        description:
          'Submit one structured plan (workitems with acceptance criteria, dependencies, and optional worker matching hints) for host validation. Ensure strictly valid JSON (use 「」 or properly escaped \\" inside string values).',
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
          const hasLiveWorkitems = (c.manifest.project_context?.current_workitems?.length ?? 0) > 0;
          if (!acceptedPlan && !hasLiveWorkitems) {
            c.emit({
              kind: 'tool.finished',
              payload: { tool_call_id: callId, tool: 'keep_current_plan', outcome: 'invalid', reason_code: 'no_current_plan_to_keep', duration_ms: Date.now() - startedAt },
            });
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    status: 'no_current_plan_to_keep',
                    instruction:
                      '当前项目共有 0 个活业务工作项，不存在可维持的既有计划，禁止调用 keep_current_plan。请立刻调用 propose_plan 提交完整结构化工作项（字符串内引文请用中文引号「」或正确转义 \\"，避免 JSON 语法报错），或若确有关键模糊点再调用 reply_user(mode="clarifying") 向用户追问。',
                  }),
                },
              ],
              details: { ok: false, status: 'no_current_plan_to_keep' },
            };
          }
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
        label: '查看全队纯净能力画像',
        description: 'Inspect bound team worker capability profiles, roster tiers, specialty tags, and active skills (pure capability view without runtime metrics).',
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

    if (host.tools.includes('inspect_member_dossier')) {
      const dossierParams = Type.Object(
        {
          member_id: Type.String({ description: '目标候选成员的 member_id' }),
        },
        { additionalProperties: false },
      );
      const dossierTool: ToolDefinition<typeof dossierParams> = {
        name: 'inspect_member_dossier',
        label: '查阅候选人详细能力档案',
        description: 'Inspect one candidate member pure capability dossier: full bio, specialty tags, active skills, working note topics, and recent project directions (no runtime metrics).',
        parameters: dossierParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('inspect_member_dossier', callId);
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'inspect_member_dossier', member_id: args.member_id } });
          const dossier = c.inspectMemberDossier
            ? await c.inspectMemberDossier(args.member_id.trim())
            : (c.manifest.project_context?.team_personas ?? []).find(p => p.member_id === args.member_id.trim()) ?? { error: 'member_not_found' };
          c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'inspect_member_dossier', outcome: 'ok', duration_ms: Date.now() - startedAt } });
          return { content: [{ type: 'text', text: JSON.stringify({ dossier }) }], details: { ok: true } };
        },
      };
      customTools.push(dossierTool as unknown as ToolDefinition);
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
          const hasLiveWorkitems = (c.manifest.project_context?.current_workitems?.length ?? 0) > 0;
          if (args.mode === 'plan_explanation' && !acceptedPlan && !hasLiveWorkitems) {
            c.emit({
              kind: 'tool.finished',
              payload: {
                tool_call_id: callId,
                tool: 'reply_user',
                outcome: 'invalid',
                mode: args.mode,
                reason_code: 'plan_not_submitted',
                duration_ms: Date.now() - startedAt,
              },
            });
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    status: 'plan_not_submitted',
                    instruction:
                      '当前项目尚无任何已提交的工作项（本轮也尚未成功调用 propose_plan），禁止先发 mode="plan_explanation" 说明分工！若你刚才调用 propose_plan 因 JSON 语法错误（如字符串内未转义英文双引号）被拒绝，请先修正参数（字符串内改用中文引号「」或正确转义 \\"）并重新调用 propose_plan，待返回 plan_accepted_by_host 后再调用 reply_user(mode="plan_explanation")。',
                  }),
                },
              ],
              details: { ok: false, status: 'plan_not_submitted' },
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
          updated_acceptance_criteria: Type.Optional(
            Type.Array(Type.String({ minLength: 1 }), {
              minItems: 1,
              maxItems: 15,
              description:
                '可选：当故障恢复需要降级或收窄原工作项范围时，填写调整后的验收标准列表，将同步覆盖该工作项的 acceptance_criteria，确保下游 Reviewer 按最新授权标准评审',
            }),
          ),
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
          const updatedCriteria = Array.isArray(args.updated_acceptance_criteria)
            ? args.updated_acceptance_criteria.map(v => v.trim()).filter(Boolean)
            : [];
          const payload = {
            workitem_id: wid,
            action: args.action,
            ...(args.preferred_member_id?.trim() ? { preferred_member_id: args.preferred_member_id.trim() } : {}),
            preserve_drafts: args.preserve_drafts ?? (args.action === 'retry_same_worker'),
            guidance,
            ...(updatedCriteria.length > 0 ? { updated_acceptance_criteria: updatedCriteria } : {}),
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
      let staticHygieneWarnings = 0;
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

          // Lightweight built-in deliverable hygiene check (zero custom script required):
          // catches empty files, obvious unfinished placeholders ([TBD]/TODO:/FIXME:), and URLs already
          // confirmed dead (403/404/410) in `.sources/url-check-ledger.json`. Blocks on first hit so Worker
          // can clean them up; allows resubmission on second hit to prevent deadlocks.
          if (staticHygieneWarnings === 0) {
            const hygieneIssues: string[] = [];
            for (const vf of verifiedFiles) {
              if (vf.bytes === 0) {
                hygieneIssues.push(`文件 \`${vf.path}\` 为空（0 字节）`);
              }
            }
            let confirmedDeadUrls: string[] = [];
            try {
              const ledgerRaw = await readFile(resolve(workspace, '.sources/url-check-ledger.json'), 'utf8');
              const ledger = JSON.parse(ledgerRaw) as Record<string, { status?: number }>;
              confirmedDeadUrls = Object.entries(ledger)
                .filter(([, entry]) => entry && (entry.status === 403 || entry.status === 404 || entry.status === 410))
                .map(([url]) => url);
            } catch {
              // No URL ledger in this workspace — skip dead-link cross-check.
            }
            const exclusionContextRe = /无法访问|不可访问|失效|已失效|死链|排除|不可用|403|404|410|unavailable|inaccessible|paywall|dead\s*link|broken\s*link|excluded/i;
            for (const md of candidateMarkdowns) {
              // Strip fenced code blocks before placeholder scanning
              const proseOnly = md.text.replace(/```[\s\S]*?```/g, '');
              const placeholderHit = proseOnly.match(/(?:\[(?:TBD|TODO|待补充|PLACEHOLDER)\]|\b(?:TODO|FIXME)\s*[:：])/i);
              if (placeholderHit) {
                hygieneIssues.push(`\`${md.path}\` 包含未完成占位符「${placeholderHit[0]}」`);
              }
              if (confirmedDeadUrls.length > 0) {
                const lines = md.text.split(/\r?\n/);
                const deadCited: string[] = [];
                for (const deadUrl of confirmedDeadUrls) {
                  const matchedLine = lines.find(ln => ln.includes(deadUrl) && !exclusionContextRe.test(ln));
                  if (matchedLine) deadCited.push(deadUrl);
                  if (deadCited.length >= 3) break;
                }
                if (deadCited.length > 0) {
                  hygieneIssues.push(
                    `\`${md.path}\` 引用了本工作区已核实返回 403/404/410 的死链（${deadCited.join('、')}），请替换为有效公开链接或在对应条目中明确说明无法访问`,
                  );
                }
              }
            }
            if (hygieneIssues.length > 0) {
              staticHygieneWarnings += 1;
              c.emit({
                kind: 'tool.finished',
                payload: {
                  tool_call_id: callId,
                  tool: 'submit_deliverable',
                  outcome: 'static_hygiene_warning',
                  issues: hygieneIssues,
                  duration_ms: Date.now() - startedAt,
                },
              });
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      ok: false,
                      status: 'static_hygiene_warning',
                      issues: hygieneIssues,
                      instruction:
                        '交付物未通过宿主内置轻量静态体检（发现空文件、未完成占位符或已核实的 403/404/410 死链）。请清理修复上述问题后重新调用 submit_deliverable（若确认属合理展示内容，再次提交将直接放行）。',
                    }),
                  },
                ],
                details: { ok: false, status: 'static_hygiene_warning', issues: hygieneIssues },
              };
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
          guardrail.markDeliverableSubmitted();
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
          guardrail.markDeliverableSubmitted();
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

    if (host.tools.includes('prune_team_skill')) {
      const pruneParams = Type.Object(
        {
          member_id: Type.String({ description: '目标团队成员 ID' }),
          action: Type.Union([Type.Literal('archive'), Type.Literal('merge')], {
            description: 'archive=归档僵尸/低价值技能释放槽位；merge=将重复/同义技能合并进 merge_into_slug 后归档源技能',
          }),
          slug: Type.String({ description: '待归档或被合并的源技能 slug' }),
          merge_into_slug: Type.Optional(Type.String({ description: '当 action="merge" 时必填：目标保留技能 slug（同一成员）' })),
          merged_content: Type.Optional(Type.String({ description: '当 action="merge" 时可选：融合两个技能精华后的完整 SKILL.md' })),
          supporting_files: Type.Optional(
            Type.Record(Type.String(), Type.String(), {
              description: '当 action="merge" 时可选：同步更新或新增的附属文件（如 references/...、scripts/...、templates/...）',
            }),
          ),
          reason: Type.String({ description: '归档或合并减重理由' }),
        },
        { additionalProperties: false },
      );
      const pruneTool: ToolDefinition<typeof pruneParams> = {
        name: 'prune_team_skill',
        label: '归档或合并冗余成员技能（做减法）',
        description: 'Archive a low-utility/zero-use skill or merge a redundant duplicate skill into a canonical skill on the same member during Team Dream.',
        parameters: pruneParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('prune_team_skill', callId);
          spend();
          const startedAt = Date.now();
          c.emit({
            kind: 'tool.started',
            payload: { tool_call_id: callId, tool: 'prune_team_skill', member_id: args.member_id, action: args.action, slug: args.slug },
          });
          requireRule(Boolean(c.dreamBridge), 'dream_bridge_unavailable');
          const res = await c.dreamBridge!.pruneSkill({
            member_id: args.member_id.trim(),
            action: args.action,
            slug: args.slug.trim(),
            ...(args.merge_into_slug?.trim() ? { merge_into_slug: args.merge_into_slug.trim() } : {}),
            ...(args.merged_content !== undefined ? { merged_content: args.merged_content } : {}),
            ...(args.supporting_files !== undefined ? { supporting_files: args.supporting_files } : {}),
            reason: args.reason.trim(),
          });
          dreamActions += 1;
          c.emit({ kind: 'skill.pruned', payload: { member_id: args.member_id, action: args.action, slug: args.slug, result: res } });
          c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'prune_team_skill', outcome: 'ok', duration_ms: Date.now() - startedAt } });
          return { content: [{ type: 'text', text: JSON.stringify(res) }], details: { ok: true } };
        },
      };
      customTools.push(pruneTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('consolidate_fork_member')) {
      const consParams = Type.Object(
        {
          fork_member_id: Type.String({ description: '待处置的临时并行分身（ephemeral_fork）成员 ID' }),
          decision: Type.Union([Type.Literal('merge_and_retire'), Type.Literal('promote')]),
          target_member_id: Type.Optional(Type.String({ description: '可选：指定合流目标常驻成员 ID（默认自动沿血缘追溯母体）' })),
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
          promoted_display_name: Type.Optional(Type.String({ description: '当 decision="promote" 时的新名称' })),
          promoted_bio: Type.Optional(Type.String({ description: '当 decision="promote" 且该分身尚无自述 bio 时的兜底简介（不会覆写其已有 bio）' })),
          reason: Type.String({ description: '归并退役或晋升的理由' }),
        },
        { additionalProperties: false },
      );
      const consTool: ToolDefinition<typeof consParams> = {
        name: 'consolidate_fork_member',
        label: '合流退役或晋升临时并行分身',
        description: 'Merge an ephemeral fork worker skills & working notes back into its ancestor and retire the clone, or promote a genuinely distinct new direction to core.',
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

    if (host.tools.includes('manage_team_roster')) {
      const rosterParams = Type.Object(
        {
          action: Type.Union(
            [
              Type.Literal('plan_merge_handover'),
              Type.Literal('move_to_reserve'),
              Type.Literal('promote_to_core'),
            ],
            {
              description:
                '名册治理动作：plan_merge_handover（N→1 合岗交接晋升）/ move_to_reserve（将窄域低频专才移入储备池，保留全部技能与段位，减少常驻名片噪声）/ promote_to_core（将储备池专才升回常驻 core）',
            },
          ),
          member_id: Type.Optional(
            Type.String({ description: '当 action 为 move_to_reserve 或 promote_to_core 时必填：目标专才 ID' }),
          ),
          target_member_id: Type.Optional(
            Type.String({ description: '当 action 为 plan_merge_handover 时必填：留任并承接整合的主干常驻专才 ID（须 ≥ 全部源成员所在段）' }),
          ),
          source_member_ids: Type.Optional(
            Type.Array(Type.String({ minLength: 1 }), {
              minItems: 1,
              description: '当 action 为 plan_merge_handover 时必填：待并出退役的源常驻专才 ID 列表（支持 1 名或多名 N→1 合岗，且不得与其他合岗组交叉）',
            }),
          ),
          role_expectation: Type.Optional(
            Type.String({
              description:
                '当 action 为 plan_merge_handover 时必填：用 1–3 句清晰定义留任主干专才的【单一长期角色定位与能力边界】；严禁罗列“承接A的X、B的Y、C的Z”大满贯清单，也不要要求接收方全盘保留退役同事的全部经验',
            }),
          ),
          reason: Type.String({ description: '作出本次组织治理动作的客观理由' }),
        },
        { additionalProperties: false },
      );
      const rosterTool: ToolDefinition<typeof rosterParams> = {
        name: 'manage_team_roster',
        label: '团队名册治理（合岗交接 / 移入储备池 / 晋升常驻）',
        description:
          'Manage team roster during Team Dream: (1) plan_merge_handover for N->1 specialist consolidation (write a single clear long-term role_expectation; do not concatenate retired members into a laundry list); (2) move_to_reserve to park narrow/specialized members in reserve while preserving all skills & rank; (3) promote_to_core to return a reserve specialist to active core roster.',
        parameters: rosterParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('manage_team_roster', callId);
          spend();
          const startedAt = Date.now();
          c.emit({
            kind: 'tool.started',
            payload: {
              tool_call_id: callId,
              tool: 'manage_team_roster',
              action: args.action,
              ...(args.member_id ? { member_id: args.member_id } : {}),
              ...(args.target_member_id ? { target_member_id: args.target_member_id } : {}),
              ...(args.source_member_ids ? { source_member_ids: args.source_member_ids } : {}),
            },
          });
          requireRule(Boolean(c.dreamBridge?.manageTeamRoster), 'dream_bridge_unavailable');
          let res: unknown;
          if (args.action === 'move_to_reserve' || args.action === 'promote_to_core') {
            const memberId = args.member_id?.trim() ?? '';
            requireRule(Boolean(memberId), 'roster_member_id_required');
            res = await c.dreamBridge!.manageTeamRoster!({
              action: args.action,
              member_id: memberId,
              reason: args.reason.trim(),
            });
          } else {
            const targetId = args.target_member_id?.trim() ?? '';
            const sourceIds = (args.source_member_ids ?? []).map(id => id.trim()).filter(Boolean);
            const roleExp = args.role_expectation?.trim() ?? '';
            requireRule(Boolean(targetId) && sourceIds.length > 0 && Boolean(roleExp), 'merge_handover_fields_required');
            res = await c.dreamBridge!.manageTeamRoster!({
              action: 'plan_merge_handover',
              target_member_id: targetId,
              source_member_ids: sourceIds,
              role_expectation: roleExp,
              reason: args.reason.trim(),
            });
          }
          dreamActions += 1;
          c.emit({
            kind: 'roster.managed',
            payload: {
              action: args.action,
              ...(args.member_id ? { member_id: args.member_id } : {}),
              ...(args.target_member_id ? { target_member_id: args.target_member_id } : {}),
              ...(args.source_member_ids ? { source_member_ids: args.source_member_ids } : {}),
              result: res,
            },
          });
          c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'manage_team_roster', outcome: 'ok', duration_ms: Date.now() - startedAt } });
          return { content: [{ type: 'text', text: JSON.stringify(res) }], details: { ok: true } };
        },
      };
      customTools.push(rosterTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('view_member_notes')) {
      const viewNotesParams = Type.Object(
        {
          member_id: Type.String({ description: '要核查工作笔记的团队成员 ID' }),
        },
        { additionalProperties: false },
      );
      const viewNotesTool: ToolDefinition<typeof viewNotesParams> = {
        name: 'view_member_notes',
        label: '核查成员工作笔记',
        description: 'Inspect a team member active working notes during Team Dream to diagnose issues or decide roster merges/promotions.',
        parameters: viewNotesParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('view_member_notes', callId);
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'view_member_notes', member_id: args.member_id } });
          requireRule(Boolean(c.dreamBridge?.viewMemberNotes), 'dream_bridge_unavailable');
          const res = await c.dreamBridge!.viewMemberNotes!({ member_id: args.member_id.trim() });
          c.emit({ kind: 'tool.finished', payload: { tool_call_id: callId, tool: 'view_member_notes', outcome: 'ok', duration_ms: Date.now() - startedAt } });
          return { content: [{ type: 'text', text: JSON.stringify(res) }], details: { ok: true } };
        },
      };
      customTools.push(viewNotesTool as unknown as ToolDefinition);
    }

    if (host.tools.includes('complete_team_dream')) {
      const doneParams = Type.Object(
        {
          team_adjustment_needed: Type.Optional(Type.Boolean({ description: '本次是否需要对团队（编制/技能/公约）做出调整；false 表示无需动团队轻量收口' })),
          summary: Type.String({ description: '本次团队整编总结（是否调整了团队成员/合岗交接/技能/公约）' }),
        },
        { additionalProperties: false },
      );
      const doneTool: ToolDefinition<typeof doneParams> = {
        name: 'complete_team_dream',
        label: '完成团队整编并收口',
        description: 'Finalize the Team Dream consolidation session with whether team adjustment was needed and a concise summary.',
        parameters: doneParams,
        executionMode: 'sequential',
        execute: async (callId, args) => {
          authorize('complete_team_dream', callId);
          spend();
          const startedAt = Date.now();
          c.emit({ kind: 'tool.started', payload: { tool_call_id: callId, tool: 'complete_team_dream' } });
          const cleanSummary = args.summary.trim().slice(0, 2000);
          requireRule(cleanSummary.length > 0, 'dream_summary_empty');
          const payload = {
            summary: cleanSummary,
            ...(args.team_adjustment_needed !== undefined ? { team_adjustment_needed: args.team_adjustment_needed } : {}),
            actions_count: dreamActions,
          };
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
            if (evt.kind === 'skill.managed' || evt.kind === 'note.managed' || evt.kind === 'memory.managed' || evt.kind === 'persona.updated') {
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
      ports: {
        deepReadWorkspaceRoot: workspace,
        ...(bridgedPersona ? { hermesPersona: bridgedPersona } : {}),
      },
    });

    const thinkingLevel = routed.thinkingLevel;
    c.emit({
      kind: 'model.routed',
      payload: {
        role: host.role,
        provider: routed.modelRef.provider,
        model_id: routed.modelRef.id,
        thinking_level: thinkingLevel,
        route_source: routed.routeSource,
        is_final_delivery: c.manifest.workitem.meta?.is_final_delivery === true,
      },
    });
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
    const activeToolArgs = new Map<string, { toolName: string; args: unknown }>();
    const applyGuardrailDecision = (decision: GuardrailDecision): void => {
      if (decision.action === 'none' || pause || c.signal.aborted) return;
      if (decision.action === 'steer') {
        c.emit({
          kind: 'engine.warning',
          payload: {
            code: decision.code,
            cause: 'guardrail_steer',
            detail: decision.detail,
            used: guard.used,
          },
        });
        if (session) {
          void session.steer(decision.message).catch(() => {});
          c.emit({
            kind: 'worker.steered',
            payload: { source_kind: 'runtime_guardrail', code: decision.code, message: decision.message },
          });
        }
        return;
      }
      clearInterval(watchdog);
      guardrailExhaustion = { limit: decision.limit, value: decision.value };
      c.emit({
        kind: 'engine.warning',
        payload: {
          code: decision.code,
          cause: 'guardrail_abort',
          limit: decision.limit,
          value: decision.value,
          detail: decision.detail,
          used: guard.used,
        },
      });
      c.emit({
        kind: 'budget_exhausted',
        payload: {
          limit: decision.limit,
          value: decision.value,
          cause: decision.code,
          used: guard.used,
          labels: host.labels,
        },
      });
      pause = true;
      abort();
    };
    // 宿主同时监控两层护栏：
    // 1) 静默失联探测（idleMs / toolCapMs）：防上游长久无响应；
    // 2) v2.4 三维度工程护栏（RuntimeGuardrail）：硬墙钟熔断、75% 软提醒与综合死循环哨兵。
    const idleMs = [this.runTimeoutMs, host.budget.timeoutMs].filter(ms => ms > 0).sort((a, b) => a - b)[0] ?? 0;
    const liveness = createStallDetector({ idleMs, toolCapMs: this.toolTimeoutMs });
    const tickMs = Math.max(1000, Math.min(15000, Math.floor((idleMs || this.toolTimeoutMs || 60000) / 20)));
    const watchdog = setInterval(() => {
      const signal = liveness.check();
      if (signal !== null) {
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
        return;
      }
      applyGuardrailDecision(guardrail.checkClock());
    }, tickMs);
    c.signal.addEventListener('abort', abort, { once: true });
    // Leader 的正文走 `reply_user` 工具调用，SDK 只会在 `toolcall_delta` / `toolcall_end` 里增量解析参数，
    // 所以按 content block 索引记录「已推出的字符数」，把新增部分实时转成 text_delta，让用户在聊天窗里逐字看到回复。
    const replyUserStreamedLen = new Map<number, number>();

    try {
      requireRule(
        !created.modelFallbackMessage && session.model?.id === routed.modelRef.id && session.model.provider === routed.modelRef.provider,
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
          activeToolArgs.set(event.toolCallId, { toolName: event.toolName, args: event.args });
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
          const tracked = activeToolArgs.get(event.toolCallId);
          activeToolArgs.delete(event.toolCallId);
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
          if (event.toolName === 'bash' && host.sandboxEnabled) {
            void computeWorkspaceSignature(workspace)
              .catch(() => undefined)
              .then(sig => {
                applyGuardrailDecision(
                  guardrail.recordToolCall({
                    toolName: event.toolName,
                    args: tracked?.args,
                    isError: Boolean(event.isError),
                    ...(sig ? { workspaceSignature: sig } : {}),
                  }),
                );
              });
          } else {
            applyGuardrailDecision(
              guardrail.recordToolCall({
                toolName: event.toolName,
                args: tracked?.args,
                isError: Boolean(event.isError),
              }),
            );
          }
        }
        if (event.type === 'message_end') {
          replyUserStreamedLen.clear();
          const message = event.message as { role?: string; stopReason?: string; content?: unknown };
          if (message.role === 'assistant' && typeof message.stopReason === 'string') {
            lastAssistantStopReason = message.stopReason;
            lastAssistantEmptyStop = message.stopReason === 'stop' && isEmptyOrThinkingOnlyContent(message.content);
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

      // 独立解耦三类有界续跑：
      // 1) 输出截断（stop_reason='length'）：reasoning 吃满 max_tokens 时补 1 次落盘；
      // 2) 底层纯 thinking / 空响应停机（上游网关/推理模型偶发只吐 thinking 无正文也无 toolCall）：
      //    独立自愈重试（默认最多 3 次），绝不消耗下方的业务交付提醒配额；
      // 3) 业务收尾提醒（偶发成果写完但忘了调 submit_deliverable）：原地提醒 1 次补提交。
      const parsedEmptyLimit = Number(process.env.EMPTY_STOP_CONTINUATION_LIMIT ?? DEFAULT_EMPTY_STOP_CONTINUATION_LIMIT);
      const emptyStopContinuationLimit = Number.isFinite(parsedEmptyLimit)
        ? Math.max(0, Math.min(5, Math.floor(parsedEmptyLimit)))
        : DEFAULT_EMPTY_STOP_CONTINUATION_LIMIT;
      const isFinalDelivery = c.manifest.workitem.meta?.is_final_delivery === true;
      const isRoleOutcomeMissing = (): boolean => {
        if (host.role === 'workitem_execution' && host.sandboxEnabled && c.manifest.action_slots.length === 0) {
          if (!evidence.some(e => e.startsWith('deliverable:'))) return true;
          if (isFinalDelivery && !evidence.some(e => e.startsWith('delivery:'))) return true;
          return false;
        }
        if (host.role === 'leader_decision') {
          return (
            !acceptedPlan &&
            !planKept &&
            !failureDecisionMade &&
            !workerDirectiveIssued &&
            !teamBroadcastPublished &&
            !leaderReplySubmitted
          );
        }
        if (host.role === 'leader_delivery') return !deliveryPublished;
        if (host.role === 'team_dream') return !dreamCompleted;
        if (host.role === 'worker_failure_reflection') return !failureReportSubmitted;
        if (host.role === 'worker_reflection') return reflectionActions === 0;
        return evidence.length === 0;
      };

      while (!pause && !c.signal.aborted && !aborted && !guard.exhausted && !stalledExhaustion) {
        if (lastAssistantStopReason === 'length' && lengthContinuations < LENGTH_CONTINUATION_LIMIT) {
          lengthContinuations += 1;
          c.emit({
            kind: 'agent.length_continuation',
            payload: { attempt: lengthContinuations, limit: LENGTH_CONTINUATION_LIMIT, stop_reason: 'length', used: guard.used },
          });
          lastAssistantStopReason = 'stop';
          lastAssistantEmptyStop = false;
          await session.prompt(LENGTH_CONTINUATION_PROMPT[host.role]);
          if (pause || c.signal.aborted) await session.abort();
          await session.waitForIdle();
          requireRule(session.isIdle && settled, 'pi_not_settled');
          continue;
        }

        if (
          stopReason === 'stop' &&
          lastAssistantEmptyStop &&
          isRoleOutcomeMissing() &&
          emptyStopContinuations < emptyStopContinuationLimit
        ) {
          emptyStopContinuations += 1;
          c.emit({
            kind: 'agent.empty_stop_continuation',
            payload: { attempt: emptyStopContinuations, limit: emptyStopContinuationLimit, role: host.role, used: guard.used },
          });
          lastAssistantEmptyStop = false;
          await session.prompt(EMPTY_STOP_CONTINUATION_PROMPT);
          if (pause || c.signal.aborted) await session.abort();
          await session.waitForIdle();
          requireRule(session.isIdle && settled, 'pi_not_settled');
          continue;
        }

        if (
          host.sandboxEnabled &&
          host.role === 'workitem_execution' &&
          c.manifest.action_slots.length === 0 &&
          !evidence.some(e => e.startsWith('deliverable:')) &&
          stopReason === 'stop' &&
          lastAssistantStopReason !== 'length' &&
          deliverableContinuations < DELIVERABLE_CONTINUATION_LIMIT
        ) {
          deliverableContinuations += 1;
          const reminderPrompt = isFinalDelivery
            ? '你尚未调用 `submit_deliverable`（以及最终报告所需的 `publish_project_delivery`）提交本工作项成果。若成果文件已写入工作区，请立即调用 `submit_deliverable` 提交并通过校验，再调用 `publish_project_delivery(report_file=...)` 原样发布；若尚未落盘，请立刻落盘并提交。'
            : '你尚未调用 `submit_deliverable` 提交本工作项的交付成果。若成果文件已写入工作区，请立即调用 `submit_deliverable` 提交该文件路径与简要说明；若尚未落盘，请立刻将完整成果写入文件后调用 `submit_deliverable`。';
          c.emit({
            kind: 'agent.deliverable_continuation',
            payload: { attempt: deliverableContinuations, limit: DELIVERABLE_CONTINUATION_LIMIT, used: guard.used },
          });
          lastAssistantEmptyStop = false;
          await session.prompt(reminderPrompt);
          if (pause || c.signal.aborted) await session.abort();
          await session.waitForIdle();
          requireRule(session.isIdle && settled, 'pi_not_settled');
          continue;
        }

        break;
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
        const hadFailedProposePlan = entries.some(
          entry =>
            entry?.message?.role === 'assistant' &&
            Array.isArray(entry.message.content) &&
            (entry.message.content as { type?: string; name?: string }[]).some(
              block => block?.type === 'toolCall' && block?.name === 'propose_plan',
            ),
        );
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
        // If Leader attempted `propose_plan` (e.g. malformed JSON rejected before execute) and still failed
        // to submit an accepted plan, NEVER mask the failure by turning wrap-up prose into a fake `leader.replied`.
        if (combined.length > 0 && !hadFailedProposePlan) {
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

      const effectiveExhausted = guard.exhausted ?? stalledExhaustion ?? guardrailExhaustion;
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
