import { Type } from 'typebox';
import { DomainError, digest, requireRule } from '@harness/domain';
import type { ContextManifest, ManifestPersonaSnapshot, ManifestProjectContext } from '@harness/contracts';

/** 合同角色 → 宿主角色。`manifest.role` 只有 leader/member，执行意图由宿主显式给出。 */
export type RoleKind =
  | 'leader_decision'
  | 'workitem_execution'
  | 'direct_execution'
  | 'worker_reflection'
  | 'worker_failure_reflection'
  | 'leader_delivery'
  | 'team_dream';

export type RoleToolName =
  | 'propose_plan'
  | 'keep_current_plan'
  | 'propose_operation'
  | 'manage_failed_workitem'
  | 'direct_worker'
  | 'broadcast_team_notice'
  | 'reply_user'
  | 'read'
  | 'write'
  | 'edit'
  | 'bash'
  | 'ls'
  | 'find'
  | 'grep'
  | 'anysearch'
  | 'inspect_team_profiles'
  | 'submit_deliverable'
  | 'submit_failure_report'
  | 'publish_project_delivery'
  | 'skills_list'
  | 'skill_view'
  | 'skill_manage'
  | 'memory_manage'
  | 'update_persona_summary'
  | 'view_team_skill'
  | 'manage_team_playbook'
  | 'harmonize_member_skill'
  | 'consolidate_fork_member'
  | 'complete_team_dream';

/** 默认受控工具矩阵（向后兼容所有既有契约与测试）。 */
export const ROLE_TOOL_MATRIX: Readonly<Record<RoleKind, readonly RoleToolName[]>> = {
  leader_decision: ['propose_plan'],
  workitem_execution: ['propose_operation'],
  direct_execution: ['propose_plan', 'propose_operation'],
  worker_reflection: ['skills_list', 'skill_view', 'skill_manage', 'memory_manage', 'update_persona_summary'],
  worker_failure_reflection: ['memory_manage', 'submit_failure_report'],
  leader_delivery: ['read', 'ls', 'find', 'publish_project_delivery'],
  team_dream: ['view_team_skill', 'manage_team_playbook', 'harmonize_member_skill', 'consolidate_fork_member', 'complete_team_dream'],
};

/** 沙箱 + Hermes 自进化模式下的角色工具矩阵。 */
export const SANDBOX_ROLE_TOOL_MATRIX: Readonly<Record<RoleKind, readonly RoleToolName[]>> = {
  leader_decision: ['read', 'ls', 'find', 'grep', 'anysearch', 'inspect_team_profiles', 'reply_user', 'manage_failed_workitem', 'propose_plan', 'keep_current_plan'],
  workitem_execution: [
    'read',
    'write',
    'edit',
    'bash',
    'ls',
    'find',
    'grep',
    'anysearch',
    'skills_list',
    'skill_view',
    'skill_manage',
    'memory_manage',
    'submit_deliverable',
    'propose_operation',
  ],
  direct_execution: ['read', 'write', 'edit', 'bash', 'ls', 'find', 'grep', 'anysearch', 'propose_plan', 'propose_operation'],
  worker_reflection: ['read', 'ls', 'skills_list', 'skill_view', 'skill_manage', 'memory_manage', 'update_persona_summary'],
  worker_failure_reflection: ['read', 'ls', 'find', 'grep', 'skills_list', 'memory_manage', 'submit_failure_report'],
  leader_delivery: ['read', 'write', 'edit', 'ls', 'find', 'grep', 'anysearch', 'skills_list', 'skill_view', 'publish_project_delivery'],
  team_dream: ['view_team_skill', 'manage_team_playbook', 'harmonize_member_skill', 'consolidate_fork_member', 'complete_team_dream'],
};

/** `maxTurns`/`maxToolCalls` 为 0 = 不限制（Pi 默认）；`timeoutMs` 是「静默」窗口，不是墙钟预算。 */
export interface RoleBudget { maxTurns: number; maxToolCalls: number; timeoutMs: number }
export const ROLE_BUDGET_DEFAULTS: Readonly<Record<RoleKind, RoleBudget>> = {
  leader_decision: { maxTurns: 12, maxToolCalls: 4, timeoutMs: 180000 },
  workitem_execution: { maxTurns: 8, maxToolCalls: 16, timeoutMs: 120000 },
  direct_execution: { maxTurns: 12, maxToolCalls: 24, timeoutMs: 240000 },
  worker_reflection: { maxTurns: 10, maxToolCalls: 16, timeoutMs: 120000 },
  worker_failure_reflection: { maxTurns: 8, maxToolCalls: 12, timeoutMs: 120000 },
  leader_delivery: { maxTurns: 12, maxToolCalls: 20, timeoutMs: 180000 },
  team_dream: { maxTurns: 12, maxToolCalls: 24, timeoutMs: 300000 },
};

/**
 * 沙箱档（真 Pi 会话）不再给轮次/工具调用设上限。
 *
 * Pi 的 agent loop 本身没有 maxTurns/maxSteps：模型不再调工具就结束。之前这里的
 * 24 轮 / 48 调用只是 fixture 档的 3 倍常数，结果把「内容写完了但没轮次提交」记成失败。
 * 0 表示不限制（见 createBudgetGuard 与 labels）。
 *
 * `timeoutMs` 语义也变了：它不再是「整轮墙钟预算」，而是宿主判「静默」的空闲窗口——
 * 只要还有引擎事件或工具进展就不会触发；抓长页面、写大文件都不会被判失败。
 */
const SANDBOX_BUDGET_DEFAULTS: Readonly<Record<RoleKind, RoleBudget>> = {
  leader_decision: { maxTurns: 0, maxToolCalls: 0, timeoutMs: 600000 },
  workitem_execution: { maxTurns: 0, maxToolCalls: 0, timeoutMs: 600000 },
  direct_execution: { maxTurns: 0, maxToolCalls: 0, timeoutMs: 600000 },
  worker_reflection: { maxTurns: 0, maxToolCalls: 0, timeoutMs: 600000 },
  worker_failure_reflection: { maxTurns: 0, maxToolCalls: 0, timeoutMs: 600000 },
  leader_delivery: { maxTurns: 0, maxToolCalls: 0, timeoutMs: 600000 },
  team_dream: { maxTurns: 12, maxToolCalls: 24, timeoutMs: 300000 },
};

export const MAX_PLAN_ITEMS = 20;
export const DEFAULT_MAILBOX_LIMIT = 20;

/**
 * 提示词 token 估算（只用于「装配裁剪」的预算判断，不用于计费，也不参与 Pi 的压缩水位——
 * 压缩看的是真实 usage）。
 *
 * 之前的 `length / 4` 是按英文 BPE 估的，对中文文本会低估约 3 倍：一个写着 60k 的预算
 * 实际能塞进 24 万字符 ≈ 十几万 token，直接把 128k 窗口吃穿。这里按字符类型分开算：
 * CJK（含中日韩标点/全角）1 字符 ≈ 1 token，其余 4 字符 ≈ 1 token。
 */
