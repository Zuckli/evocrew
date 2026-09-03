# 通用智能体团队「活契约 + 团队做梦整编」与收敛基座架构设计

- **状态**：已批准（2026-08-25）
- **日期**：2026-08-25
- **关联文档**：
  - [`docs/architecture/worker-self-evolution.md`](./worker-self-evolution.md)
  - [`docs/architecture/worker-delivery-steering-and-archive.md`](./worker-delivery-steering-and-archive.md)
  - [`docs/guides/plane-capability.md`](../guides/plane-capability.md)

---

## 1. 设计意图与背景（Intent & Why）

在真实多项目运行（多线并发协作项目）中，暴露出一个制约多智能体团队完成复杂通用项目的核心矛盾：

1. **个体独立进化必然滋生「技能方言（Skill Dialects）」**：
   当前每个 Worker 在任务验收后独立执行 `worker_reflection`，将当次任务中临时约定的局部格式（例如软件项目里的自定义错误码结构、数据项目里的缺失值编码、调研项目里的 `L1–L4` 或私建编号前缀）连同校验脚本一起固化进个人的 `SKILL.md`。当下一个项目将任务扇出给多名专长 Worker 并行执行时，各成员顺着各自 `SKILL.md` 的肌肉记忆输出异构产物，把 $O(N)$ 的对齐成本全部压给下游合流节点，叠加大模型单轮推理输出上限（如 16,384 tokens），直接导致项目卡死在最后 20% 的合并关口。
2. **并行分裂导致「克隆人膨胀」**：
   并发高峰期 `Repository.fork` 会复制专长成员或白板成员（实测 3 名初始成员在 5 个项目后膨胀为 15 个分支成员）。分身学到的新技巧无法回流母体，也缺乏退役归并机制，长期运行后团队编制失控、专长碎片化。
3. **控制面与沙箱的确定性裂痕放大了重规划死循环**：
   `confirmProjectPlan` 对账时抹除未同步完的依赖边并复活 `superseded` 僵尸工作项、`propose_plan` 缺少稳定 `id` 导致微调标题即分裂新工作项、VFS 提交产物时的双层 `deliverables/` 套娃路径阻碍原地升版、`ModelLeaderReviewer` 在推理模型下因 thinking 耗尽预算静默退化为无条件放行。

**核心设计原则**：系统必须保持 **100% 领域无关（Domain-Agnostic）**——绝不在宿主或团队层硬编码任何特定业务领域的 Schema（如调研编号或特定语言规范），而是模仿高水平人类通用团队的组织机制，建立**「日间入乡随俗守活契约 + 傍晚去情景化留手艺 + 夜间痛感做梦整编与分身新陈代谢」**的双闭环架构，并同步修补控制面收敛基座。

---

## 2. 目标、非目标与反目标（Goals, Non-Goals & Anti-Goals）

### 2.1 目标（Goals）
1. **跨领域通用的协作对齐**：同一支团队既能承接全栈代码开发、数据工程建模，也能承接架构评审或深度调研，多线并行产物在合流前即可按当前项目的「活契约」完成左移自检（Shift-Left Verification）。
2. **明确的知识作用域层级**：确立 `当前项目活契约（Project Contract） > 团队通用公约（Team Playbook） > 个人专长技能（Personal SKILL.md）` 的词法作用域公理，切断旧项目局部格式在新项目中的条件反射。
3. **类 Auto-Dream 的团队级休眠整编**：在结项后的空闲窗口，以项目真实发生的摩擦（重规划、返工、合流失败）与分身裂变为触发器，自动修剪个体技能中的硬编码方言、向严格限长（`<= 2,000` 字符）的团队公约凝练元协作默契，并完成临时分身的技能归并退役或独立专才转正。
4. **控制面确定性收敛**：消除 Plane 确认门禁的依赖丢失与僵尸复活、消除无稳定 `id` 造成的工作项分裂、消除 VFS 套娃路径、消除评审橡皮图章与 Leader 空转自旋。

### 2.2 非目标（Non-Goals）
- 不引入跨团队（Cross-Team）的全局知识库同步；团队文化与公约严格按 `team_id` 隔离。
- 不改变单机 APFS CoW 沙箱与 PostgreSQL 事务控制面的底层部署架构。
- 不要求简单单线任务填写任何契约文件或验证命令（轻量任务保持零额外配置）。

### 2.3 反目标（Anti-Goals —— 即使技术上能跑通也视为设计失败）
- **严禁领域耦合**：不得在宿主代码、提示词模板或默认团队公约中写死任何仅适用于单一任务类型（如文献调研、特定编程语言）的字段、编号或分级枚举。
- **严禁无限膨胀的团队记忆**：团队公约若无严格字符上限，必然沦为堆满历史项目废话的垃圾桶，拖垮所有后续项目的上下文信噪比。
- **严禁破坏不可变血缘审计**：分身归并或转正不得篡改 `members.parent_member_id` 历史血缘，也不得绕过 `member_skill_ledger` 的不可变审计触发器。
- **严禁宿主侧任意命令执行**：工作项的自检命令 `verify_command` 只能在 Worker 受限沙箱（脱敏环境变量 + 独立写层）内运行，绝不在 Harness 控制面进程执行。

