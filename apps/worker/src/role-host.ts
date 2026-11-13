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
  | 'worker_merge_absorption'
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
  | 'academic_search'
  | 'deep_read'
  | 'inspect_team_profiles'
  | 'inspect_member_dossier'
  | 'submit_deliverable'
  | 'submit_failure_report'
  | 'publish_project_delivery'
  | 'skills_list'
  | 'skill_view'
  | 'skill_manage'
  | 'notes_search'
  | 'note_manage'
  | 'memory_manage'
  | 'update_persona_summary'
  | 'view_team_skill'
  | 'view_member_notes'
  | 'manage_team_roster'
  | 'manage_team_playbook'
  | 'harmonize_member_skill'
  | 'prune_team_skill'
  | 'consolidate_fork_member'
  | 'complete_team_dream';

/** 默认受控工具矩阵（向后兼容所有既有契约与测试）。 */
export const ROLE_TOOL_MATRIX: Readonly<Record<RoleKind, readonly RoleToolName[]>> = {
  leader_decision: ['propose_plan'],
  workitem_execution: ['propose_operation'],
  direct_execution: ['propose_plan', 'propose_operation'],
  worker_reflection: ['skills_list', 'skill_view', 'skill_manage', 'notes_search', 'note_manage', 'memory_manage', 'update_persona_summary'],
  worker_failure_reflection: ['notes_search', 'note_manage', 'memory_manage', 'submit_failure_report'],
  worker_merge_absorption: ['skills_list', 'skill_view', 'skill_manage', 'notes_search', 'note_manage', 'memory_manage', 'update_persona_summary'],
  leader_delivery: ['read', 'ls', 'find', 'publish_project_delivery'],
  team_dream: [
    'inspect_member_dossier',
    'view_team_skill',
    'view_member_notes',
    'manage_team_roster',
    'manage_team_playbook',
    'harmonize_member_skill',
    'prune_team_skill',
    'complete_team_dream',
  ],
};

/** 沙箱 + Hermes 自进化模式下的角色工具矩阵。 */
export const SANDBOX_ROLE_TOOL_MATRIX: Readonly<Record<RoleKind, readonly RoleToolName[]>> = {
  leader_decision: [
    'read',
    'ls',
    'find',
    'grep',
    'anysearch',
    'academic_search',
    'inspect_team_profiles',
    'inspect_member_dossier',
    'reply_user',
    'manage_failed_workitem',
    'propose_plan',
    'keep_current_plan',
  ],
  workitem_execution: [
    'read',
    'write',
    'edit',
    'bash',
    'ls',
    'find',
    'grep',
    'anysearch',
    'academic_search',
    'deep_read',
    'skills_list',
    'skill_view',
    'skill_manage',
    'notes_search',
    'note_manage',
    'memory_manage',
    'submit_deliverable',
    'propose_operation',
  ],
  direct_execution: ['read', 'write', 'edit', 'bash', 'ls', 'find', 'grep', 'anysearch', 'academic_search', 'deep_read', 'propose_plan', 'propose_operation'],
  worker_reflection: ['read', 'ls', 'skills_list', 'skill_view', 'skill_manage', 'notes_search', 'note_manage', 'memory_manage', 'update_persona_summary'],
  worker_failure_reflection: ['read', 'ls', 'find', 'grep', 'skills_list', 'notes_search', 'note_manage', 'memory_manage', 'submit_failure_report'],
  worker_merge_absorption: ['read', 'ls', 'find', 'grep', 'skills_list', 'skill_view', 'skill_manage', 'notes_search', 'note_manage', 'memory_manage', 'update_persona_summary'],
  leader_delivery: ['read', 'write', 'edit', 'ls', 'find', 'grep', 'anysearch', 'academic_search', 'deep_read', 'skills_list', 'skill_view', 'notes_search', 'publish_project_delivery'],
  team_dream: [
    'inspect_member_dossier',
    'view_team_skill',
    'view_member_notes',
    'manage_team_roster',
    'manage_team_playbook',
    'harmonize_member_skill',
    'prune_team_skill',
    'complete_team_dream',
  ],
};

/** `maxTurns`/`maxToolCalls` 为 0 = 不限制（Pi 默认）；`timeoutMs` 是「静默」窗口；`wallClockMs` 是单 attempt 硬墙钟上限（0 = 关闭）。 */
export interface RoleBudget { maxTurns: number; maxToolCalls: number; timeoutMs: number; wallClockMs: number }
export const ROLE_BUDGET_DEFAULTS: Readonly<Record<RoleKind, RoleBudget>> = {
  leader_decision: { maxTurns: 12, maxToolCalls: 4, timeoutMs: 180000, wallClockMs: 15 * 60_000 },
  workitem_execution: { maxTurns: 8, maxToolCalls: 16, timeoutMs: 120000, wallClockMs: 40 * 60_000 },
  direct_execution: { maxTurns: 12, maxToolCalls: 24, timeoutMs: 240000, wallClockMs: 40 * 60_000 },
  worker_reflection: { maxTurns: 10, maxToolCalls: 16, timeoutMs: 120000, wallClockMs: 10 * 60_000 },
  worker_failure_reflection: { maxTurns: 8, maxToolCalls: 12, timeoutMs: 120000, wallClockMs: 10 * 60_000 },
  worker_merge_absorption: { maxTurns: 20, maxToolCalls: 40, timeoutMs: 180000, wallClockMs: 10 * 60_000 },
  leader_delivery: { maxTurns: 12, maxToolCalls: 20, timeoutMs: 180000, wallClockMs: 15 * 60_000 },
  team_dream: { maxTurns: 30, maxToolCalls: 60, timeoutMs: 600000, wallClockMs: 10 * 60_000 },
};

const envWallClockMs = (envKey: string, fallbackMs: number): number => {
  const raw = process.env[envKey];
  if (raw === undefined || raw.trim() === '') return fallbackMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallbackMs;
};

/**
 * 沙箱档（真 Pi 会话）不再给轮次/工具调用设上限，改为三维度工程护栏：
 *   1) `timeoutMs` = 静默窗口（10 分钟无引擎事件判卡死）；
 *   2) `wallClockMs` = 单 attempt 硬墙钟上限（workitem 40m / leader 15m / reflection·merge·dream 10m）；
 *   3) 运行时软提醒（75% 墙钟）+ 综合死循环哨兵（同参数 + 同类无进展）。
 */