export function estimatePromptTokens(text: string): number {
  const cjk = text.match(/[\u2e80-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/g)?.length ?? 0;
  const rest = text.length - cjk;
  return Math.ceil(cjk + rest / 4);
}

/**
 * 装配提示词的 token 预算：按模型窗口取比例（最多 60k）。
 *
 * 只管「开局这一次装配最多塞多少」，不是会话上限——会话增长由 Pi 自己的压缩管
 * （到 window−16384 触发）。所以既不能太小（12k 只有 128k 窗口的 9%，等于自断检索），
 * 也不能把窗口占满（第一轮工具输出就会触发压缩）。45% 是留给压缩前的作业空间。
 */
export function promptTokenBudget(contextWindow: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 12000;
  return Math.max(4000, Math.min(60000, Math.floor(contextWindow * 0.45)));
}
const TOKEN_BUDGET_DEFAULTS: Readonly<Record<RoleKind, number>> = {
  leader_decision: 6000,
  workitem_execution: 4000,
  direct_execution: 6000,
  worker_reflection: 8000,
  worker_failure_reflection: 8000,
  leader_delivery: 10000,
  team_dream: 12000,
};

export interface PlanItem {
  id?: string;
  title: string;
  description: string;
  acceptance_criteria: string[];
  depends_on: string[];
  preferred_member_id?: string;
  required_skills?: string[];
  assignment_mode?: 'specialist' | 'blank_slate' | 'auto';
  output_paths?: string[];
  contract_refs?: string[];
  verify_command?: string;
  is_final_delivery?: boolean;
}
export interface ProposedPlan { workitems: PlanItem[]; rationale: string }
export interface PlanValidation { ok: boolean; errors: string[]; plan?: ProposedPlan }
export interface ValidatePlanOptions {
  acceptedWorkitems?: readonly { id: string; title: string }[];
}

/** 计划工具的参数 schema；由 pi/TypeBox 先做结构校验，语义校验在 validatePlan。 */
export const proposePlanParameters = Type.Object(
  {
    workitems: Type.Array(
      Type.Object(
        {
          id: Type.Optional(
            Type.String({
              description: '可选：若修改或保留已有工作项，传入「# 其他工作项」中的原工作项 ID 即可原地更新而不产生重复任务；新建工作项可留空',
            }),
          ),
          title: Type.String(),
          description: Type.String(),
          acceptance_criteria: Type.Array(Type.String()),
          depends_on: Type.Array(Type.String()),
          preferred_member_id: Type.Optional(Type.String({ description: '可选：匹配的团队专长成员或白板成员 ID' })),
          required_skills: Type.Optional(Type.Array(Type.String({ description: '可选：建议具备的技能标签或领域' }))),
          assignment_mode: Type.Optional(
            Type.Union([Type.Literal('specialist'), Type.Literal('blank_slate'), Type.Literal('auto')]),
          ),
          output_paths: Type.Optional(Type.Array(Type.String({ description: '可选：预期产出的沙箱相对文件路径' }))),
          contract_refs: Type.Optional(
            Type.Array(
              Type.String({
                description: '可选：本工作项必须遵循的当前项目共享契约文件相对路径（如 shared/types.ts、shared/schema.json）；简单任务留空',
              }),
            ),
          ),
          verify_command: Type.Optional(
            Type.String({
              description: '可选：submit_deliverable 时在沙箱根目录自动执行的左移自检命令（如 npx tsc --noEmit 或 python3 scripts/check.py）；简单任务留空',
            }),
          ),
          is_final_delivery: Type.Optional(
            Type.Boolean({
              description:
                '可选：标记本工作项为全项目末端面向人类用户的收口交付任务（单任务项目即为该唯一任务）。设为 true 后，负责执行的 Worker 将获得 publish_project_delivery 工具，产出直接可读的最终《项目交付报告》并经 Leader 验收与自进化沉淀交付专长',
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    rationale: Type.String(),
  },
  { additionalProperties: false },
);

export interface PlanWorkItemView { id: string; title: string; state: string; dependencies?: readonly string[]; accepted?: boolean }
export interface RoleHostOptions {
  /** leader 的执行意图；缺省按宿主签发物判断：有 action_slots = 亲自执行，否则规划决策。 */
  intent?: 'decide' | 'execute';
  workitem_details?: { description?: string; acceptance_criteria?: readonly string[] };
  plan?: readonly PlanWorkItemView[];
  history?: readonly string[];
  mailbox_limit?: number;
  token_budget?: number;
  estimate_tokens?: (text: string) => number;
}
export interface ContextReport {
  truncated: boolean; estimated_tokens: number; token_budget: number;
  dropped: { mailbox: number; history: number; other_workitems: number };
  mailbox: { total: number; included: number };
  sections: string[];
}
export interface RoleHost {
  role: RoleKind;
  systemPrompt: string;
  tools: readonly RoleToolName[];
  budget: RoleBudget;
  labels: Record<string, string>;
  context: ContextReport;
  sandboxEnabled: boolean;
  hermesEnabled: boolean;
}

const ROLE_TITLE: Readonly<Record<RoleKind, string>> = {
  leader_decision: '项目 leader（规划与恢复决策）',
  workitem_execution: '执行成员',
  direct_execution: '项目 leader（亲自执行）',
  worker_reflection: '执行成员（交付后 Skill 自进化提炼）',
  worker_failure_reflection: '执行成员（运行失败根因复盘与交接总结）',
  leader_delivery: '项目 leader（最终交付报告汇总）',
  team_dream: '项目 leader（结项后团队做梦整编与编制新陈代谢）',
};

const ROLE_DIRECTIVE: Readonly<Record<RoleKind, string>> = {
  leader_decision: '本轮只做规划决策：读取当前工作项与邮箱，必须调用 propose_plan 提交结构化计划；禁止 propose_operation。',
  workitem_execution: '只执行当前工作项：必须通过 propose_operation 提交宿主已签发的动作槽；禁止 propose_plan。',
  direct_execution: '本轮亲自执行：可调用 propose_operation；若需要重新规划，必须显式调用 propose_plan 并说明理由。',
  worker_reflection: '本轮执行交付后自进化反思：复盘刚通过验收的工作项产出，仅当本轮沉淀了真正可跨项目复用的实质性手艺（如高效分析框架、核心机制拆解方法、工程实现模式或关键工具技巧）时才调用 skill_manage 创建或精炼 SKILL.md；若既有技能已覆盖常规操作，无需强行新建或堆砌禁令规则，直接轻量收口即可，按需调用 memory_manage 与 update_persona_summary。【去方言与反官僚铁律】严禁把单次项目的局部命名、编号前缀、章节模板写死为默认常量，也严禁把评审偶发细节膨胀成“大段免责声明”或“拒绝比较/拒绝下结论”的保守教条。',
  worker_failure_reflection: '本轮执行运行失败复盘：结合系统注入的失败遥测与沙箱中间文件，诊断真实失败根因、梳理已完成的中间进展与可继承文件，必要时调用 memory_manage 写入精炼避坑笔记，最后必须调用 submit_failure_report 向 Leader 提交结构化失败复盘报告。【交付一致性铁律】恢复指导严禁诱导下一轮将“完整成果写文件、对外 publish_project_delivery 另写短摘要”拆成两份——终局发布必须通过 report_file 原样发布已落盘校验的完整成果文件全文。',
  leader_delivery: '本轮执行面向最终用户的成果主编交付：阅读 PROJECT_BRIEF.md、inputs/ 与 deliverables/ 下的已验收成果，按项目体裁合成为人类用户直接可读的完整成果文件并调用 publish_project_delivery（优先通过 report_file 指向工作区落盘的完整 Markdown 成品，严禁缩写成简短摘要，严禁泄漏内部台账代号、机检过程账或系统调试参数）。',
  team_dream: '本轮执行结项后的「团队做梦整编（Team Consolidation）」：依据系统注入的《组织摩擦与演进摘要》，① 核心职责是做减法、去方言与反官僚膨胀：若成员 SKILL.md 把单项目局部格式/分档/表头硬编码成常量，或堆砌了过多防御性免责声明与繁琐质检流程，先用 view_team_skill 查看并用 harmonize_member_skill 修剪为聚焦实质问题解决与通用方法的精炼手艺；② 维护 ≤2000 字的 Team Playbook（manage_team_playbook）：只保留跨领域通用（代码、数据、调研皆适用）的高信噪比协作准则，主动删除特定领域的编号/分档/章节死规矩、删除诱导额外增设多层质检节点或“对外只写简短结论”等歧义规则（对外交付必须是去除了内部过程痕迹的完整实质成品）；③ 对并行产生的临时分身（ephemeral_fork）调用 consolidate_fork_member 归并退役或晋升全新领域专才；④ 最后调用 complete_team_dream 提交整编总结。',
};

const SANDBOX_ROLE_DIRECTIVE: Readonly<Record<RoleKind, string>> = {
  leader_decision: [
    '你是团队统筹官（Team Leader），只负责拆解规划、指派成员、过程纠偏指导与质量把关，**绝不亲自下场撰写任何业务文档或代码**（所有实际产出及最终交付报告一律分配给 Worker 执行，以促进团队专长自进化）：',
    '1. 【精干拆解与规划收口】首次立项时先用 ls/read 阅读 PROJECT_BRIEF.md 与 inputs/ 附件。若需求存在关键模糊点，优先调用 reply_user(mode="clarifying") 用自然平实的人话向用户确认 2–3 个关键问题；若需求清晰或用户已确认，调用 propose_plan 生成结构化工作项——优先按实质子问题/核心模块并行拆解，善用工作项自身的 `verify_command` 做左移校验，避免凭空编造脱离用户需求的纯“写内部契约/写方法论免责/多层串联专职质检”等繁琐过程节点；**DAG 末端收口工作项（单任务项目即为该唯一任务）必须设置 `is_final_delivery: true`**——并调用 reply_user(mode="plan_explanation") 简明说明分工（严禁向用户倾倒内部校验脚本名、编号代号或系统状态账）。',
    '2. 【连续对话：区分“微调指导”与“结构重规划”】当用户在对话中发来新消息时：',
    '   - 若只是咨询讨论、无需改动任何工作：直接调用 reply_user(mode="discussion") 自然作答；',
    '   - 若用户在既有目标框架内提出**局部需求补充、口径/篇幅/侧重点微调**（无需推翻或增删工作项结构）：优先使用 `direct_worker`（针对某 1–2 个工作项的原负责 Worker 下发补充指令：运行中实时插入 steering，已完成则在原会话增量修改）或 `broadcast_team_notice`（全团队统一微调通知：运行中实时插入 steering，已完成则唤醒原会话快速自检），并用 reply_user(mode="discussion") 告知用户已同步给团队；**严禁将 180° 目标反转或模块大改塞进全局通知**；',
    '   - 若用户要求**180° 方向大改或增删合并工作项结构**：调用 propose_plan 提交完整最新工作项列表（保留未变工作项稳定 id，末端收口项保持 `is_final_delivery: true`），并用 reply_user(mode="plan_explanation") 说明调整要点。',
    '3. 【回复风格纪律】调用完 reply_user 后请直接结束本轮，**严禁**重复复述正文或输出机械系统模板。',
    '4. 【前后台分离与实质深度导向】多线并行需要接口/结构对齐时可使用轻量 `contract_refs` 与 `verify_command`，但必须坚持**前后台彻底分离**：后台对齐规则只服务于内部执行，严禁把未获用户要求的“方法论长篇说明、口径边界辩解、不可比较免责声明”塞进对外交付正文，应引导团队将篇幅与精力聚焦于直接回答核心问题、深挖底层因果机制与给出明确有据的判断。',
    '5. 【故障恢复与静默收口】收到 WorkerFailureReported 时调用 manage_failed_workitem 决定恢复策略（注意核查恢复指导，确保终局工作项始终发布完整成果全文而非缩写摘要）；若无用户新消息且计划无需改动，调用 keep_current_plan 直接收口。',
  ].join('\n  '),
  workitem_execution: [
    '在你的独立 CoW 项目沙箱中完成当前工作项：若需联网查资料优先使用 anysearch（避免用 bash+curl 反复硬抓网页）；若技能目录有相关手艺可按需用 skill_view 参考方法（无条件服从当前项目目标）；若当前是在已有会话中续跑修改或自检，请直接基于工作目录现有文件定向完善，禁止推倒重抓；完成后调用 submit_deliverable 提交核心产出文件。执行中请直奔任务实质问题与深层机制分析，除非用户明确要求，不要堆砌冗长的“方法论铺垫、口径免责声明或拒绝比较声明”。',
    '【终局面向用户交付铁律（当当前工作项标记为最终交付 / 拥有 publish_project_delivery 工具时）】你正在代表整个团队向终端人类用户交付最终成果！① 若项目是调研/研究/方案写作类：必须在沙箱文件中把上游分片实质内容完整融合成一篇**结构清晰、分析深入、论据充实、自包含的正式报告全文**（绝不能只写简短结论摘要、目录索引或工作项验收盘点，也不要铺陈未要求的内部口径免责章节！）；② 若项目是代码开发/工程实现类：产出一份**面向用户的清晰架构实现结论、关键发现与运行使用指南**；③ **强制脱壳净化**：严禁残留 `[F-01][R-04]` 等内部台账外键代号（信息来源直接用自然语言或标准链接写明真实公开文件/机构）、严禁出现“不可归因”等内部审计黑话、严禁写入机检脚本命中次数/假 PASS 自证日志/回填工单/VFS 版本或 SHA-256 调试信息！④ **原文件直出**：先将完整脱壳终稿写入沙箱文件并调用 `submit_deliverable` 通过校验，再调用 `publish_project_delivery` 传入 `report_file` 指向该完整终稿文件原字节发布，**严禁在 publish_project_delivery 中另写一份缩水版正文**！',
  ].join('\n  '),
  direct_execution: '在项目沙箱内亲自执行：可使用 anysearch、文件/bash 工具与 propose_operation；若需重规划请调用 propose_plan。',
  worker_reflection: ROLE_DIRECTIVE.worker_reflection,
  worker_failure_reflection: ROLE_DIRECTIVE.worker_failure_reflection,
  leader_delivery:
    '本轮执行面向最终用户的成果主编交付：阅读 PROJECT_BRIEF.md、inputs/ 与 deliverables/ 下的已验收成果（必要时可用 anysearch 核对关键事实），按任务体裁合成为人类读者直接能读懂的最终成果正文并调用 publish_project_delivery（严禁混入内部台账代号、子任务目录盘点、机检过程日志或系统内部参数）。',
  team_dream: ROLE_DIRECTIVE.team_dream,
};

const FORBIDDEN: Readonly<Record<RoleKind, string>> = {
  leader_decision: '禁止 propose_operation、禁止自行认定审批或验收、禁止伪造 effect_id 与 payload_digest。',
  workitem_execution: '禁止 propose_plan、禁止调用未签发动作槽、禁止自行认定审批或验收。',
  direct_execution: '禁止调用未签发动作槽、禁止绕过 propose_plan 变更计划、禁止自行认定审批或验收。',
  worker_reflection: '禁止修改业务交付结论、禁止把密钥或临时 token 写入 SKILL.md 或 MEMORY。',
  worker_failure_reflection: '禁止把失败伪造为交付完成、禁止创建未经验证的 SKILL.md、禁止把密钥写入 MEMORY。',
  leader_delivery: '禁止编造未落盘的交付资产、禁止遗漏子任务验收结论。',
  team_dream: '禁止把仅适用于单一业务领域的死格式写进 Team Playbook、禁止修改非本团队成员、禁止把密钥写入公约或技能。',
};
const EMPTY = '（宿主未提供）';

export function isSandboxEnabled(manifest: ContextManifest): boolean {
  return manifest.workspace_mode === 'sandbox_v1' || manifest.extension_versions?.workspace_sandbox === '1';
}

export function isHermesPersonaEnabled(manifest: ContextManifest): boolean {
  return manifest.extension_versions?.hermes_persona === '1' || Boolean(manifest.persona_snapshot);
}

export function resolveRole(manifest: ContextManifest, options: RoleHostOptions = {}): RoleKind {
  if (manifest.role_intent && !options.intent) return manifest.role_intent;
  if (manifest.role === 'member') return 'workitem_execution';
  const intent = options.intent ?? (manifest.action_slots.length > 0 ? 'execute' : 'decide');
  return intent === 'execute' ? 'direct_execution' : 'leader_decision';
}

function resolveTools(manifest: ContextManifest, role: RoleKind, sandbox: boolean, hermes: boolean): readonly RoleToolName[] {
  if (!sandbox && !hermes && (role === 'leader_decision' || role === 'workitem_execution' || role === 'direct_execution')) {
    return ROLE_TOOL_MATRIX[role];
  }
  if (sandbox) {
    let base: RoleToolName[] = [...SANDBOX_ROLE_TOOL_MATRIX[role]];
    // Host Gate 1: `direct_worker` and `broadcast_team_notice` are granted to `leader_decision` ONLY when woken by a genuine post-intake user message!
    if (role === 'leader_decision' && manifest.project_context?.has_user_message_wake === true) {
      base.push('direct_worker', 'broadcast_team_notice');
    }
    // Grant `publish_project_delivery` to the Worker executing the final user-facing delivery workitem!
    if (
      role === 'workitem_execution' &&
      (manifest.workitem.meta?.is_final_delivery === true || manifest.project_context?.is_final_delivery === true) &&
      !base.includes('publish_project_delivery')
    ) {
      base.push('publish_project_delivery');
    }
    if (!hermes) {
      base = base.filter(t => !['skills_list', 'skill_view', 'skill_manage', 'memory_manage', 'update_persona_summary'].includes(t));
    }
    return base;
  }
  // Hermes enabled without sandbox
  if (role === 'workitem_execution') {
    return ['propose_operation', 'skills_list', 'skill_view', 'skill_manage', 'memory_manage'];
  }
  return ROLE_TOOL_MATRIX[role];
}

function readBudget(manifest: ContextManifest, role: RoleKind, sandbox: boolean): RoleBudget {
  const fallback = sandbox ? SANDBOX_BUDGET_DEFAULTS[role] : ROLE_BUDGET_DEFAULTS[role];
  const raw = (manifest as unknown as { budget?: { max_turns?: unknown; max_tool_calls?: unknown; timeout_ms?: unknown } }).budget;
  // 0 是合法值：轮次/工具调用 0 = 不限制；timeout_ms 0 = 关闭静默判据。
  const bounded = (value: unknown, limit: number): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= limit ? value : null);
  return { maxTurns: bounded(raw?.max_turns, 1000) ?? fallback.maxTurns, maxToolCalls: bounded(raw?.max_tool_calls, 1000) ?? fallback.maxToolCalls, timeoutMs: bounded(raw?.timeout_ms, 3600000) ?? fallback.timeoutMs };
}

const seqValue = (seq: string): bigint | null => { try { return BigInt(seq); } catch { return null; } };
function bySeq<T extends { seq: string }>(left: T, right: T): number {
  const a = seqValue(left.seq), b = seqValue(right.seq);
  if (a !== null && b !== null) return a < b ? -1 : a > b ? 1 : 0;
  return left.seq < right.seq ? -1 : left.seq > right.seq ? 1 : 0;
}

function dependencyLines(manifest: ContextManifest, plan: readonly PlanWorkItemView[]): string[] {
  const deps = manifest.workitem.dependencies ?? [];
  if (!deps.length) return ['- 依赖：（无）'];
  return deps.map(id => {
    const found = plan.find(item => item.id === id);
    if (!found) return `- 依赖 ${id}：状态未知（宿主未提供该工作项状态）`;
    return `- 依赖 ${id}：状态 ${found.state}（${found.accepted === true ? '已验收' : '未验收'}）`;
  });
}

function actionSlotLines(manifest: ContextManifest): string[] {
  if (!manifest.action_slots.length) return ['- 受控动作槽：（无，本轮未签发动作）'];
  return manifest.action_slots.map(slot => `- 受控动作槽 effect_id=${slot.effect_id} action=${slot.action} target=${slot.target} payload_digest=${slot.payload_digest} args=${JSON.stringify(slot.args)} state=${slot.state}`);
}

function normalizeOutputPath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
}

function outputPathsOverlap(left: string, right: string): boolean {
  if (!left || !right) return false;
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

const slugifyPlanTitle = (value: string): string =>
  value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 120);

/** 宿主侧计划校验：结构、数量、稳定 ID、依赖引用（含已验收历史项）、无环与并行产出路径不重叠。 */
export function validatePlan(input: unknown, options: ValidatePlanOptions = {}): PlanValidation {
  const errors: string[] = [];
  const raw = (input ?? {}) as { workitems?: unknown; rationale?: unknown };
  const rationale = typeof raw.rationale === 'string' ? raw.rationale.trim() : '';
  if (!rationale) errors.push('rationale_required');
  const items: unknown[] = Array.isArray(raw.workitems) ? raw.workitems : [];
  if (!Array.isArray(raw.workitems)) errors.push('workitems_must_be_array');
  else if (!items.length) errors.push('workitems_empty');
  else if (items.length > MAX_PLAN_ITEMS) errors.push(`workitems_too_many:${items.length}>${MAX_PLAN_ITEMS}`);
  const planItems: PlanItem[] = items.map((entry, index) => {
    const item = (entry ?? {}) as Record<string, unknown>;
    const explicitId = typeof item.id === 'string' ? item.id.trim() : '';
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    const description = typeof item.description === 'string' ? item.description.trim() : '';
    const criteria = (Array.isArray(item.acceptance_criteria) ? item.acceptance_criteria : []).filter((c): c is string => typeof c === 'string').map(c => c.trim());
    const dependsOn = (Array.isArray(item.depends_on) ? item.depends_on : []).filter((d): d is string => typeof d === 'string').map(d => d.trim());
    if (!title) errors.push(`workitems[${index}].title_required`);
    if (!description) errors.push(`workitems[${index}].description_required`);
    if (!criteria.length || criteria.some(c => !c)) errors.push(`workitems[${index}].acceptance_criteria_required`);
    if (!Array.isArray(item.depends_on)) errors.push(`workitems[${index}].depends_on_must_be_array`);
    else if (dependsOn.some(d => !d)) errors.push(`workitems[${index}].depends_on_entry_invalid`);

    const planItem: PlanItem = {
      ...(explicitId ? { id: explicitId } : {}),
      title,
      description,
      acceptance_criteria: criteria,
      depends_on: dependsOn,
    };
    if (typeof item.preferred_member_id === 'string' && item.preferred_member_id.trim()) {
      planItem.preferred_member_id = item.preferred_member_id.trim();
    }
    if (Array.isArray(item.required_skills)) {
      const reqSkills = item.required_skills.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map(s => s.trim());
      if (reqSkills.length) planItem.required_skills = reqSkills;
    }
    if (item.assignment_mode === 'specialist' || item.assignment_mode === 'blank_slate' || item.assignment_mode === 'auto') {
      planItem.assignment_mode = item.assignment_mode;
    }
    if (Array.isArray(item.output_paths)) {
      const outPaths = item.output_paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map(p => p.trim());
      if (outPaths.length) planItem.output_paths = outPaths;
    }
    if (Array.isArray(item.contract_refs)) {
      const cRefs = item.contract_refs
        .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        .map(p => normalizeOutputPath(p))
        .filter(p => p.length > 0 && p.length <= 240 && !p.includes('..'));
      if (item.contract_refs.some(p => typeof p === 'string' && p.includes('..'))) {
        errors.push(`workitems[${index}].contract_refs_invalid`);
      }
      if (cRefs.length) planItem.contract_refs = cRefs.slice(0, 10);
    }
    if (typeof item.verify_command === 'string' && item.verify_command.trim()) {
      planItem.verify_command = item.verify_command.trim().slice(0, 500);
    }
    if (item.is_final_delivery === true) {
      planItem.is_final_delivery = true;
    }
    return planItem;
  });

  const byKey = new Map<string, PlanItem>();
  const seenTitles = new Set<string>();
  const refToKey = new Map<string, string>();
  for (const [idx, item] of planItems.entries()) {
    const key = item.id || slugifyPlanTitle(item.title) || `workitem-${idx + 1}`;
    if (item.id && byKey.has(item.id)) errors.push(`duplicate_id:${item.id}`);
    if (item.title) {
      if (seenTitles.has(item.title)) errors.push(`duplicate_title:${item.title}`);
      seenTitles.add(item.title);
      refToKey.set(item.title, key);
      const slugged = slugifyPlanTitle(item.title);
      if (slugged && !refToKey.has(slugged)) refToKey.set(slugged, key);
    }
    byKey.set(key, item);
    refToKey.set(key, key);
    if (item.id) refToKey.set(item.id, key);
  }

  const acceptedRefs = new Map<string, string>();
  for (const acc of options.acceptedWorkitems ?? []) {
    if (acc.id) acceptedRefs.set(acc.id, acc.id);
    if (acc.title) acceptedRefs.set(acc.title, acc.id);
  }

  const resolvedDepsByKey = new Map<string, string[]>();
  for (const [key, item] of byKey.entries()) {
    const resolved: string[] = [];
    for (const dep of item.depends_on) {
      if (dep === item.title || (item.id && dep === item.id) || refToKey.get(dep) === key) {
        errors.push(`self_dependency:${item.title || key}`);
      } else if (refToKey.has(dep)) {
        resolved.push(refToKey.get(dep)!);
      } else if (acceptedRefs.has(dep)) {
        resolved.push(acceptedRefs.get(dep)!);
      } else {
        errors.push(`unknown_dependency:${item.title || key}->${dep}`);
      }
    }
    resolvedDepsByKey.set(key, [...new Set(resolved)]);
  }

  const cycle = findCycleByKeys([...byKey.keys()], resolvedDepsByKey, byKey);
  if (cycle) errors.push(`dependency_cycle:${cycle.join('->')}`);

  if (!cycle) {
    const canReach = (start: string, target: string): boolean => {
      const visited = new Set<string>();
      const stack = [...(resolvedDepsByKey.get(start) ?? [])];
      while (stack.length) {
        const cur = stack.pop()!;
        if (cur === target) return true;
        if (visited.has(cur)) continue;
        visited.add(cur);
        for (const next of resolvedDepsByKey.get(cur) ?? []) stack.push(next);
      }
      return false;
    };
    const entries = [...byKey.entries()];
    for (let i = 0; i < entries.length; i++) {
      const [keyA, itemA] = entries[i]!;
      const pathsA = (itemA.output_paths ?? []).map(normalizeOutputPath).filter(Boolean);
      if (!pathsA.length) continue;
      for (let j = i + 1; j < entries.length; j++) {
        const [keyB, itemB] = entries[j]!;
        const pathsB = (itemB.output_paths ?? []).map(normalizeOutputPath).filter(Boolean);
        if (!pathsB.length) continue;
        if (canReach(keyA, keyB) || canReach(keyB, keyA)) continue;
        const hit = pathsA.find(pa => pathsB.some(pb => outputPathsOverlap(pa, pb)));
        if (hit) {
          errors.push(`overlapping_parallel_output_paths:${keyA}<->${keyB}:${hit}`);
        }
      }
    }
  }

  if (errors.length) return { ok: false, errors };
  const normalizedItems = planItems.map(item => ({
    ...item,
    depends_on: item.depends_on.map(dep => {
      if (refToKey.has(dep)) {
        const target = byKey.get(refToKey.get(dep)!);
        return target?.id ?? target?.title ?? dep;
      }
      return acceptedRefs.get(dep) ?? dep;
    }),
  }));
  return { ok: true, errors: [], plan: { workitems: normalizedItems, rationale } };
}

function findCycleByKeys(
  keys: readonly string[],
  depsByKey: ReadonlyMap<string, readonly string[]>,
  byKey: ReadonlyMap<string, PlanItem>,
): string[] | null {
  const done = new Set<string>(), stack: string[] = [], visiting = new Set<string>();
  const label = (k: string): string => byKey.get(k)?.title || k;
  const walk = (key: string): string[] | null => {
    if (done.has(key) || !byKey.has(key)) return null;
    if (visiting.has(key)) return [...stack.slice(stack.indexOf(key)).map(label), label(key)];
    visiting.add(key); stack.push(key);
    for (const dep of depsByKey.get(key) ?? []) { const found = walk(dep); if (found) return found; }
    visiting.delete(key); stack.pop(); done.add(key); return null;
  };
  for (const key of keys) { const found = walk(key); if (found) return found; }
  return null;
}

export function planEvidence(plan: ProposedPlan): string { return `plan:${digest(plan)}`; }

/** 越权调用由宿主直接拒绝，并交给调用方记录 role_tool_violation。 */
export function assertToolAllowed(host: RoleHost, tool: string): void {
  if (!(host.tools as readonly string[]).includes(tool)) throw new DomainError('role_tool_violation');
}
export function toolViolation(host: RoleHost, tool: string): { code: 'role_tool_violation'; role: RoleKind; tool: string; allowed: string } {
  return { code: 'role_tool_violation', role: host.role, tool, allowed: host.tools.join('+') };
}

export interface BudgetExhaustion { limit: 'max_turns' | 'max_tool_calls' | 'timeout'; value: number }
export interface BudgetGuard { used: { turns: number; tool_calls: number }; exhausted: BudgetExhaustion | null; beginTurn(): void; beginToolCall(): void }
export function createBudgetGuard(budget: RoleBudget): BudgetGuard {
  const used = { turns: 0, tool_calls: 0 }; let exhausted: BudgetExhaustion | null = null;
  const fail = (limit: BudgetExhaustion['limit'], value: number): never => { exhausted = { limit, value }; throw new DomainError('budget_exhausted'); };
  return {
    used,
    get exhausted() { return exhausted; },
    beginTurn() { used.turns += 1; if (budget.maxTurns > 0 && used.turns > budget.maxTurns) fail('max_turns', budget.maxTurns); },
    beginToolCall() { used.tool_calls += 1; if (budget.maxToolCalls > 0 && used.tool_calls > budget.maxToolCalls) fail('max_tool_calls', budget.maxToolCalls); },
  };
}

function buildProjectContextSection(ctx: ManifestProjectContext): string {
  const lines = ['# 项目背景与工作区资产', `- 当前系统真实日期：${new Date().toISOString().slice(0, 10)}`];
  if (ctx.description?.trim()) {
    lines.push(`- 项目需求描述：\n${ctx.description.trim()}`);
  }
  if (ctx.vfs_revision !== undefined) {
    lines.push(`- 沙箱 VFS 基线版本：rev-${ctx.vfs_revision}`);
  }
  if (ctx.input_files?.length) {
    lines.push(`- 已挂载初始附件（共 ${ctx.input_files.length} 个，位于工作目录 inputs/ 下）：`);
    for (const f of ctx.input_files) {
      lines.push(`  - \`${f.rel_path}\`（${f.bytes} bytes）`);
    }
  } else {
    lines.push('- 已挂载初始附件：（无上传附件，可查看 PROJECT_BRIEF.md）');
  }
  if (ctx.reflection_source_attempt_id) {
    lines.push(`- 待复盘源执行尝试 ID：${ctx.reflection_source_attempt_id}`);
    if (ctx.reflection_review_reason) lines.push(`- Leader 验收评语：${ctx.reflection_review_reason}`);
  }
  if (ctx.failure_telemetry) {
    const ft = ctx.failure_telemetry;
    lines.push(`- 待复盘失败执行尝试 ID：${ft.failed_attempt_id}（最终状态：${ft.failure_phase}，当前重试次数：${ft.retry_count ?? 0}/${ft.max_retries ?? 3}）`);
    if (ft.budget_exhausted) {
      lines.push(
        `- 触发预算硬上限：limit=${ft.budget_exhausted.limit}（上限=${ft.budget_exhausted.value}，已用 turns=${ft.budget_exhausted.used?.turns ?? '?'}, tool_calls=${ft.budget_exhausted.used?.tool_calls ?? '?'}）`,
      );
    }
    if (ft.error_message) {
      lines.push(`- 终端报错信息：${ft.error_message}`);
    }
    if (ft.draft_files?.length) {
      lines.push(`- 沙箱写层已落盘的中间文件（共 ${ft.draft_files.length} 个）：${ft.draft_files.map(p => `\`${p}\``).join('、')}`);
    } else {
      lines.push('- 沙箱写层中间文件：（尚未在工作目录写入任何新增/修改文件）');
    }
    if (ft.recent_tools?.length) {
      lines.push('- 失败前最近工具调用记录：');
      for (const t of ft.recent_tools) {
        lines.push(`  - \`${t.tool}\` -> ${t.outcome}${t.summary ? `：${t.summary.replace(/\s+/g, ' ').slice(0, 160)}` : ''}`);
      }
    }
  }
  if (ctx.last_failure_summary || ctx.leader_retry_guidance || ctx.carry_over_attempt_id || ctx.last_review_feedback || ctx.leader_directive || ctx.reopen_mode) {
    lines.push('');
    lines.push('## 同会话接力与 Leader 改进指导（重要）');
    if (ctx.carry_over_attempt_id) {
      lines.push(`- 工作区草稿继承：当前工作目录已保留上一轮尝试 \`${ctx.carry_over_attempt_id}\` 的文件${ctx.carry_over_files?.length ? `（${ctx.carry_over_files.map(p => `\`${p}\``).join('、')}）` : ''}，请直接在现有成果上增补修订，禁止从零重抓！`);
    }
    if (ctx.reopen_mode === 'review_rework' && ctx.last_review_feedback) {
      lines.push(`- 【Leader 验收打回改进意见】：\n${ctx.last_review_feedback}`);
    }
    if (ctx.leader_directive) {
      lines.push(`- 【Leader 定向补充指令】：\n${ctx.leader_directive}`);
    }
    if (ctx.reopen_mode === 'broadcast_self_check') {
      const targetBc = (ctx.team_broadcasts ?? []).find(b => b.id === ctx.self_check_broadcast_id) ?? ctx.team_broadcasts?.at(-1);
      if (targetBc) {
        lines.push(`- 【全局微调自检通知】：${targetBc.notice}（请核查你已提交的产物是否符合该微调要求：若已满足或不受影响，无需重写文件，直接调用 submit_deliverable 确认结案；若需局部调整，最小化修改后重新提交。）`);
      }
    }
    if (ctx.last_failure_summary) {
      lines.push(`- 上一轮失败复盘总结：${ctx.last_failure_summary}`);
    }
    if (ctx.leader_retry_guidance) {
      lines.push(`- Leader 本轮执行指导：${ctx.leader_retry_guidance}`);
    }
  }
  if (ctx.team_broadcasts?.length) {
    lines.push('');
    lines.push('## 团队全局需求微调通知（全员遵循）');
    for (const bc of ctx.team_broadcasts.slice(-5)) {
      lines.push(`- [${bc.id}] ${bc.notice}${bc.scope_summary ? `（范围：${bc.scope_summary}）` : ''}`);
    }
  }
  if (ctx.leader_dialogue?.length) {
    lines.push('');
    lines.push('## 与用户的历史对话（按时间顺序）');
    for (const turn of ctx.leader_dialogue.slice(-16)) {
      const speaker = turn.role === 'user' ? '用户' : 'Leader（你）';
      lines.push(`- **${speaker}**：${turn.text.replace(/\s+/g, ' ').slice(0, 1200)}`);
    }
  }
  if (ctx.dream_digest && typeof ctx.dream_digest === 'object') {
    lines.push('');
    lines.push('## 团队做梦整编摘要（组织摩擦与演进账单）');
    lines.push('```json');
    lines.push(JSON.stringify(ctx.dream_digest, null, 2).slice(0, 12000));
    lines.push('```');
  }
  return lines.join('\n');
}

function buildCollaborationScopeSection(
  ctx: ManifestProjectContext | undefined,
  workMeta: ContextManifest['workitem']['meta'] | undefined,
  role: RoleKind,
): string | null {
  const contractRefs = workMeta?.contract_refs ?? [];
  const verifyCmd = workMeta?.verify_command?.trim() ?? '';
  const activeContracts = ctx?.active_contracts ?? [];
  const playbook = ctx?.team_playbook?.trim() ?? '';
  const sharedAssets = ctx?.team_shared_assets ?? [];

  if (!contractRefs.length && !verifyCmd && !activeContracts.length && !playbook && !sharedAssets.length) {
    return null;
  }

  const lines = [
    '# 协作作用域与内外边界（优先级：当前项目活契约 > 团队通用公约 > 个人 SKILL.md）',
    '- **前后台分离公理**：内部契约、台账与校验脚本仅用于后台协同校验；直接面向人类用户的最终交付物必须聚焦于回答用户核心问题与深入分析实质内容（**除非用户明确要求，严禁把后台口径定义、对齐规则或免责声明搬进对外正文充当章节，也严禁把最终完整成果缩写成简短摘要发布**），并彻底剥离一切内部编号代号、归因分档黑话与自检过程账。',
    '- **词法作用域公理**：个人 `SKILL.md` 与 `Team Playbook` 仅提供后台工程与分析方法（How-to），绝不能把过往项目的文体结构、字段命名、分档词表或防御性套话强加到当前项目上。',
  ];

  if (role === 'workitem_execution') {
    if (contractRefs.length > 0 || verifyCmd) {
      lines.push('', '## 1. 当前项目活契约（最高优先级 · 必须严格对齐）');
      if (contractRefs.length > 0) {
        lines.push(`- 声明契约文件：${contractRefs.map(r => `\`${r}\``).join('、')}`);
      }
      if (verifyCmd) {
        lines.push(`- 左移自检门禁命令（调用 submit_deliverable 时宿主自动执行，退出码为 0 方可通过）：\`${verifyCmd}\``);
      }
      for (const c of activeContracts) {
        lines.push(`- 契约内容预览 \`${c.path}\`${c.truncated ? '（已截断，请用 read 查看完整文件）' : ''}：\n${c.excerpt}`);
      }
    }
  }

  if (playbook) {
    const entries = playbook.split(/\n?§\n?/).map(s => s.trim()).filter(Boolean).join('\n- ');
    lines.push('', '## 2. 团队内部协作公约（仅约束内部执行对齐，严禁覆盖具体项目的自然表达体裁）', `- ${entries}`);
  }
  if (sharedAssets.length > 0) {
    lines.push(`- 团队共享模板/脚本（已物化在沙箱 \`team-assets/\` 下）：${sharedAssets.map(p => `\`team-assets/${p}\``).join('、')}`);
  }
  return lines.join('\n');
}

function buildTeamPersonasSection(ctx: ManifestProjectContext): string | null {
  if (!ctx.team_personas?.length) return null;
  const workers = ctx.team_personas.filter(p => p.role === 'member');
  const lines = [
    '# 团队成员画像与技能清单（供拆分任务与匹配指派）',
    `- 团队共 ${workers.length} 名 Worker（含专长成员与零经验白板成员）：`,
  ];
  for (const w of workers) {
    const badge = w.is_blank_slate ? '白板 Worker（零经验，可直接指派）' : `专长 Worker [${w.specialty_tags.join(', ') || '已进化'}]`;
    lines.push(`- 成员 \`${w.member_id}\`（${w.display_name}）｜${badge}`);
    if (w.bio) lines.push(`  - 擅长摘要：${w.bio}`);
    if (w.skills.length) {
      lines.push(`  - 已掌握 Skills：${w.skills.map(s => `${s.slug}（${s.description}，调用 ${s.use_count} 次）`).join('；')}`);
    }
  }
  return lines.join('\n');
}