---

## 3. 约束条件（Constraints）

1. **数据库不可变触发器约束**：
   - 迁移 `002`（`immutable_member_identity`）冻结了 `members` 表的 `(tenant_id, id, team_id, role, parent_member_id, fork_snapshot_id, fork_request_id)`，任何更新均抛错；
   - 迁移 `010`（`member_lifecycle_guard`）规定 `members.lifecycle = 'retired'` 为不可逆终态，且 `retireMember` 要求该成员无未释放 `bindings`（`state <> 'released'`）；
   - 迁移 `011`（`immutable_member_skill_ledger`）要求 `member_skill_ledger` 只追加不修改。
2. **契约向后兼容约束**：
   - `packages/contracts` 已有 59 个测试文件 / 534 个集成用例；`propose_plan`、`WorkItemMeta`、`ContextManifest` 的扩展字段必须全部为可选（Optional），保证既有 `fixture` 模式与受控动作槽（Action Slots）路径零回归。
3. **推理模型网关约束**：
   - `litellm/deepseek-v4.1-flash` 等推理模型在网关侧单次输出上限为 `16,384` tokens（`reasoning` 与正文/工具调用共享预算），评审器与执行器设计必须显式防备长思考吞噬输出预算。

---

## 4. 方案权衡与选型（Approaches Considered）

在探索如何解决跨 Agent 自进化「方言」与组织建设时，评估了三种架构路径：

| 方案 | 核心思路 | 优势 | 代价与局限 | 结论 |
|---|---|---|---|---|
| **方案 A：Leader 统筹双闭环 + 按需做梦触发** | 日间工作项支持可选 `contract_refs` 与 `verify_command`（`submit_deliverable` 沙箱内左移自检）；结项后经 NREM 确定性判据按需唤醒 Leader 执行 `__team_dream__`（修剪方言、更新 ≤2,000 字团队公约、归并/转正分身） | 100% 复用单 Leader 车道与保留工作项状态机；Leader 亲历项目重规划痛点，去方言最准；顺风简单项目零额外 LLM 开销 | 发生摩擦或有分身积压的项目结项后增加 1 轮短会话（约 3～6 turns） | **已选定** |
| **方案 B：纯事后做梦自进化（无日间契约闸门）** | 不改工作项派单与提交流程，仅靠个体反思提示词约束 + 结项后做梦修剪技能 | 改动面最小，不触碰 `propose_plan` 与 `submit_deliverable` | 当前项目首次遇到多线并行时仍会在合并阶段撞车，只能“吃一堑长一智”，无法当场左移拦截 | 不单独采用（吸收其按需触发思想） |
| **方案 C：独立常驻 Curator Agent 异步巡检** | 在 Leader 之外新增第 4 类常驻 HR/架构师角色，后台定时扫描全团技能库做聚类去重与编制合并 | 与项目交付生命周期完全解耦 | 需新增一套跨项目并发锁以防巡检改技能/退役成员时与派单撞车；脱离项目上下文容易做机械文本合并 | 不采用 |

---

## 5. 详细架构设计（Detailed Design）

整体架构分为两大部分：**第一部分（§5.1）修补控制面与沙箱的确定性收敛基座**；**第二部分（§5.2～§5.5）构建「日间活契约 + 傍晚去耦反思 + 夜间团队做梦」通用组织闭环**。

```mermaid
flowchart TB
    subgraph Base["基座：控制面与 VFS 确定性收敛 (§5.1)"]
        F1["confirmProjectPlan 防丢边 + 禁复活终态"]
        F2["propose_plan 稳定 id 原地演进"]
        F3["VFS 真实相对路径写穿 + 并发写冲突检测"]
        F4["ModelLeaderReviewer 实读抽样 + 防思考截断"]
    end

    subgraph Day["日间：项目执行环 (§5.2)"]
        Plan["Leader 规划工作项<br/>可选声明 contract_refs + verify_command"] --> Inject["Worker 启动装填三层作用域：<br/>1. Project Contract (最高)<br/>2. Team Playbook (≤2000字)<br/>3. Personal SKILL.md (方法层)"]
        Inject --> Verify["submit_deliverable 左移门禁：<br/>沙箱内执行 verify_command<br/>非0当场返回 stderr 促修"]
    end

    subgraph Dusk["傍晚：个体反思环 (§5.3)"]
        Verify --> Accept["Leader 验收通过"]
        Accept --> WReflect["worker_reflection：<br/>提炼 How-to 手艺与参数化模板<br/>剥离当次项目局部符号"]
    end

    subgraph Night["夜间：团队做梦环 (§5.4 - §5.5)"]
        WReflect --> Deliver["__leader_deliver__ 交付汇总"]
        Deliver --> NREM{"NREM 确定性过滤：<br/>有重规划/返工/失败<br/>或有临时分身<br/>或满 3 个项目？"}
        NREM -->|"否"| Skip["累加计数，跳过 LLM"]
        NREM -->|"是"| REM["REM 唤醒 Leader 执行 __team_dream__<br/>输入：浓缩摩擦摘要 + 技能变更 + 分身谱系"]
        REM --> T1["manage_team_playbook<br/>更新 ≤2000字公约与 team-assets"]
        REM --> T2["harmonize_member_skill<br/>修剪个体 SKILL.md 方言"]
        REM --> T3["consolidate_fork_member<br/>合流回母体并退役 / 晋升新专才"]
    end
```