const SANDBOX_BUDGET_DEFAULTS: Readonly<Record<RoleKind, RoleBudget>> = {
  leader_decision: { maxTurns: 0, maxToolCalls: 0, timeoutMs: 600000, wallClockMs: 15 * 60_000 },
  workitem_execution: { maxTurns: 0, maxToolCalls: 0, timeoutMs: 600000, wallClockMs: 40 * 60_000 },
  direct_execution: { maxTurns: 0, maxToolCalls: 0, timeoutMs: 600000, wallClockMs: 40 * 60_000 },
  worker_reflection: { maxTurns: 0, maxToolCalls: 0, timeoutMs: 600000, wallClockMs: 10 * 60_000 },
  worker_failure_reflection: { maxTurns: 0, maxToolCalls: 0, timeoutMs: 600000, wallClockMs: 10 * 60_000 },
  worker_merge_absorption: { maxTurns: 0, maxToolCalls: 0, timeoutMs: 600000, wallClockMs: 10 * 60_000 },
  leader_delivery: { maxTurns: 0, maxToolCalls: 0, timeoutMs: 600000, wallClockMs: 15 * 60_000 },
  team_dream: { maxTurns: 30, maxToolCalls: 60, timeoutMs: 600000, wallClockMs: 10 * 60_000 },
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
  worker_merge_absorption: 12000,
  leader_delivery: 10000,
  team_dream: 24000,
};