function buildPersonaSnapshotSection(persona: ManifestPersonaSnapshot): string {
  const limit = 2200;
  const used = persona.bounded_memory.length;
  const pct = Math.min(100, Math.round((used / limit) * 100));
  const memEntries = persona.bounded_memory.trim()
    ? persona.bounded_memory.split(/\n?§\n?/).map(s => s.trim()).filter(Boolean).join(' § ')
    : '（暂无跨项目记忆条目）';
  const skillLines = persona.skills_catalog.length
    ? persona.skills_catalog.map(
        s => `- \`${s.slug}\` [${s.category}]：${s.description}${s.supporting_file_paths.length ? `（附属文件: ${s.supporting_file_paths.join(', ')}）` : ''}`,
      )
    : ['- 当前为白板 Worker（尚无沉淀技能）；交付经验收后将自动进入自进化反思阶段提炼 SKILL.md。'];

  return [
    '# 你的画像与 Hermes 技能库',
    `- 名称：${persona.display_name}（${persona.is_blank_slate ? '白板 Worker' : '已进化专长 Worker'}）`,
    ...(persona.bio ? [`- 擅长领域：${persona.bio}`] : []),
    ...(persona.specialty_tags.length ? [`- 标签：${persona.specialty_tags.join(', ')}`] : []),
    `══════════════════════════════════════════════`,
    `MEMORY (your personal notes) [${pct}% — ${used}/${limit} chars]`,
    `══════════════════════════════════════════════`,
    memEntries,
    '',
    `## Level-0 技能目录（共 ${persona.skills_catalog.length} 项，按需调用 skill_view 展开）`,
    ...skillLines,
  ].join('\n');
}