---

### 5.1 基座修复：控制面、VFS 与评审门禁的确定性收敛

在引入新组织机制前，必须同步消除以下 5 处导致工作项失控分裂、乱序偷跑和空转自旋的控制面缺陷：

#### 5.1.1 `confirmProjectPlan`：保护未刷完依赖边 + 禁止复活终态工作项（`apps/harness/src/plane-intake.ts`）
1. **终态与暂停态保持不变**：
   在对账 Plane Issues 时，若本地 `prior.state` 为 `'superseded'` 或 `'cancelled'`，直接保留原终态条目，**绝不重新计算为 `'ready'` 或 `'proposed'`**；若 `prior.state === 'paused'`，保留 `'paused'` 状态。对于在 Plane 侧新建但远端状态已处于 `cancelled` 组的 Issue，不导入为可执行工作项。
2. **未同步 `relations` 依赖边保护**：
   在 `PlanePmAdapter` 上暴露 `pendingRelationWorkitems(tenant, projectId): Promise<ReadonlySet<string>>`（查询 `mirror.json` 中 `kind === 'relations' && state !== 'confirmed'` 的 `workId` 集合）。
   当 `confirmProjectPlan` 拉取 `listIssueRelations` 对账时：
   - 若某工作项 `wid` 仍在 `pendingRelationWorkitems` 中（说明 Harness 刚入队的 `blocked_by` 尚未刷到 Plane），保留 `prior.dependencies` 并与 Plane 远端已存在的 `blocked_by` 取并集，防止单次 `flush` 限流把上游依赖抹空；
   - 若 `wid` 的 `relations` 任务均已 `confirmed`，则正常以 Plane 远端最新 `blocked_by` 为准（支持人类在确认前手动增删依赖边）。

#### 5.1.2 `propose_plan`：透传稳定 `id`、支持引用已验收上游与依赖边替换（`apps/worker/src/role-host.ts`、`apps/harness/src/leader/planner.ts`）
1. 在 `proposePlanParameters` 的每个工作项对象中增加可选字段 `id?: string`（描述：*“若修改或保留已有工作项，传入 `# 其他工作项` 中显示的原工作项 `id`，即可在改标题/改描述时保持同一身份而不产生重复任务；新建工作项可留空或指定简短稳定 slug”*）。
2. 在 Worker 侧 `validatePlan(input, existingWorkitems)` 中：
   - 同时按 `id` 与 `title` 建立索引，允许 `depends_on` 引用同一计划内的 `id` 或 `title`；
   - 将 `c.manifest.project_context?.current_workitems` 中 **`accepted === true` 的已完成工作项 `id`/`title`** 纳入合法依赖集合（与宿主侧 `validateLeaderPlan` 的 `known` 集合完全对齐），使重规划在移除已完成项的同时，仍能让新工作项合法依赖已验收基线。
3. **重规划时允许替换/移除未验收项的旧依赖边（设计裁定）**：
   当前 `validateLeaderPlan`（`planner.ts:133`）将 `prior.dependencies` 与新 `depends_on` 无条件取并集，这会导致保留稳定 `id` 时无法拆分上游任务（旧边强行把已废弃上游留在 `referenced` 集合中阻止 `superseded`）或调整串并行顺序。修改规则：当 `input.project.workspace_mode === 'sandbox_v1'` 时，计划内显式列出的未完成工作项直接以本次 `depends_on` 为权威依赖集合（依赖拓扑变更本身会改变 `businessPlanDigest` 并重新打开 `PlanConfirmationBanner` 交由人工确认把关，不会静默越权执行）。
4. **并行产出路径冲突前置校验**（落实沙箱设计 §6.4 第 4 条）：
   在 `validatePlan` 与 `validateLeaderPlan` 中，若两个工作项均声明了非空 `output_paths` 且路径集合存在交集（规范化相对路径相同，或一方是另一方的父目录前缀），且两者在 DAG 中不存在有向可达路径（即可能并发执行），返回结构化校验错误 `overlapping_parallel_output_paths:<idA>↔<idB>:<path>`，要求 Leader 补充依赖边或拆分输出路径。