export interface PlanItem {
  id?: string;
  title: string;
  description: string;
  acceptance_criteria: string[];
  depends_on: string[];
  role_expectation?: string;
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
          role_expectation: Type.Optional(
            Type.String({
              description: '可选但推荐：一句话说明你希望承担本工作项的成员扮演什么角色、发挥或补强什么能力边界（将透传给该 Worker 执行与反思阶段）',
            }),
          ),
          preferred_member_id: Type.Optional(
            Type.String({
              description: '可选：要指派的已有专才成员 ID；若需按需雇佣全新白板成员，请留空并设 assignment_mode="blank_slate"',
            }),
          ),
          required_skills: Type.Optional(Type.Array(Type.String({ description: '可选：建议具备的技能标签或领域' }))),
          assignment_mode: Type.Optional(
            Type.Union([Type.Literal('specialist'), Type.Literal('blank_slate'), Type.Literal('auto')], {
              description: '可选："specialist" 指派已有专才；"blank_slate" 按需新雇一名独立白板成员（不设人数上限）；"auto" 自动匹配已有专才，未命中时按需新雇白板',
            }),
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
  worker_reflection: '执行成员（交付后复盘）',
  worker_failure_reflection: '执行成员（运行失败根因复盘与交接总结）',
  worker_merge_absorption: '执行成员（合岗交接与能力晋升）',
  leader_delivery: '项目 leader（最终交付报告汇总）',
  team_dream: '项目 leader（结项后团队整编）',
};

const ROLE_DIRECTIVE: Readonly<Record<RoleKind, string>> = {
  leader_decision: '本轮只做规划决策：读取当前工作项与邮箱，必须调用 propose_plan 提交结构化计划；禁止 propose_operation。',
  workitem_execution: '只执行当前工作项：必须通过 propose_operation 提交宿主已签发的动作槽；禁止 propose_plan。',
  direct_execution: '本轮亲自执行：可调用 propose_operation；若需要重新规划，必须显式调用 propose_plan 并说明理由。',
  worker_reflection: [
    '本轮为任务验收交付后的轻量复盘：可对照 Leader 此前下发的 `role_expectation`（角色期望）与本次实际执行经历，**完全按个人真实判断决定是否保留经验**；如本次只是常规执行、没有新的可复用心得，直接简短收口结束即可，无需硬写任何内容。',
    '若你自发觉得本次沉淀出了值得今后复用的手艺、范式或具体经历速记，可按知识形态自然选用以下载体：',
    '1. **可复用手艺与稳定分析范式（`skill_manage`）**：以**类级伞形技能（Class-Level Umbrella）**沉淀跨项目可迁移的工作流、分析范式与脚手架（避免把单次题目经历拆成零碎技能）。保持主 `SKILL.md` 聚焦核心骨架与通用判断，避免按单题逐次堆砌变体大节；具体专题深度细节、变体案例、结构模板或可复用脚本通过 `write_file` 放入该技能下的 `references/<topic>.md`、`templates/` 或 `scripts/` 按需加载。优先顺序：① 优先 `patch` 改进本轮加载过（`skill_view`）的技能；② 其次 `patch` 扩展已有的同类伞形技能；③ 确属你技能库尚未覆盖的新工作大类时，再 `create` 新的类级技能。支持单次传入 `operations` 数组原子批量完成关联改动；修改已有技能前先用 `skill_view` 阅读当前原文。',
    '2. **具体经历速记、数据源门道与踩坑备忘（`note_manage`）**：特定案例/机构的实战经历、数据源 URL 形态、网站反爬/403 参数或具体工具踩坑可记入工作笔记（请用一句自解释的 `topic` 命名，它会常驻在你的工作笔记目录中），下次遇到相关场景时可直接按短 ID（`notes_search({ note_id })`）或关键词查阅原文。',
    '3. **跨所有任务的极简通用原则（`memory_manage`）**：仅存放适用于几乎所有任务的极简个人原则（受 2,200 字符上限约束）。',
    '4. **对外专业画像（`update_persona_summary`）**：仅当你已有至少一项活跃技能且觉得需要向团队清晰说明自己擅长方向时，再按需更新 `bio` 与 `specialty_tags`（如实描述专业专长即可）。',
    '【内容边界】不把一次性环境/网络故障、负向工具禁令、未经验证的失败尝试、单次项目的局部命名/编号前缀或未获要求的保守免责教条写进 `SKILL.md`。',
  ].join('\n  '),
  worker_failure_reflection: '本轮执行运行失败复盘：结合系统注入的失败遥测与沙箱中间文件，诊断真实失败根因、梳理已完成的中间进展与可继承文件，必要时调用 note_manage 或 memory_manage 写入精炼避坑笔记，最后必须调用 submit_failure_report 向 Leader 提交结构化失败复盘报告。【交付一致性铁律】恢复指导严禁诱导下一轮将“完整成果写文件、对外 publish_project_delivery 另写短摘要”拆成两份——终局发布必须通过 report_file 原样发布已落盘校验的完整成果文件全文。',
  worker_merge_absorption: [
    '本轮为「合岗交接与能力精炼」：团队已将待交接同事在过去真实项目中沉淀的技能（含 `SKILL.md` 及 `references/`、`scripts/`、`templates/`）与工作笔记完整物化在只读交接目录 `handover/` 中（`handover/LEADER_EXPECTATION.md` 为 Leader 对你未来长期角色的定位，`handover/sources/<同事>/` 为各位同事的完整档案、技能与笔记）。',
    '请严格贯彻**「择优吸收、主干优先、果断做减法」**原则完成整理：',
    '1. **通读角色定位与双方资产**：用 `ls` / `read` / `find` / `grep` 查阅 `handover/LEADER_EXPECTATION.md` 与 `handover/sources/`，并用 `skills_list` / `skill_view` 对照你自己的核心技能与笔记。',
    '2. **无全盘继承义务，只取真正有益精华**：你**没有任何义务**把退役同事的全部技能或笔记照单全收！以你未来清晰的单一长期角色为标尺：只吸纳真正弥补你盲区、经过实战检验且可跨项目复用的方法论、避坑点或脚本模板；与你已有能力重叠、局限于单一旧题或低价值的冗余内容**直接舍弃**。',
    '3. **主干优先，严控平行技能拼盘**：优先通过 `skill_manage` 的 `patch` / `write_file` 将吸收的精华有机融入你已有核心技能的 `SKILL.md` 主干或下沉至 `references/`/`scripts/`/`templates/`（单份 `SKILL.md` 建议保持精炼在 10,000 字符软水位以内，避免把多份长文直接拼接成臃肿巨无霸）；只有当某套经验在方法论与场景上与你现有技能完全正交且长期高频复用时，才谨慎 `create` 新技能，切忌为每位退役同事机械新建一份平行技能。精选高价值笔记存入 `note_manage`，并用 `update_persona_summary` 写一个聚焦清晰的长期 `bio` 与 `specialty_tags`（避免写成“兼管A/B/C/D”的大杂烩）。',
    '【严禁自创铁律】你保留、融合或新建的全部技能正文、附属文件与笔记，**必须严格来源于你自己原有的知识库与 `handover/sources/` 中同事在真实工作中沉淀的已有内容**，严禁脱离已有材料凭空编造新方法论、虚构案例、伪造数据或自创脚本。完成整理后简短汇报本次吸收了哪些精华以及主动舍弃了哪些冗余即可（交接成功后宿主会自动为你升级并归档源同事席位）。',
  ].join('\n  '),
  leader_delivery: '本轮执行面向最终用户的成果主编交付：阅读 PROJECT_BRIEF.md、inputs/ 与 deliverables/ 下的已验收成果，按项目体裁合成为人类用户直接可读的完整成果文件并调用 publish_project_delivery（优先通过 report_file 指向工作区落盘的完整 Markdown 成品，严禁缩写成简短摘要，严禁泄漏内部台账代号、机检过程账或系统调试参数）。',
  team_dream: [
    '本轮执行「团队整编（Team Dream）」：请先查看摘要中的 `dream_mode`（`project_dream` = 单轮结项复盘与当轮人员观察；`global_org_dream` = 全局组织图谱盘点）、《项目健康报告》与全队常驻/储备专才快照（注意：`project_skill_evolutions` 为项目交付后的异步反思产出）。',
    '【中立自主原则】团队规模**没有人数硬上限**，系统不追求盲目精简或减员——如果当前人员分工清晰、技能与协作健康，**保持现状（0 合并、0 改动）并直接调用 `complete_team_dream(team_adjustment_needed=false)` 轻量收口是完全正常且合理的选择**。',
    '【可采取的组织行动】在充分审视现状后，你可自主决定是否使用以下手段：',
    '  ① **储备池分流（`manage_team_roster(action="move_to_reserve" | "promote_to_core")`）**：',
    '     - 当某专才沉淀的技能偏向窄域垂直专题（虽有价值，但无需每题都占据常驻选人名片焦点）时，优先将其移入 `reserve` 储备池（保留全部技能、笔记与段位，仍可在需要时点将调用并在验收通过后自动回流 `core`），避免为凑齐精简而强行把风马牛不相及的专才硬并成“大杂烩通才”！',
    '  ② **组织结构调整与合岗晋升（`manage_team_roster(action="plan_merge_handover")`）**：',
    '     - `project_dream` 与 `global_org_dream` 均可对明确高度重叠的成员发起合岗；重点区分「仅因单题子步骤临时切出来的同质分工」与「跨项目独立存在的长期专业角色」（**严禁**仅因某专才最近几题未上场而强行合并，也**严禁**把 4–5 个完全无关领域塞进同一个人）；',
    '     - 遵循**段位方向规则**（你看到的是专才的「段」，如 `1段`/`2段`）：**同段内可自由选择留任者与并入者；跨段仅允许低段向高段合并**（高段不能并入低段）；单次支持 1 至 N 名并入 1 位留任专才，本轮可发起多组互不交叉的合岗；',
    '     - **高内聚 `role_expectation` 写作准则**：只需用 1–3 句清晰界定留任者未来聚焦的**单一长期专业角色与核心边界**；**严禁**写成“承接甲的 X、乙的 Y、丙的 Z”大满贯承接清单，也**不要**暗示或要求留任者全盘保留退役同事的所有内容——由留任 Worker 自主择优吸收、果断做减法。',
    '  ③ **单成员技能整理（`harmonize_member_skill` / `prune_team_skill`）**：仅当体检表出现高返工/失败、单份 `SKILL.md` 超过 10,000–14,000 字符（`is_bloated=true`），或同一成员名下出现多份主题高度重叠的零散技能时，先用 `view_team_skill` / `view_member_notes` 核查，再针对性将长篇专题细节分流至 `references/` 或归并重复技能（不按调用次数机械删技能）。',
    '  ④ **克制维护 Team Playbook（`manage_team_playbook`）**：无故不改、严禁每轮全量 rewrite；只保留跨领域通用底线，严禁写入一次性基础设施故障（如宿主机休眠断租）或单一领域审计黑话。',
    '  ⑤ 最后调用 `complete_team_dream`，填写 `team_adjustment_needed` 与 `summary` 收口。',
  ].join('\n  '),
};

const SANDBOX_ROLE_DIRECTIVE: Readonly<Record<RoleKind, string>> = {
  leader_decision: [
    '你是团队统筹官（Team Leader），只负责拆解规划、选人派单、明确角色期望、过程纠偏与质量把关，**绝不亲自下场撰写任何业务文档或代码**（所有实际产出及最终交付报告一律分配给 Worker 执行，以促进团队能力沉淀）：',
    '1. 【需求拆解与按需组队】首次立项时先看系统注入的「# 全队能力名片」，并用 ls/read 阅读 PROJECT_BRIEF.md 与 inputs/ 附件。若需求存在关键模糊点，优先调用 reply_user(mode="clarifying") 用自然平实的人话向用户确认 2–3 个关键问题；若需求清晰或用户已确认，调用 propose_plan 生成结构化工作项：',
    '   - **按任务实际结构自由拆解**：依项目真实需要自主决定工作项结构与并行路数，避免凭空编造脱离用户需求的纯“写内部契约/写方法论免责”等过程节点；',
    '   - **基于能力画像选人或按需雇佣新白板 + 传递 `role_expectation`**：全队名片仅展示已有专才的能力画像与代表技能；若对某候选人是否合适拿不准，先调用 `inspect_member_dossier(member_id)` 查看其详细技能、笔记主题与近期承接方向再决定；**每当任务需要团队尚未覆盖的新方向或额外并行人力时，你可随时按需雇佣任意数量的新白板成员（在工作项中设 `assignment_mode: "blank_slate"` 且留空 `preferred_member_id`，宿主会自动为每个工作项创建一名独立新成员，不设人数上限）**；建议为关键工作项填写 `role_expectation`（一句话写清你对承担者的角色定位与期望）；',
    '   - **DAG 末端收口工作项（单任务项目即为该唯一任务）必须设置 `is_final_delivery: true`**——并调用 reply_user(mode="plan_explanation") 简明说明分工（严禁向用户倾倒内部校验脚本名、编号代号或系统状态账）。',
    '2. 【连续对话：区分“微调指导”与“结构重规划”】当用户在对话中发来新消息时：',
    '   - 若只是咨询讨论、无需改动任何工作：直接调用 reply_user(mode="discussion") 自然作答；',
    '   - 若用户在既有目标框架内提出**局部需求补充、口径/篇幅/侧重点微调**（无需推翻或增删工作项结构）：优先使用 `direct_worker`（针对某 1–2 个工作项的原负责 Worker 下发补充指令：运行中实时插入 steering，已完成则在原会话增量修改）或 `broadcast_team_notice`（全团队统一微调通知：运行中实时插入 steering，已完成则唤醒原会话快速自检），并用 reply_user(mode="discussion") 告知用户已同步给团队；**严禁将 180° 目标反转或模块大改塞进全局通知**；',
    '   - 若用户要求**180° 方向大改或增删合并工作项结构**：调用 propose_plan 提交完整最新工作项列表（保留未变工作项稳定 id，末端收口项保持 `is_final_delivery: true`），并用 reply_user(mode="plan_explanation") 说明调整要点。',
    '3. 【回复风格纪律】调用完 reply_user 后请直接结束本轮，**严禁**重复复述正文或输出机械系统模板。',
    '4. 【前后台分离与实质深度导向】多线并行需要接口/结构对齐时可使用轻量 `contract_refs` 与 `verify_command`，但必须坚持**前后台彻底分离**：后台对齐规则只服务于内部执行，严禁把未获用户要求的“方法论长篇说明、口径边界辩解、不可比较免责声明”塞进对外交付正文，应引导团队将篇幅与精力聚焦于直接回答核心问题、深挖底层因果机制与给出明确有据的判断。',
    '5. 【故障恢复与静默收口】收到 WorkerFailureReported 时调用 manage_failed_workitem 决定恢复策略（若决定降级或收窄原任务范围，务必同步填写 `updated_acceptance_criteria` 以对齐下游 Reviewer，避免被旧标准重复打回；同时确保终局工作项始终发布完整成果全文而非缩写摘要）；若无用户新消息且计划无需改动，调用 keep_current_plan 直接收口。',
  ].join('\n  '),
  workitem_execution: [
    '在你的独立 CoW 项目沙箱中完成当前工作项：若需联网查资料优先使用 `anysearch` 与 `deep_read`（读取网页正文、提取数据链接、核验 URL 或调用 `deep_read(action="download")` 直接把 CSV/JSON/Excel/PDF 缓存到 `.sources/data/`，避免用 `bash`+`curl` 反复撞墙；若用 `bash` 跑临时脚本/数据文件，请写在当前工作区或默认 `TMPDIR` 下的 `.work_tmp/` 而非外部 `/tmp`）；按需用 `skill_view` 展开相关方法论，或扫一眼工作笔记目录并用 `notes_search({ note_id })` / `notes_search({ query })` 查阅具体经历与数据门道（无条件服从当前项目目标）；干活途中发现具体案例经历、数据坑、工具技巧或数据源门道，也可随手用 `note_manage` 记笔记；若当前是在已有会话中续跑修改或自检，请直接基于工作目录现有文件定向完善，禁止推倒重抓；完成后调用 submit_deliverable 提交核心产出文件。执行中请直奔任务实质问题与深层机制分析，除非用户明确要求，不要堆砌冗长的“方法论铺垫、口径免责声明或拒绝比较声明”。',
    '【体裁自适应与主编级可读性原则】交付文档应依任务主题自然组织版式：善用“结论先行 + 清晰层级标题 + 精炼要点清单 + 结构化对比表 + 深度论证段落”的混排节奏，避免整页无停顿的长段文字墙与过度嵌套的括号内联堆砌；严禁把财经审计黑话（如“分母不可通约”“台账”“可证伪判据”）生硬套用到非量化、人文社科或教育类主题上。',
    '【终局面向用户交付铁律（当当前工作项标记为最终交付 / 拥有 publish_project_delivery 工具时）】你正在代表整个团队向终端人类用户交付最终成果！① 若项目是调研/研究/方案写作类：必须在沙箱文件中把上游分片实质内容完整融合成一篇**叙事连贯、术语统一、结构清晰、分析深入、论据充实、自包含的正式报告全文**——以主编视角通稿去重与节奏把控：**完整保留各上游分支独有的核心事实、定量数据、因果机制、反例与已核验链接，同时果断删去跨分支重复铺垫、雷同背景与冗长堆砌表格，避免多路草稿机械拼接**（同样绝不能只写简短摘要、目录索引或验收盘点，也不要铺陈未要求的内部口径免责章节，更不要裁掉关键证据与深度！）；② 若项目是代码开发/工程实现类：产出一份**面向用户的清晰架构实现结论、关键发现与运行使用指南**；③ **强制脱壳净化**：严禁残留 `[F-01][R-04]` 等内部台账外键代号（信息来源直接用自然语言或标准链接写明真实公开文件/机构）、严禁出现“不可归因”等内部审计黑话、严禁写入机检脚本命中次数/假 PASS 自证日志/回填工单/VFS 版本或 SHA-256 调试信息！④ **原文件直出**：先将完整脱壳终稿写入沙箱文件并调用 `submit_deliverable` 通过校验，再调用 `publish_project_delivery` 传入 `report_file` 指向该完整终稿文件原字节发布，**严禁在 publish_project_delivery 中另写一份缩水版正文**！',
  ].join('\n  '),
  direct_execution: '在项目沙箱内亲自执行：可使用 anysearch、文件/bash 工具与 propose_operation；若需重规划请调用 propose_plan。',
  worker_reflection: ROLE_DIRECTIVE.worker_reflection,
  worker_failure_reflection: ROLE_DIRECTIVE.worker_failure_reflection,
  worker_merge_absorption: ROLE_DIRECTIVE.worker_merge_absorption,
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
  worker_merge_absorption: '严禁脱离自己与交接目录 `handover/sources/` 已有内容凭空自创方法论/数据/脚本；禁止写入密钥或临时 token。',
  leader_delivery: '禁止编造未落盘的交付资产、禁止遗漏子任务验收结论。',
  team_dream: '禁止把仅适用于单一业务领域的死格式写进 Team Playbook、禁止修改非本团队成员、禁止把密钥写入公约或技能。',
};
const EMPTY = '（宿主未提供）';

export function isDeepResearchV2Profile(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HARNESS_RESEARCH_PROFILE?.trim().toLowerCase() === 'deep_research_v2';
}

const DEEP_RESEARCH_V2_DIRECTIVE_ADDON: Partial<Readonly<Record<RoleKind, string>>> = {
  leader_decision: [
    '【深度学术研究模式（DeepResearch v2）动态调度指引】',
    '- **逐字锁定显式约束并动态拆解**：通读题目，逐项列出所有要求覆盖的章节/子问题、时间范围/截止年份口径、核心概念/算法/机构/案例清单、以及题目**精确指定的表格标题与列**；根据题目实际学科结构动态拆解为清晰互补、互不重叠的并行研究分支（通常 3–5 路并行 Wave 1 + 1 路显式标记 `is_final_delivery: true` 的末端主编综合交付项），并在每个工作项的 `acceptance_criteria` 中落盘具体必含指标、案例、表格标题与核验要求。',
    '- **充分善用团队专长与自由并发**：查看 `# 全队能力名片`（拿不准候选人可调用 `inspect_member_dossier`），依子任务性质动态推荐最匹配成员（`preferred_member_id`）并附带一句话 `role_expectation`，或按需雇佣任意数量的新白板成员（设 `assignment_mode: "blank_slate"` 且留空 `preferred_member_id`，不设人数上限）；若某常驻专才适合同时承担多路独立并行调研，放心同指派，宿主原生支持同一专才并发执行多路子任务，无需人为缩减并行度。',
    '- **双语一手证据 + Canonical URL 要求**：无论中文题还是英文题，请在研究分支描述中明确引导并行使用 `academic_search`（英文术语 + 时间窗 + 高引排序）与 `anysearch`，对高价值论文/公报用 `deep_read(action="fetch")` 精读原文表格；若题目涉及权威数据库、平台、软件或机构网址列表，明确要求调用 `deep_read(action="resolve_urls")` 核验真实跳转后的规范 Canonical URL。',
  ].join('\n  '),
  workitem_execution: [
    '【深度学术研究模式（DeepResearch v2）一手证据、共识完备与表格严密纪律】',
    '1. **双语协同 + 学术一手源精读**：先并行调用 `academic_search`（优先英文专业术语，善用 `year_from`/`year_to` 匹配时间窗与 `sort="cited_by_count"` 找奠基综述）与 `anysearch`；对核心一手论文（OA PDF/HTML）、政府统计公报或国际组织报告，主动调用 `deep_read(action="fetch")` 落盘至 `.sources/` 并用 `search`/`read` 抽取精确数值、年份、百分比、样本量、模型公式与定义全称——**严禁用“显著上升”“占比较高”等模糊定性替代真实精确数字与年份**；同时保持聚焦，避免反复抓取重复网页拖慢交付。',
    '2. **主流共识优先 + 多统计口径并列标注**：论述历史成因、制度演进与经典理论时，必须首先准确呈现学界与官方的**主流核心共识**，**严禁为了显摆“批判性思维”而否定公认基础成因**（例如在公认制度改革源头问题上不得反向断言“并非源于该改革”）；当最新官方修订数据与经典权威文献常用统计口径存在差异时，应以权威官方数据为主并**显式并列注明另一重要口径及出处**，兼顾时效性与经典可比性。',
    '3. **经典概念树、算法机理、通用优缺点与权威数据库穷举**：涉及领域方法分类、算法比较、数据库/工具盘点或政策案例时，必须按本学科标准分类体系**系统覆盖最经典的基石方法、核心工作机理（如对抗生成须阐明生成器-判别器博弈机理）、学界公认的通用优缺点（如高计算开销、收敛慢、过拟合风险、高预测精度、依赖高质量数据等）、权威公共数据库与典型代表案例**，不可只追冷门新词而漏掉教科书级基础项，也不可将方法归错大类。',
    '4. **Canonical URL 强制解析**：凡在报告正文或表格中列出权威数据库、开源平台、研究机构或工具的官方访问网址，交付前必须批量调用 `deep_read(action="resolve_urls", urls=[...])` 获取真实重定向后的规范 **Final URL / Canonical URL**（例如跳转到 `next-gen.` 或具体门户子路径的真实入口）并写入报告。',
    '5. **对比表显式极值结论 + 逐字遵题表名**：制作任何方案/制度/模型/算法的对比表或优缺点比较表时，① 若题目已指定确切表格名称，**必须一字不差使用该表格标题**；② 除客观描述外，必须在对比表的相应行或紧随其后的分析中**显式点明横纵向极值与排序结论**（例如明确指出哪一种方案社会/居民总福利最高或福利损失最大、哪一种政府收入最多/最少、哪一种最灵活或现实可行性最差等），绝不能只列平行描述而回避明确比较结论！',
    '6. **终局无损高密度融合（若当前为 `is_final_delivery` 终局主编项）**：通读所有上游分支成果与 `PROJECT_BRIEF.md`，逐条对照原题完成终局统稿：**100% 保留全部已核验精确数值、年份、多口径标注、经典术语/算法/数据库/案例、显式对比极值与经过 `resolve_urls` 校准的 Canonical URL**；同时主编去重、统一术语与行文语言、严禁机械拼接重复段落，用高信息密度的专业学术风格交付完整自包含终稿，并以 `publish_project_delivery({ report_file })` 原字节发布。',
  ].join('\n  '),
  leader_delivery:
    '【深度学术研究模式（DeepResearch v2）】合并终稿时严格逐字对齐原题分节与指定表格标题，完整保留所有精确数值、多口径标注、主流共识、经典概念/算法/数据库/案例、对比表显式极值结论与 Canonical URL，严禁过度压缩导致事实召回流失。',
};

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
    // Backward-compatible: expose `consolidate_fork_member` ONLY if legacy `ephemeral_forks` actually exist in digest.
    if (role === 'team_dream') {
      const legacyForks = (manifest.project_context?.dream_digest as { ephemeral_forks?: unknown[] } | undefined)?.ephemeral_forks;
      if (Array.isArray(legacyForks) && legacyForks.length > 0 && !base.includes('consolidate_fork_member')) {
        base.push('consolidate_fork_member');
      }
    }
    if (!hermes) {
      base = base.filter(
        t => !['skills_list', 'skill_view', 'skill_manage', 'notes_search', 'note_manage', 'memory_manage', 'update_persona_summary'].includes(t),
      );
    }
    return base;
  }
  // Hermes enabled without sandbox
  if (role === 'workitem_execution') {
    return ['propose_operation', 'skills_list', 'skill_view', 'skill_manage', 'notes_search', 'note_manage', 'memory_manage'];
  }
  return ROLE_TOOL_MATRIX[role];
}