/** 结构化上下文装配：固定分节 + token 预算裁剪（邮箱 → 历史 → 非当前工作项），裁剪不静默。 */
export function buildRoleHost(manifest: ContextManifest, options: RoleHostOptions = {}): RoleHost {
  const role = resolveRole(manifest, options);
  const sandbox = isSandboxEnabled(manifest);
  const hermes = isHermesPersonaEnabled(manifest);
  const tools = resolveTools(manifest, role, sandbox, hermes);
  const budget = readBudget(manifest, role, sandbox);
  const defaultTokenBudget = sandbox || hermes ? Math.max(12000, TOKEN_BUDGET_DEFAULTS[role]) : TOKEN_BUDGET_DEFAULTS[role];
  const tokenBudget = options.token_budget && options.token_budget > 0 ? options.token_budget : defaultTokenBudget;
  const estimate = options.estimate_tokens ?? estimatePromptTokens;
  const plan: readonly PlanWorkItemView[] =
    options.plan ??
    (manifest.project_context?.current_workitems?.map(w => ({
      id: w.id,
      title: w.title,
      state: w.state,
      dependencies: w.dependencies,
      accepted: w.accepted,
    })) ?? []);
  const mailboxLimit = Math.max(1, options.mailbox_limit ?? DEFAULT_MAILBOX_LIMIT);
  const mailbox = [
    ...(role === 'workitem_execution' || role === 'worker_reflection' || role === 'worker_failure_reflection'
      ? []
      : manifest.mailbox_inputs),
  ].sort(bySeq);
  const mailboxTotal = mailbox.length;
  let mailboxKept = mailbox.slice(Math.max(0, mailbox.length - mailboxLimit));
  let mailboxDropped = mailboxTotal - mailboxKept.length;
  let historyKept = [...(options.history ?? [])];
  let historyDropped = 0;
  const others = plan.filter(item => item.id !== manifest.workitem.id);
  let othersKept = [...others];
  let othersDropped = 0;

  const directive = sandbox ? SANDBOX_ROLE_DIRECTIVE[role] : ROLE_DIRECTIVE[role];
  const toolLanguage = tools.join(' / ');

  const projectText = ['# 项目',
    `- 项目：${manifest.project_id}`,
    `- 租户：${manifest.tenant_id}`,
    `- 计划摘要：${manifest.plan_digest}`,
    `- 工作项修订：${manifest.work_revision}`,
    `- 策略版本：${manifest.policy_version}（全局 epoch ${manifest.global_epoch} / 项目 epoch ${manifest.project_epoch}）`,
  ].join('\n');
  const roleText = ['# 你的角色', `- 角色：${role}（${ROLE_TITLE[role]}）`, `- 成员：${manifest.member_id}`, `- 允许的工具：${tools.join('、')}`, `- ${directive}`].join('\n');

  const details = options.workitem_details ?? {
    ...(manifest.project_context?.workitem_description ?? manifest.workitem.meta?.description
      ? { description: manifest.project_context?.workitem_description ?? manifest.workitem.meta?.description }
      : {}),
    ...(manifest.project_context?.acceptance_criteria ?? manifest.workitem.meta?.acceptance_criteria
      ? { acceptance_criteria: manifest.project_context?.acceptance_criteria ?? manifest.workitem.meta?.acceptance_criteria }
      : {}),
  };
  const criteria = details.acceptance_criteria ?? [];
  const workitemText = ['# 当前工作项',
    `- 工作项 ID：${manifest.workitem.id}`,
    `- 标题：${manifest.workitem.title}`,
    `- 描述：${details.description?.trim() || EMPTY}`,
    `- 状态：${manifest.workitem.state}`,
    `- 修订：${manifest.workitem.revision}`,
    `- 依赖状态：`,
    ...dependencyLines(manifest, plan),
    `- 验收标准：`,
    ...(criteria.length ? criteria.map((c, index) => `  ${index + 1}. ${c}`) : [`  1. ${EMPTY}`]),
    `- 已记录证据：${manifest.workitem.evidence.length ? manifest.workitem.evidence.join('；') : '（无）'}`,
    `- 受控动作槽：`,
    ...actionSlotLines(manifest),
  ].join('\n');
  const mailboxText = (): string => {
    const lines = ['# 邮箱', `- 共 ${mailboxTotal} 条，按时间正序显示最近 ${mailboxKept.length} 条${mailboxDropped > 0 ? `（已裁剪最早 ${mailboxDropped} 条）` : ''}`];
    if (!mailboxKept.length) lines.push(mailboxTotal ? '- （邮箱输入已按 token 预算全部裁剪）' : '- （无邮箱输入）');
    for (const entry of mailboxKept) lines.push(`- [seq=${entry.seq}] ${entry.text}`);
    return lines.join('\n');
  };
  const historyText = (): string => {
    const lines = ['# 历史', `- 共 ${options.history?.length ?? 0} 条${historyDropped > 0 ? `（已裁剪最早 ${historyDropped} 条）` : ''}`];
    if (!historyKept.length) lines.push(!(options.history?.length) ? '- （无历史）' : '- （历史已按 token 预算全部裁剪）');
    for (const entry of historyKept) lines.push(`- ${entry}`);
    return lines.join('\n');
  };
  const othersText = (): string => {
    const lines = ['# 其他工作项', `- 共 ${others.length} 项，显示 ${othersKept.length} 项${othersDropped > 0 ? `（已裁剪 ${othersDropped} 项）` : ''}`];
    if (!othersKept.length) lines.push(others.length ? '- （其他工作项已按 token 预算全部裁剪）' : '- （无其他工作项）');
    for (const item of othersKept) lines.push(`- ${item.id}｜${item.title}｜状态 ${item.state}｜${item.accepted === true ? '已验收' : '未验收'}`);
    return lines.join('\n');
  };
  const rulesText = ['# 规则',
    `- 工具白名单：${toolLanguage}（仅此白名单，宿主没有签发其它工具）。`,
    `- 禁止事项：${FORBIDDEN[role]}`,
    `- 计划校验：workitems 1–${MAX_PLAN_ITEMS} 项，depends_on 只能引用同一计划内的其它工作项标题且不得成环；校验失败会返回结构化错误，最多修正一次。`,
    '- 输出语言：中文（仅限内部调度简述；交付物文件与对外报告语言严格服从项目需求，英文任务须全英文撰写）；只描述宿主可执行的下一步，不复述本提示。',
  ].join('\n');

  const extraFixed: [string, string][] = [];
  if (manifest.project_context) {
    extraFixed.push(['project_context', buildProjectContextSection(manifest.project_context)]);
    const scopeSection = buildCollaborationScopeSection(manifest.project_context, manifest.workitem.meta, role);
    if (scopeSection) extraFixed.push(['collaboration_scope', scopeSection]);
    if (role === 'leader_decision') {
      const teamSection = buildTeamPersonasSection(manifest.project_context);
      if (teamSection) extraFixed.push(['team_personas', teamSection]);
    }
  } else {
    const scopeSection = buildCollaborationScopeSection(undefined, manifest.workitem.meta, role);
    if (scopeSection) extraFixed.push(['collaboration_scope', scopeSection]);
  }
  if (
    manifest.persona_snapshot &&
    (role === 'workitem_execution' || role === 'leader_delivery' || role === 'worker_reflection' || role === 'worker_failure_reflection')
  ) {
    extraFixed.push(['persona', buildPersonaSnapshotSection(manifest.persona_snapshot)]);
  }

  const assemble = (): { text: string; sections: string[] } => {
    const entries: [string, string][] = [
      ['project', projectText],
      ['role', roleText],
      ...extraFixed,
      ['workitem', workitemText],
      ...(role === 'workitem_execution' || role === 'worker_reflection' || role === 'worker_failure_reflection'
        ? []
        : ([['mailbox', mailboxText()]] as [string, string][])),
      ['history', historyText()],
      ['other_workitems', othersText()],
      ['rules', rulesText],
    ];
    return { text: entries.map(([, text]) => text).join('\n\n'), sections: entries.map(([key]) => key) };
  };
  let assembled = assemble();
  // 裁剪顺序固定：邮箱（最早）→ 历史（最早）→ 非当前工作项（末尾）。固定分节不裁剪。
  while (estimate(assembled.text) > tokenBudget) {
    if (mailboxKept.length) { mailboxKept = mailboxKept.slice(1); mailboxDropped += 1; assembled = assemble(); continue; }
    if (historyKept.length) { historyKept = historyKept.slice(1); historyDropped += 1; assembled = assemble(); continue; }
    if (othersKept.length) { othersKept = othersKept.slice(0, -1); othersDropped += 1; assembled = assemble(); continue; }
    break;
  }
  const dropped = { mailbox: mailboxDropped, history: historyDropped, other_workitems: othersDropped };
  const truncated = dropped.mailbox + dropped.history + dropped.other_workitems > 0;
  const estimatedTokens = estimate(assembled.text);
  const context: ContextReport = { truncated, estimated_tokens: estimatedTokens, token_budget: tokenBudget, dropped, mailbox: { total: mailboxTotal, included: mailboxKept.length }, sections: assembled.sections };
  const labels: Record<string, string> = {
    role,
    tools: tools.join('+'),
    context_truncated: truncated ? 'true' : 'false',
    context_tokens: String(estimatedTokens),
    context_token_budget: String(tokenBudget),
    max_turns: budget.maxTurns > 0 ? String(budget.maxTurns) : 'unlimited',
    max_tool_calls: budget.maxToolCalls > 0 ? String(budget.maxToolCalls) : 'unlimited',
    timeout_ms: String(budget.timeoutMs),
  };
  requireRule(estimatedTokens > 0 && assembled.text.startsWith('# 项目'), 'role_host_prompt_invalid');
  return { role, systemPrompt: assembled.text, tools, budget, labels, context, sandboxEnabled: sandbox, hermesEnabled: hermes };
}