#### 5.1.3 VFS `commitAttemptDeliverables`：权威工作树原位写穿 + 去套娃归档（`packages/adapters/src/workspace-vfs.ts`）
1. **权威工作树原位写穿（Authoritative In-Place Tree）**：
   对于每个待提交产物 `item.rel_path`（排除受保护的 `PROJECT_BRIEF.md`、`inputs/**`、`team-assets/**`）：
   - **始终**按其真实沙箱相对路径写入 `join(nextDir, item.rel_path)`（此前代码跳过了 `deliverables/` 开头的路径，导致下游按 `deliverables/foo.md` 直读报 `ENOENT`，且增量工作项原地修订旧文件无法生效）。
2. **并发基线写冲突检测（Optimistic Concurrency Guard）**：
   - 若 `meta.base_revision < manifest.current_revision`，检查每个 `item.rel_path`：若该路径在 `meta.base_revision` 与 `manifest.current_revision` 之间已被其他并发工作项新增或修改（`baseHash !== latestHash` 且 `latestHash !== newHash`），抛出 `DomainError('vfs_concurrent_write_conflict')`，在 `reviewSettledResult` 中自动转为 `rework`（挂载最新 VFS 基线让 Worker 合并后再交），杜绝静默覆盖。
3. **无套娃来源归档副本**：
   - 计算每个工作项的归档副本路径 `deliverables/<safeWorkitem>/<cleanInnerRel>` 时，若 `item.rel_path` 形如 `deliverables/<anyWorkitem>/...` 或 `deliverables/...`，先剥离前导归档前缀再拼接 `deliverables/<safeWorkitem>/`，彻底消除 `deliverables/t11b/deliverables/t11/deliverables/...` 俄罗斯套娃，同时完全兼容既有单测 `deliverables/<workitemId>/<filename>` 的读取契约。

#### 5.1.4 `ModelLeaderReviewer`：防思考截断与真实内容抽样（`apps/harness/src/leader/review.ts`）
1. **独立输出预算**：调用 `runtime.complete` 时将 `maxTokens` 提升至 `8192`（推理模型 `thinking` 与 JSON 回复共享预算，`2048` 会导致正文为空），超时调整为 `60_000ms`。
2. **注入真实内容抽样与自检回执**：
   从沙箱写层读取每个提交文件的前后摘要片段（总计上限 `6,000` 字符）以及 `deliverable.submitted` 事件携带的 `verification` 执行结果（退出码与输出摘要），一并放入评审提示词。
3. **收紧回退策略**：
   - 若 Worker 标记了 `verification_bypassed: true`（跳过了失败的 `verify_command`），**禁止**回退到无条件放行的 `deterministicReview`；若模型解析失败，重试一次精简 JSON 修复请求，仍失败则判 `rework`。

#### 5.1.5 Leader 控制循环去抖动与干净规划上下文（`activation-attempt.ts`、`execution.ts`、`sdk.ts`）
1. **解耦原地 `rework` 与全局重规划**：
   `reviewSettledResult` 判定 `rework` 时已经把该工作项 `revision + 1` 并置回 `'ready'` 交由调度器原地重派。修改 `leaderPlanNeeded`（`activation-attempt.ts:135`）：单次普通 `rework` 不再唤醒 `__leader_plan__`；仅当同一工作项连续 `rework` 达到阈值（**设计取舍：定为 `>= 2` 次**）时，才唤醒 Leader 审视是否需要拆分任务或调整验收标准。
2. **`__leader_plan__` 每次激活使用干净会话树**：
   在 `ExecutionHarness.createAttempt`（`execution.ts:419`）中，当 `b.workitem_id === '__leader_plan__'` 时，`snapshot_ref` 传 `null`、`snapshot_generation` 传 `0`（不把过去几小时的百余条过期会话树塞进新轮次；必要历史已由 `ContextManifest.project_context.leader_dialogue` 与 `current_workitems` 精确提供）。
3. **新增显式无操作收口工具 `keep_current_plan`**：
   为 `leader_decision` 增加 `keep_current_plan({ reason: string })` 工具（发射 `leader.plan_kept` 事件与 `plan_kept:<digest>` 证据）。当 Leader 检视工作区与邮箱后判断当前计划无需结构性变更时，调用该工具即可合法结算 `succeeded` 并推进 `mailbox_cursor`，彻底消灭 `plan_required` 假失败自旋。

---

### 5.2 日间执行环：词法作用域公理与轻量活契约（Daytime Living Contracts）

#### 5.2.1 工作项契约元数据扩展（`packages/contracts` & `propose_plan`）
在 `WorkItemMeta`（`packages/contracts/src/index.ts`）与 `proposePlanParameters`（`apps/worker/src/role-host.ts`）中新增两个纯可选字段：