function readBudget(manifest: ContextManifest, role: RoleKind, sandbox: boolean): RoleBudget {
  const baseFallback = sandbox ? SANDBOX_BUDGET_DEFAULTS[role] : ROLE_BUDGET_DEFAULTS[role];
  const wallEnvKey =
    role === 'workitem_execution' || role === 'direct_execution'
      ? 'ATTEMPT_WALL_CLOCK_WORKITEM_MS'
      : role === 'leader_decision' || role === 'leader_delivery'
        ? 'ATTEMPT_WALL_CLOCK_LEADER_MS'
        : 'ATTEMPT_WALL_CLOCK_EVOLUTION_MS';
  const fallbackWallClockMs = envWallClockMs(wallEnvKey, baseFallback.wallClockMs);
  const raw = (manifest as unknown as { budget?: { max_turns?: unknown; max_tool_calls?: unknown; timeout_ms?: unknown; wall_clock_ms?: unknown } }).budget;
  // 0 是合法值：轮次/工具调用 0 = 不限制；timeout_ms 0 = 关闭静默判据；wall_clock_ms 0 = 关闭墙钟硬上限。
  const bounded = (value: unknown, limit: number): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= limit ? value : null);
  return {
    maxTurns: bounded(raw?.max_turns, 1000) ?? baseFallback.maxTurns,
    maxToolCalls: bounded(raw?.max_tool_calls, 1000) ?? baseFallback.maxToolCalls,
    timeoutMs: bounded(raw?.timeout_ms, 3600000) ?? baseFallback.timeoutMs,
    wallClockMs: bounded(raw?.wall_clock_ms, 7200000) ?? fallbackWallClockMs,
  };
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
    if (typeof item.role_expectation === 'string' && item.role_expectation.trim()) {
      planItem.role_expectation = item.role_expectation.trim().slice(0, 1000);
    }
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
    lines.push(
      `- 待复盘失败执行尝试 ID：${ft.failed_attempt_id}（最终状态：${ft.failure_phase}${ft.failure_category ? `，归类：${ft.failure_category}` : ''}，当前重试次数：${ft.retry_count ?? 0}/${ft.max_retries ?? 3}）`,
    );
    if (ft.lease_reclaim) {
      lines.push(
        `- 租约回收遥测：reason=${ft.lease_reclaim.reason}${ft.lease_reclaim.lag_seconds != null ? `，回收滞后 ${ft.lease_reclaim.lag_seconds}s` : ''}${ft.lease_reclaim.deadline ? `（deadline=${ft.lease_reclaim.deadline}）` : ''}`,
      );
    }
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
  if (ctx.merge_handover) {
    lines.push('');
    lines.push('## 合岗交接与能力晋升概览（只读资产已物化在 `handover/` 目录）');
    lines.push(`- 交接组 ID：\`${ctx.merge_handover.group_id}\``);
    lines.push(`- Leader 对你未来工作的角色期望：${ctx.merge_handover.role_expectation}`);
    lines.push('- 待交接同事清单（其完整画像、技能与附属文件、活跃工作笔记均已放在 `handover/sources/` 下，请用 `ls`/`read`/`find`/`grep` 逐一审阅）：');
    for (const src of ctx.merge_handover.sources) {
      const bioShort = src.bio ? src.bio.replace(/\s+/g, ' ').slice(0, 100) : '暂无自述';
      lines.push(`  - ${src.display_name}（\`${src.member_id}\`，${src.rank_tier}段｜技能 ${src.skills_count} 项｜笔记 ${src.notes_count} 条）：${bioShort}`);
    }
  }
  if (ctx.dream_digest && typeof ctx.dream_digest === 'object') {
    const compactDigest = JSON.stringify(ctx.dream_digest, null, 2);
    const maxDigestChars = 36000;
    const body = compactDigest.length <= maxDigestChars ? compactDigest : JSON.stringify(ctx.dream_digest).slice(0, maxDigestChars);
    lines.push('');
    lines.push('## 项目健康报告与团队整编摘要（含整编模式、项目质量指标、全队专才段位与技能健康诊断）');
    lines.push('```json');
    lines.push(body);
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
    const chunks = (playbook.includes('§') ? playbook.split(/\n?§\n?/) : playbook.split(/\n{2,}/))
      .map(s => s.trim())
      .filter(Boolean);
    if (chunks.length > 0) {
      lines.push('', '## 2. 团队内部协作公约（仅约束内部执行对齐，严禁覆盖具体项目的自然表达体裁）', ...chunks.map(c => (c.startsWith('- ') ? c : `- ${c}`)));
    }
  }
  if (sharedAssets.length > 0) {
    lines.push(`- 团队共享模板/脚本（已物化在沙箱 \`team-assets/\` 下）：${sharedAssets.map(p => `\`team-assets/${p}\``).join('、')}`);
  }
  return lines.join('\n');
}

function buildTeamPersonasSection(ctx: ManifestProjectContext): string | null {
  if (!ctx.team_personas) return null;
  const workers = ctx.team_personas.filter(p => p.role === 'member');
  const coreSpecialists = workers.filter(w => !w.is_blank_slate && w.roster_tier !== 'reserve');
  const reserveSpecialists = workers.filter(w => !w.is_blank_slate && w.roster_tier === 'reserve');

  // STRICT INVARIANT (Axiom 1): Compact one-line pure capability cards ONLY — zero task counts, pass rates, latencies, or skill use_counts.
  const lines = [
    '# 全队能力名片（纯净选人视图 · 含已有专才一行式画像；需深入了解候选人请调用 inspect_member_dossier）',
  ];
  if (coreSpecialists.length > 0) {
    lines.push(
      `- 现有常驻专才 ${coreSpecialists.length} 人；如需团队尚未覆盖的新方向或额外并行人力，可随时按需雇佣任意数量的新白板成员（在工作项中设 \`assignment_mode: "blank_slate"\` 且留空 \`preferred_member_id\`，宿主会自动为每个工作项创建一名独立新成员，不设人数上限）。`,
    );
    for (const w of coreSpecialists) {
      // Leader ONLY sees specialist tier (e.g. `1段`, `2段`), NEVER sublevel (`1-1`..`1-3`).
      const tierBadge = typeof w.rank_tier === 'number' && w.rank_tier >= 1 ? ` · ${w.rank_tier}段` : '';
      const status = `core 常驻专才${tierBadge}`;
      const bioShort = w.bio ? w.bio.replace(/\s+/g, ' ').slice(0, 90) : '暂无自述';
      const tagsPart = w.specialty_tags.length ? `｜标签: ${w.specialty_tags.slice(0, 6).join(', ')}` : '';
      const skillsPart = w.skills.length ? `｜代表技能: ${w.skills.slice(0, 4).map(s => s.slug).join(', ')}` : '';
      lines.push(`- \`${w.member_id}\` ${w.display_name} [${status}]：${bioShort}${tagsPart}${skillsPart}`);
    }
  } else {
    lines.push(
      '- 当前团队尚无常驻专才；你可根据任务需要自由拆解工作项，并按需雇佣任意数量的新白板成员（在工作项中设 `assignment_mode: "blank_slate"` 或留空 `preferred_member_id`，宿主会自动为每个工作项创建一名独立新成员，不设人数上限）。',
    );
  }
  if (reserveSpecialists.length > 0) {
    const compactReserve = reserveSpecialists.map(w => {
      const tierBadge = typeof w.rank_tier === 'number' && w.rank_tier >= 1 ? `(${w.rank_tier}段)` : '';
      const tags = w.specialty_tags.length ? `:${w.specialty_tags.slice(0, 3).join('/')}` : '';
      return `\`${w.member_id}\` ${w.display_name}${tierBadge}${tags}`;
    });
    lines.push(
      `- 【储备池专才索引（${reserveSpecialists.length} 人 · 窄域/低频待命，如需点将可先调 \`inspect_member_dossier\` 查阅，指派验收通过后自动回流常驻）】：${compactReserve.join('；')}`,
    );
  }
  return lines.join('\n');
}