```ts
export interface WorkItemMeta {
  // ... 既有字段保持不变 ...
  /** 当前项目内本工作项必须遵循的共享契约文件相对路径（如 ["shared/api-types.ts", "shared/schema.json"]） */
  contract_refs?: string[];
  /** 提交交付物时在沙箱根目录自动执行的左移自检命令（如 "npx tsc --noEmit" 或 "python3 scripts/check.py"） */
  verify_command?: string;
}
```
- 字段约束：`contract_refs` 最多 `10` 个相对路径（每项 `<= 240` 字符，禁止 `..` 与绝对路径）；`verify_command` 长度 `<= 500` 字符。
- `businessPlanDigest`（`apps/harness/src/plan-gate.ts`）纳入 `contract_refs` 与 `verify_command`，确保人工确认门禁覆盖契约变更。

#### 5.2.2 Leader 规划期的通用拓扑习惯（无领域绑定）
在 `SANDBOX_ROLE_DIRECTIVE.leader_decision` 中注入一条完全通用的工程组织准则：
> **【多线扇出与合流纪律】** 若当前项目为简单单线或 2～3 项独立任务，无需额外声明契约。若计划存在 **$\ge 3$ 个并行支线最终合流到同一产物/系统** 的拓扑，必须在首波前置工作项中产出一份当前项目的**共享活契约文件**（例如软件工程的接口定义/类型文件、数据工程的字段 Schema、文档/研究工程的结构规范与校验脚本）落盘至固定路径（如 `shared/` 或 `scripts/`），并在下游并行工作项中通过 `contract_refs` 引用该路径、按需挂载可执行的 `verify_command`。

#### 5.2.3 Worker 启动时的「三层词法作用域」装填
`ExecutionHarness.createAttempt` 在构造 `workitem_execution` 的 `ContextManifest` 时：
1. 读取绑定团队的 `team_playbooks.playbook_md` 填入 `project_context.team_playbook`；
2. 若当前工作项声明了 `contract_refs`，从当前 VFS 基线读取对应文件内容摘要（**设计取舍：总预算上限 `4,000` 字符；单文件超长时注入前 `1,500` 字符并提示用 `read` 读取全文**）填入 `project_context.active_contracts`。

`buildRoleHost` 在系统提示词中生成显式的 **`# 协作作用域与契约（优先级由高到低）`**：
1. **第一优先级：当前项目活契约（`contract_refs` + `verify_command`）** —— 本项目上下游对接的唯一权威接口/格式/命名约定；
2. **第二优先级：团队通用公约（`Team Playbook`）** —— 团队跨项目积累的工程纪律与协作默契；
3. **第三优先级：个人专长技能（`SKILL.md` & `MEMORY`）** —— 仅采用其中的执行流程、工具方法与避坑技巧；**一旦个人 `SKILL.md` 中的示例模板、默认表头、错误码或标签体系与当前项目活契约不一致，无条件服从第一优先级项目活契约**。

#### 5.2.4 `submit_deliverable` 沙箱左移自检门禁（`apps/worker/src/sdk.ts`）
扩展 `submit_deliverable` 工具参数与执行逻辑：
- 参数扩展：
  ```ts
  {
    files: string[];            // 必填，1..30 个沙箱内相对路径
    summary: string;            // 必填，完成说明
    bypass_failed_verify_reason?: string; // 可选：仅当同一会话内自检命令本身存在缺陷且连续失败 >= 2 次时允许填写理由强行提交复核
  }
  ```
- 执行流程：
  1. 先校验所有 `files` 均存在于沙箱且非空、计算 SHA-256（与现行逻辑一致）；
  2. 若 `c.manifest.workitem.meta?.verify_command` 非空：
     - 使用与 `safeBash` 完全一致的受限环境（`cwd = workspace`，`env = sanitizeChildEnv(process.env)`，超时 `60_000ms`，最大捕获输出 `8KB`）执行 `/bin/sh -c <verify_command>`；
     - **退出码 `=== 0`**：自检通过！将 `{ command, exit_code: 0, output_excerpt }` 写入 `deliverable.submitted` 事件载荷并生成 `deliverable:<digest>` 证据；
     - **退出码 `!== 0`**：
       - 递增会话内计数器 `verifyFailures += 1`；
       - 若未提供 `bypass_failed_verify_reason` 或 `verifyFailures < 2`：**不发射** `deliverable.submitted` 事件，直接向模型返回结构化失败结果 `{ ok: false, status: 'contract_verification_failed', exit_code, stdout, stderr, instruction: '交付物未通过当前项目 verify_command 自检，请对照输出修复文件后重新调用 submit_deliverable（若确认是上游自检脚本自身缺陷，第 2 次失败后可附 bypass_failed_verify_reason 提交人工/Leader 裁定）。' }`；
       - 若 `verifyFailures >= 2` 且提供了非空 `bypass_failed_verify_reason`：允许提交并在 `deliverable.submitted` 中标记 `verification_bypassed: true` 与 `bypass_reason`，交由 `ModelLeaderReviewer` 重点审查。

---

### 5.3 傍晚反思环：个体 `worker_reflection` 的去方言化提炼

修改 `ROLE_DIRECTIVE.worker_reflection`（`apps/worker/src/role-host.ts`）与反思提示词（`apps/worker/src/sdk.ts`），从源头遏制新方言产生：
- **方法与契约分离铁律**：
  - 允许写入 `SKILL.md` / `MEMORY` 的内容：**通用执行策略、工具组合技巧（如批量检索、流式分片落盘）、通用代码/脚本骨架、踩坑与性能边界**；
  - 禁止硬编码进 `SKILL.md` 的内容：**当次项目特有的业务实体名、特定编号前缀、特定枚举档位名、特定文件路径常量**。若需保存校验脚本模板或文档模板到技能附属文件（`scripts/`、`templates/`），必须将格式规则写成可配置常量或命令行参数，并在 `SKILL.md` 中注明*“执行前先按当前项目 `contract_refs` 覆盖参数”*。

---

### 5.4 夜间做梦环：痛感驱动的「团队做梦整编（Team Dream Consolidation）」

借鉴人类睡眠记忆巩固（NREM 筛选 + REM 重组）与 Anthropic Auto-Dream 的设计哲学，在项目完成最终交付后，为团队提供有界、低频、高信噪比的组织自整编闭环。

#### 5.4.1 数据库模型（新增迁移 `012_up.sql` / `012_down.sql`）

1. **团队公约与共享模板表 `team_playbooks`**：
   ```sql
   CREATE TABLE team_playbooks (
     tenant_id text NOT NULL,
     team_id text NOT NULL,
     playbook_md text NOT NULL DEFAULT '' CHECK (char_length(playbook_md) <= 2000),
     shared_assets jsonb NOT NULL DEFAULT '{}'::jsonb,
     projects_since_last_dream integer NOT NULL DEFAULT 0 CHECK (projects_since_last_dream >= 0),
     last_dream_at timestamptz,
     last_dream_project_id text,
     revision integer NOT NULL DEFAULT 1,
     actor_id text NOT NULL,
     correlation_id text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
     updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
     PRIMARY KEY (tenant_id, team_id),
     FOREIGN KEY (tenant_id, team_id) REFERENCES teams(tenant_id, id)
   );
   ```
   - `playbook_md` 严格限制 `<= 2,000` 字符（以 `\n§\n` 分隔条目，与个人 `bounded_memory` 操作语义对称）。硬容量上限迫使 Leader 在做梦时只能保留跨领域通用的团队协作铁律，淘汰具象业务细节。
   - `shared_assets` 存储团队级通用小工具/模板（路径匹配 `^(?:templates|scripts|references)/[A-Za-z0-9._/-]+$`，单团队总字节上限 `128KB`）。每当该团队接管任何新项目调用 `vfs.ensureProjectInitialized` / `materializeProjectInputs` 时，自动将 `shared_assets` 物化进项目沙箱 `team-assets/` 目录！

2. **成员编制层级字段 `member_profiles.roster_tier`**：
   ```sql
   ALTER TABLE member_profiles
     ADD COLUMN roster_tier text NOT NULL DEFAULT 'core'
     CHECK (roster_tier IN ('core', 'ephemeral_fork'));
   ```
   - 语义与并行扩容统一：
     - 人工通过 `hireMember` 招募的常驻成员、团队初始化种子成员（`seed-blank-worker:*`）及团队固定 Leader 默认为 `'core'`；
     - `Repository.fork` 在并行扩容分裂出的子成员，在 `inheritMemberPersonaOnForkTx` 中标记为 `roster_tier = 'ephemeral_fork'`；
     - **修正 `ready-set.ts` 并行白板扩容路径**：将 `dispatchReadySet`（`ready-set.ts:487-504`）中因并发超出空闲白板人数而创建的临时白板成员，由无母体的 `hireMember('auto-blank-worker:...')` 统一改为基于原候选白板成员的 `repo.fork(...)`（天然具备 `parent_member_id` 与 `roster_tier = 'ephemeral_fork'`）；
     - 迁移回填：既有数据库中满足 `role = 'member' AND (parent_member_id IS NOT NULL OR hire_request_id LIKE 'auto-blank-worker:%')` 的历史并发扩容成员一律初始化为 `'ephemeral_fork'`，其余为 `'core'`。
   - 排班优先级联动（`apps/harness/src/dispatch/ready-set.ts`）：空闲专长匹配得分相同时，优先选择 `roster_tier === 'core'` 的常驻成员，避免新项目抢占待归并的临时分身。

3. **不可变做梦审计账本 `team_dream_ledger` 与 `member_skill_ledger` 动作扩展**：
   - `member_skill_ledger` 的 `action` CHECK 约束扩展支持 `'dream_harmonize'`（做梦去方言修剪）与 `'dream_merge'`（分身技能合流至母体）；
   - 新建 `team_dream_ledger`（挂载 `immutable_record()` 触发器），完整记录每次做梦对团队公约、成员技能与分身编制的改动及理由，供前端团队主页透明展示。