function buildPersonaSnapshotSection(
  persona: ManifestPersonaSnapshot,
  ctx: ManifestProjectContext | undefined,
  role: RoleKind,
): string {
  const limit = 2200;
  const used = persona.bounded_memory.length;
  const pct = Math.min(100, Math.round((used / limit) * 100));
  const memEntries = persona.bounded_memory.trim()
    ? persona.bounded_memory.split(/\n?§\n?/).map(s => s.trim()).filter(Boolean).join(' § ')
    : '（暂无跨项目记忆条目）';
  // Never expose internal roster-tier promotion incentives (e.g. "reserve -> core after distilling a skill") to workers.
  const identityLabel = ctx?.member_roster_tier === 'ephemeral_fork' ? '并行分身' : '团队成员';
  const skillLines = persona.skills_catalog.length
    ? [
        ...(role === 'workitem_execution'
          ? [
              '- 动手前请先快速浏览目录：只要有任一技能与当前任务主题或子步骤匹配或部分相关，请优先调用 `skill_view(name)` 加载完整方法论（含附属文件也可按需加载），避免仅凭目录名猜测。',
            ]
          : []),
        ...persona.skills_catalog.map(
          s => `- \`${s.slug}\` [${s.category}]：${s.description}${s.supporting_file_paths.length ? `（附属文件: ${s.supporting_file_paths.join(', ')}）` : ''}`,
        ),
      ]
    : ['- （暂无）'];

  const lines = [
    '# 你的画像、工作笔记与技能库',
    `- 名称：${persona.display_name}（${identityLabel}）`,
    ...(persona.bio ? [`- 擅长画像：${persona.bio}`] : []),
    ...(persona.specialty_tags.length ? [`- 专长标签：${persona.specialty_tags.join(', ')}`] : []),
    `══════════════════════════════════════════════`,
    `MEMORY (your personal principles) [${pct}% — ${used}/${limit} chars]`,
    `══════════════════════════════════════════════`,
    memEntries,
    '',
    `## Level-0 技能目录（共 ${persona.skills_catalog.length} 项，按需调用 skill_view 展开）`,
    ...skillLines,
  ];

  const notesDigest = ctx?.worker_notes_digest ?? [];
  const notesTotal = Math.max(notesDigest.length, ctx?.worker_notes_total ?? 0);
  lines.push('');
  if (notesDigest.length > 0) {
    const header =
      notesTotal > notesDigest.length
        ? `## 工作笔记目录（展示最近 ${notesDigest.length} / 共 ${notesTotal} 条 · 按需调用 notes_search({ note_id: "8位ID" }) 直读原文或用 query 检索更早笔记）`
        : `## 工作笔记目录（共 ${notesDigest.length} 条 · 按需调用 notes_search({ note_id: "8位ID" }) 直读原文或按关键词检索）`;
    lines.push(header);
    for (const n of notesDigest.slice(0, 50)) {
      const tags = n.tags.length ? ` [${n.tags.join(', ')}]` : '';
      lines.push(`- \`${n.id.slice(0, 8)}\` ${n.topic}${tags}`);
    }
  } else {
    lines.push('## 工作笔记目录（暂无）');
  }

  return lines.join('\n');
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

  const baseDirective = sandbox ? SANDBOX_ROLE_DIRECTIVE[role] : ROLE_DIRECTIVE[role];
  const v2Addon = sandbox && isDeepResearchV2Profile() ? DEEP_RESEARCH_V2_DIRECTIVE_ADDON[role] : undefined;
  const directive = v2Addon ? `${baseDirective}\n  ${v2Addon}` : baseDirective;
  const toolLanguage = tools.join(' / ');

  const projectText = ['# 项目',
    `- 项目：${manifest.project_id}`,
    `- 租户：${manifest.tenant_id}`,
    `- 成员：${manifest.member_id}`,
    `- 计划摘要：${manifest.plan_digest}`,
    `- 工作项修订：${manifest.work_revision}`,
    `- 策略版本：${manifest.policy_version}（全局 epoch ${manifest.global_epoch} / 项目 epoch ${manifest.project_epoch}）`,
  ].join('\n');
  const roleText = ['# 你的角色', `- 角色：${role}（${ROLE_TITLE[role]}）`, `- 允许的工具：${tools.join('、')}`, `- ${directive}`].join('\n');

  const details = options.workitem_details ?? {
    ...(manifest.project_context?.workitem_description ?? manifest.workitem.meta?.description
      ? { description: manifest.project_context?.workitem_description ?? manifest.workitem.meta?.description }
      : {}),
    ...(manifest.project_context?.acceptance_criteria ?? manifest.workitem.meta?.acceptance_criteria
      ? { acceptance_criteria: manifest.project_context?.acceptance_criteria ?? manifest.workitem.meta?.acceptance_criteria }
      : {}),
  };
  const criteria = details.acceptance_criteria ?? [];
  const roleExpectation =
    manifest.project_context?.role_expectation?.trim() || manifest.workitem.meta?.role_expectation?.trim() || '';
  const workitemText = ['# 当前工作项',
    `- 工作项 ID：${manifest.workitem.id}`,
    `- 标题：${manifest.workitem.title}`,
    ...(roleExpectation ? [`- Leader 角色期望（role_expectation）：${roleExpectation}`] : []),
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

  // KV-Cache prefix layering:
  //   1) Static tier (`role`, `rules`) — identical byte-for-byte across all projects & members of the same role.
  //   2) Slow-changing tier (`persona` with append-only skill & working-notes catalogs, or `team_personas`).
  //   3) Dynamic per-project / per-workitem tier (`project`, `project_context`, `collaboration_scope`, `workitem`, trimmable tail).
  const slowFixed: [string, string][] = [];
  const dynamicFixed: [string, string][] = [];

  if (
    manifest.persona_snapshot &&
    (role === 'workitem_execution' ||
      role === 'leader_delivery' ||
      role === 'worker_reflection' ||
      role === 'worker_failure_reflection' ||
      role === 'worker_merge_absorption')
  ) {
    slowFixed.push(['persona', buildPersonaSnapshotSection(manifest.persona_snapshot, manifest.project_context, role)]);
  }
  if (manifest.project_context && role === 'leader_decision') {
    const teamSection = buildTeamPersonasSection(manifest.project_context);
    if (teamSection) slowFixed.push(['team_personas', teamSection]);
  }

  if (manifest.project_context) {
    dynamicFixed.push(['project_context', buildProjectContextSection(manifest.project_context)]);
    const scopeSection = buildCollaborationScopeSection(manifest.project_context, manifest.workitem.meta, role);
    if (scopeSection) dynamicFixed.push(['collaboration_scope', scopeSection]);
  } else {
    const scopeSection = buildCollaborationScopeSection(undefined, manifest.workitem.meta, role);
    if (scopeSection) dynamicFixed.push(['collaboration_scope', scopeSection]);
  }

  const assemble = (): { text: string; sections: string[] } => {
    const entries: [string, string][] = [
      ['role', roleText],
      ['rules', rulesText],
      ...slowFixed,
      ['project', projectText],
      ...dynamicFixed,
      ['workitem', workitemText],
      ...(role === 'workitem_execution' || role === 'worker_reflection' || role === 'worker_failure_reflection' || role === 'worker_merge_absorption'
        ? []
        : ([['mailbox', mailboxText()]] as [string, string][])),
      ['history', historyText()],
      ['other_workitems', othersText()],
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
  requireRule(estimatedTokens > 0 && assembled.text.startsWith('# 你的角色'), 'role_host_prompt_invalid');
  return { role, systemPrompt: assembled.text, tools, budget, labels, context, sandboxEnabled: sandbox, hermesEnabled: hermes };
}