#### 5.4.2 触发状态机：NREM 确定性过滤 → REM `__team_dream__` 会话
在 `apps/harness/src/leader/team-dream.ts` 新增 `tickTeamDreams` 与 `settleTeamDreams`，挂载于 `main.ts` 控制循环（紧随 `tickLeaderDeliveries` 之后）：

1. **前置就绪条件（与 `AcceptProject` 及多轮交付兼容）**：
   - 项目 `P` 为 `sandbox_v1` 且 `lifecycle === 'active'`（遵循与 `self-evolution.ts`、`delivery.ts` 相同的生命周期围栏：若项目已被用户显式执行 `AcceptProject` 冻结归档，则不在该项目投影上新开工作项；而 `__team_dream__` 运行期间持有可写尝试时，`run-view` 保持 `delivery_ready = false`，结项收口后再放开 `AcceptProject`）；
   - 项目 `P` 存在一条尚未被做梦消费的最新 `project_delivery_published` 事件（以该事件的 `attempt_id` 作为幂等键 `source_delivery_attempt_id`，使得同一 Plane 项目在用户后续追加需求产生第二轮交付时也能再次按增量触发做梦）；
   - 项目 `P` 当前无任何 `writable` 尝试，且无在途 `__team_dream__` 尝试。

2. **NREM 确定性过滤（按交付波次增量统计，零 Token 判断是否需要做梦）**：
   取该项目上一次 `team_dream_completed` 或 `team_dream_skipped` 事件的 `seq` 作为水位游标 `last_dream_seq`（首次为 `0`），仅统计 `seq > last_dream_seq` 的本波次增量指标与团队当前分身数：
   - `replan_count`：`seq > last_dream_seq` 的 `plan.recorded` 事件数（若 `last_dream_seq === 0` 则减 1 排除首次立项规划）；
   - `rework_count`：`seq > last_dream_seq` 的 `leader_review(decision='rework')` 次数；
   - `failure_count`：`seq > last_dream_seq` 的 `worker_failure_reflection_completed` 次数；
   - `ephemeral_fork_count`：团队 `T` 当前 `lifecycle = 'active' AND roster_tier = 'ephemeral_fork'` 的成员数。

   **唤醒规则**：
   - 若 `replan_count === 0 && rework_count === 0 && failure_count === 0 && ephemeral_fork_count === 0` 且 `team_playbooks.projects_since_last_dream + 1 < 3`：
     → 属于零摩擦顺风局且未到定期整编周期。宿主直接在事务内将 `projects_since_last_dream + 1`，写入 `team_dream_skipped { source_delivery_attempt_id, reason: 'clean_run_below_cadence' }`，**不启动任何大模型会话**。
   - 否则（存在任何协作摩擦、存在待归并临时分身、或已累计满 3 个项目）：
     → 使用 `planReservedWorkitem` 声明保留工作项 `TEAM_DREAM_WORKITEM_ID = '__team_dream__'`（`role_intent = 'team_dream'`），通过 `claimLeader(..., 'direct_execution')` 分派给该团队的固定 Leader！

---

### 5.5 `__team_dream__` 会话的输入摘要与三把手术刀工具

Leader 在 `team_dream` 角色下**不读取海量原始会话快照**，而是接收宿主在 `ContextManifest.project_context.dream_digest` 中精准提炼的结构化《组织摩擦与演进摘要》：
1. 当前 `Team Playbook` 全文（含字符水位 `[XX% — N/2,000 chars]`）与 `shared_assets` 文件列表；
2. 本项目摩擦账单：所有中途重规划（rev > 1）的 `rationale`、所有 `rework` 的评审理由、所有失败复盘的 `failure_category` 与 `root_cause`；
3. 本项目技能演进清单：`member_skill_ledger` 中 `source_project_id = P` 的全部新增/修改记录；
4. 团队编制与分身谱系表：列出所有 `core` 成员与所有 `ephemeral_fork` 临时分身（标注其 `parent_member_id`、当前是否被并行项目占用 `occupied`、以及该分身相比母体新增或修改了哪些 `slug`）。

#### `team_dream` 专属工具白名单（`SANDBOX_ROLE_TOOL_MATRIX.team_dream`）
仅签发以下 5 个受控工具（全部经 `/internal/leases/:id/dream/*` 验证 `ownedLease`、`role === 'leader'` 且目标成员同属一个 `team_id`）：

| 工具名 | 职责与安全护栏 |
|---|---|
| `view_team_skill` | `{ member_id, slug, file_path? }`：只读查看本团队任意成员的 `SKILL.md` 或附属脚本全文（不递增 `use_count`），供修剪与合并前精确比对。 |
| `manage_team_playbook` | 维护团队有界公约与共享模板：① `playbook_ops`（`add` / `patch` / `remove` / `rewrite`，原子校验 `<= 2,000` 字符与 `scanHermesContent`，超限返回 `overflow_chars` 逼迫合并抽象）；② `asset_ops`（`write_file` / `remove_file` 维护 `shared_assets` 通用模板，总大小 `<= 128KB`）。 |
| `harmonize_member_skill` | `{ member_id, slug, old_string, new_string, file_path?, file_content?, reason }`：对本团队成员存在“方言硬编码”的 `SKILL.md` 或附属文件做靶向去耦补丁。护栏：若目标技能 `locked = true`（管理员锁定）则拒绝修改；通过 `scanHermesContent` 扫描；写入 `member_skill_ledger(action='dream_harmonize')` 与 `team_dream_ledger`。 |
| `consolidate_fork_member` | `{ fork_member_id, decision: 'merge_and_retire' \| 'promote', target_member_id?, skills_to_merge?, merged_skills?, promoted_display_name?, promoted_bio?, reason }`：<br/>• **`merge_and_retire`**：校验目标为 `ephemeral_fork`。若该分身当前被另一并行项目占用（存在未释放 `binding`），返回 `{ ok: false, deferred: true, reason: 'member_currently_occupied' }` 留待下次做梦处理。确定合流目标常驻成员：优先沿 `parent_member_id` 向上追溯首个 `active` 的 `'core'` 祖先，若无（如历史 `auto-blank-worker`）则使用显式传入的同团 `core` 成员 `target_member_id`。<br/>  **三方 SHA-256 冲突保护（防静默覆盖母体并发成果）**：对每项待合流技能 `slug`：① 若目标成员尚无该 `slug`，直接创建（记 `dream_merge`）；② 若目标成员已有该 `slug` 且其当前 `content_sha256` 等于分身 `fork_inherit` 账本记录的基线哈希（说明母体未并发改动），直接快进更新；③ 若母体与分身在分叉后**双边均修改了同一 `slug`**：若调用方已在 `merged_skills` 中显式提供了融合后的 `content`（及可选 `supporting_files`）则写入该融合版本，否则返回 `{ ok: false, status: 'skill_merge_conflict', conflicts: [slug] }`，提示 Leader 先调用 `view_team_skill` 阅读双方差异并在 `merged_skills` 中提交融合文本。全部技能合流完成后调用 `retireMember` 将临时分身置为 `retired`。<br/>• **`promote`**：当分身演化出了母体与现有核心成员均不具备的**全新领域专长**时，保持 `members.parent_member_id` 血缘不变，将其 `member_profiles.roster_tier` 更新为 `'core'`，并更新规范化的专长名称与 `bio`，正式纳入核心常驻编制！ |
| `complete_team_dream` | `{ summary }`：提交本次做梦整编总结，生成 `team_dream:<digest>` 证据结束会话。宿主在 `settleTeamDreams` 中将 `projects_since_last_dream` 归零、更新 `last_dream_at` 并记录 `team_dream_completed { source_delivery_attempt_id }` 事件。 |

**预算与容错边界（设计取舍）**：
- `team_dream` 预算默认设为 `maxTurns: 12`、`maxToolCalls: 24`、`timeoutMs: 300_000`；
- 若 `__team_dream__` 会话因上游网关异常失败，**绝不回滚或阻塞已完成的 `__leader_deliver__` 项目交付结论**——最多自动重试 1 次，仍失败则记录 `team_dream_failed` 留待下一项目结项时合并整编。

---

## 6. 已由用户拍板的核心决策（User Decisions）

1. **整体机制采用「日间契约 + 夜间做梦」双闭环**（`dual_loop`），并结合 **NREM 按需唤醒过滤**（有摩擦 / 有临时分身 / 或满 3 个项目触发），保证完全领域无关且顺风局零冗余开销。
2. **并行分身采用「合流回母体并退役 + 全新领域专才例外转正」策略**（`merge_and_retire` with specialist promotion），兼顾团队编制精干与新能力涌现。
3. **发布工作项采用「轻量可选契约文件引用 + 可选自检命令」**（`lightweight_refs_and_check`），简单任务留空不填，复杂合流任务通过 `contract_refs` 与 `verify_command` 实现沙箱内左移自检。

---

## 7. 留给实施阶段的工程细节（Left to the Builder）

以下细节不影响架构语义与外部行为，由实施工程师按代码库惯例直接决定：

1. **UI 展示增量**：在现有团队详情页 / 组织广场（`apps/harness/src/product-experience/surface.ts` 及 `plane-fork` 团队抽屉）中，以只读卡片或折叠面板展示当前团队的 `Team Playbook` 水位条与最近 10 条 `team_dream_ledger` 整编记录，并在默认专长画廊中过滤掉已 `retired` 的历史分身（在成员血缘树中仍以“已归并退役”徽标保留展示）。
2. **`verify_command` 输出截断格式**：当 `stdout + stderr` 超过 `8KB` 时，保留头 `2KB` + 尾 `6KB`（因断言报错栈通常在末尾）。
3. **Fixture 模式下的确定性仿真**：在 `FakePiEngine`（`apps/worker/src/engine.ts`）中为 `role_intent === 'team_dream'` 补充确定性测试桩（自动合并 `ephemeral_fork` 并写入一条示例团队公约），供端到端集成测试验证闭环。
