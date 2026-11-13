# 组织自进化 v2.4 演进设计：段-级晋升体系、Worker 自主交接合岗与两层做梦机制

- **状态**：已定稿并全量实现验收通过（2026-11-08）
- **日期**：2026-11-08
- **实证来源**：`v23-en50`（DRB-51..55 五题全链路法医审计，Postgres `harness_drb_v23_en50`）× 官方 OpenAI `gpt-5.5` 六臂同口径评测（v2.3 / v2.2 / v2.1 / v2.0 / v1 / Step0）
- **关联文档**：
  - [`docs/architecture/org-self-evolution-v2.2-clean-signal-and-memory.md`](./org-self-evolution-v2.2-clean-signal-and-memory.md)
  - [`docs/architecture/org-self-evolution-v2.1-hermes-alignment.md`](./org-self-evolution-v2.1-hermes-alignment.md)
  - [`docs/architecture/org-self-evolution-v2.md`](./org-self-evolution-v2.md)

---

## 1. v2.3 实证成绩与法医审计发现

### 1.1 v2.3 核心基线改动（已完成并验证）
1. 彻底净化 `ProjectHealthReport`：移除全部耗时、并发、串行比、工具调用数等速度诱导指标。
2. 彻底关闭 `leader_management_lessons`（保留历史 DB 迁移，移除全部路由、工具、查询与 Prompt 注入）。
3. 落地极简纯粹白板机制：`zero_preseed`（0 预置白板）+ `always_fresh_hire`（按需现雇无限全新白板，不复用、不 fork 白板）+ `retire_if_no_skill`（仅长出技能转正留队，反思后仍 0 技能自动退役）。

### 1.2 DRB-51..55 六臂官方 `gpt-5.5` 同口径评测结果（N=5）
- **v2.3 Overall = `55.31%`**（Comp `55.28%` / Insight `57.64%` / InstFol `53.75%` / Readability `50.90%`）
- 相对对比：
  - vs v2.2（`54.34%`）：**`+0.97pp`**
  - vs v2.1（`54.45%`）：**`+0.85pp`**
  - vs v1（`54.89%`）：**`+0.42pp`**
  - vs v2.0（`55.18%`）：**`+0.12pp`**
  - vs Step0（`55.43%`）：`-0.12pp`（其中 Insight `57.64%` > Step0 `57.57%`，Readability `50.90%` > Step0 `50.12%`）
- 同领域复用验证（DRB-55，与 DRB-54 同属量化领域）：5/6 工作项复用已有专才 + 1 名按需新雇白板（`叶蓁`），白天 `skill_view` 调用 9 次，得分 **`56.23%`** 居六臂第一（超越 Step0 `55.10%` `+1.13pp`、v2.2 `54.15%` `+2.08pp`）。
- 三层脱壳泄漏 L0/L1/L2 全 `0`，`leader_lessons_active = 0`，`ephemeral_forks_created = 0`。

### 1.3 法医审计暴露的 5 个问题
1. **编制按单题 WBS 粒度快速膨胀**：5 道同领域（Finance & Business）题累计按需现雇 16 名白板，16/16 均在首次反思里写技能转正（0 人自动退役），夜间做梦仅合岗 1 次（DRB-52 `林墨 → 乔木`），5 题后常驻专才已达 **15 人**（其中 8 人自毕业后 `skill_uses = 0`），出现大量单题子步骤窄岗（如 DRB-51 一题生出 4 个日本银发子岗；DRB-52 的 `乔木` 与 `苏砚` 同为一手文献考据却未合并）。
2. **Leader 代合并技能存在机制缺陷**：
   - `prune_team_skill(merge)` 仅有 `merged_content` 参数，无法整理 `supporting_files`（仅浅合并），导致 Leader 合并 `林墨 → 乔木` 时被迫把两份 `SKILL.md` 全塞进主文件（暴涨至 12,533 字）；
   - `pruneMemberSkill` 的 `UPDATE member_skills` 未同步更新 `normalizeSkillMarkdown` 解析出的 `name / description / category / tags` 列；
   - 由不掌握一线手艺细节的 Leader 直接代写合并后的技能，天然面临“要么丢细节、要么囫囵吞枣全拼进去”的两难。
3. **主 `SKILL.md` 逐题堆砌变体章节**：`虞山` 的 `report-final-integration` 在每题反思中既写 `references/<variant>.md`，又同步往主 `SKILL.md` 里 `patch` 一整节 `## Variant`，5 题 19 版膨胀至 17,776 字。
4. **`merge_and_retire` 漏归档源成员工作笔记（代码 Bug）**：`packages/db/src/persona.ts` 在合并退役时只归档了源成员 `member_skills`，未归档 `member_notes`，导致已退役的 `林墨` 名下残留 `status='active'` 的重复笔记。
5. **DRB-55 触发 90 分钟整项目超时中断**：`温言` 在建模与报告均完工后的收尾核对阶段陷入“正文数字 ↔ 生成表”非收敛循环，单次执行跑了 58.6 分钟（141 次 tool calls）仍不断续租，直到外层 90 分钟超时强杀才在重启回收租约后触发 `__fail_reflect__` 自愈（自愈后仅 2 分 24 秒交卷）。

---

## 2. v2.4 已拍板架构决策（锁定清单）

### 决策 1：专才「段-级」晋升体系（Leader 仅可见「段」，不可见「级」）
- **数据模型与换算**：
  - 在 `member_profiles` 新增整数列 `rank_level`（`NOT NULL DEFAULT 1`，`>= 1`），仅对已转正常驻专才（`core`）生效；空白板不赋段级。
  - **每段 3 级**：
    - `rank_level = 1, 2, 3` → `1-1`, `1-2`, `1-3`（**1 段**）
    - `rank_level = 4, 5, 6` → `2-1`, `2-2`, `2-3`（**2 段**）
    - `rank_level = 7, 8, 9` → `3-1`, `3-2`, `3-3`（**3 段**）
    - 通用公式：`rank_tier = Math.floor((rank_level - 1) / 3) + 1`，`rank_sublevel = ((rank_level - 1) % 3) + 1`，内部/前端完整标签 `${rank_tier}-${rank_sublevel}`。
- **信息可见性严格隔离（硬规则）**：
  - **后端代码、数据库、审计日志及未来前端 UI**：保留并维护完整的 `rank_level`（`段-级`，如 `1-1`、`1-3`、`2-1`）。
  - **注入给 Leader 的全部视角**（`# 全队能力名片`、`inspect_member_dossier`、`Team Dream` 团队快照等）：**只展示「段」（如 `1段`、`2段`、`3段`），绝不暴露「级」**，避免 Leader 在选人或合岗时被同段内的细微级差干扰。
- **合岗方向约束（Prompt 告知 + 后端强校验）**：
  - **同段内（`rank_tier(src) === rank_tier(target)`）**：允许自由取舍（任意成员可作为留任者或被合并者）。
  - **跨段（`rank_tier(src) !== rank_tier(target)`）**：**只允许低段向高段合并**（必须满足 `rank_tier(src) < rank_tier(target)`）；反向合并（如 2 段并入 1 段）由后端直接报错拦截（`cross_tier_merge_direction_forbidden`）。
- **升级结算规则（已确认）**：
  - 每次合岗交接成功完成后，留任专才**按自身当前等级稳健升 1 级**（`rank_level = target.rank_level + 1`，即 `1-1 → 1-2`，`1-3 → 2-1`）。
  - 无论是单次 `N 合 1`（一次吸收多名同事），还是同段内低级留任吸收高级，均统一按「本次合岗完成 → 留任者自身 `rank_level + 1`」结算（不跳段）。

---

### 决策 2：权责解耦的「Worker 自主交接与能力晋升」合岗闭环（支持多组并行）
核心理念：**Leader 只管组织拓扑与角色期望，手艺筛选与融合完全由留任 Worker 自主完成；合并本质上是留任 Worker 的一次能力晋升。**

1. **阶段 1：Leader 发起合岗交接计划（不做手艺代写、不提前退役）**
   - Leader 在做梦阶段调用 `manage_team_roster` 发起合岗组，原生支持 **N 合 1**，且同一轮做梦可发起**多组互不交叉**的合岗：
     - `target_member_id`：留任并晋升的专才 ID；
     - `source_member_ids: string[]`：1 至 N 名待并入的源专才 ID；
     - `role_expectation`：**仅填写 Leader 对该留任专才在未来工作中期望支持的内容/角色定位**；严禁由 Leader 细粒度指手画脚（如具体看重哪块互补、删哪条技能、如何抽范式），这些全部留给留任 Worker 自行判断；
     - `reason`：简短组织整编理由（记入审计账本 `team_dream_ledger`，不作为技术微操传给 Worker）。
   - 后端校验：同轮各组的 `target_member_id` 与所有 `source_member_ids` 两两互不交叉；全部为本队活跃 `core` 专才；每名源成员均满足 `rank_tier(src) <= rank_tier(target)`。
   - 此时**仅落盘待执行的交接组**，绝不立刻拷贝技能或退役源成员。

2. **阶段 2：Harness 并行唤醒各组留任 Worker（专属角色 `worker_merge_absorption`）**
   - `__team_dream__` 结算后，Harness 为每组合岗创建保留工作项 `__merge__:<group_id>`，**多组同时派发到 Worker 池并行执行**。
   - **专属只读交接 VFS（`handover/`）**：在留任 Worker 的沙箱工作区挂载只读目录，完整展开所有待并入同事的历史成果：
     ```text
     handover/
       LEADER_EXPECTATION.md       # 仅含 Leader 对你未来角色的期望（role_expectation）与待交接同事列表
       sources/
         <花名>__<短ID>/
           PROFILE.md              # 同事 bio、specialty_tags、历史承接项目
           skills/
             <slug>/
               SKILL.md
               references/...      # 完整附属参考文档、脚本与模板
               scripts/...
               templates/...
           notes/
             <note_id>.md          # 同事全部活跃工作笔记原文、topic、tags、命中数
     ```
   - **工具集边界（从机制上杜绝凭空自创）**：
     - 开放只读检索工具：`ls`、`read`、`find`、`grep`（**不开放** `anysearch`、`academic_search`、`deep_read`、`bash` 等外部联网/执行工具）；
     - 开放个人知识与画像维护工具：`skills_list`、`skill_view`、`skill_manage`、`notes_search`、`note_manage`、`memory_manage`、`update_persona_summary`。
   - **专属「吸收与晋升」提示词铁律**：
     - 明确告知 `handover/sources/` 中的全部内容都是**同事在过去真实项目中亲手总结的经验**；
     - 引导留任 Worker 围绕 Leader 对自己的角色定位期望，自主判断哪些经验对自己的成长和支撑新角色真正有利：将其融入自己已有技能（含 `SKILL.md` 及 `references/`、`scripts/`、`templates/`）或按需新建技能，精选有价值的工作笔记纳入己用，舍弃重复或与自身成长无关的冗余内容，并调用 `update_persona_summary` 更新自己的对外画像；
     - **严禁自创内容**：必须完全基于自己与同事的已有经验做筛选、重组与融合，绝不凭空编造未出现在已有材料中的方法论、脚本、数据或案例。

3. **阶段 3：交接成功后的原子收口**
   - 某组 `__merge__` 成功结算后，Harness 在单数据库事务内原子执行：
     1. 留任专才 `rank_level = rank_level + 1`；
     2. 该组所有 `source_member_ids` 置 `lifecycle = 'retired'`，写齐 `member_lifecycle_events` 与 `team_dream_ledger`；
     3. 将源成员名下**所有 `member_skills` 与 `member_notes` 统一置为 `status = 'archived'`**（彻底修复源成员笔记遗留 `active` 的历史 Bug）。
   - 若某组 `__merge__` 执行失败，**绝不退役源成员**，保留原状并记录失败事件，保证资产零损失。
   - 项目间睡眠栅栏（`waitProjectSleepConsolidation`）同时等待 `__team_dream__` 及本轮派出的全部 `__merge__:*` 结算后再开启下一项目。

4. **`ephemeral_forks` 正式废除（见决策 5）**：日常并发路径不再产生临时分身，跨专才合岗交接成为团队唯一的成员融合机制。

---

### 决策 3：两层做梦机制 + 非引导式组织设计方法论
1. **第一层：单轮结项整编（`project_dream`，每项目交付后运行）**
   - 聚焦本轮上场成员、本轮刚从白板毕业的新专才、本轮临时分身（`ephemeral_forks`）与本轮协作摩擦（返工/失败/重规划），附带全队精简专才名片（仅显「段」不显「级」）供参照；
   - 可对当轮相关人员发起合岗交接、处置分身、必要时微调 Team Playbook。
2. **第二层：全局组织整编（`global_org_dream`）**
   - **触发条件（已确认，当前仅此一条）**：自上次全局组织整编完成以来，团队**净新增活跃常驻专才（`core`）数 `>= 5` 人**（即 `current_active_core_count - last_global_dream_core_baseline >= 5`；每次全局整编完成后刷新基线，团队初始化时基线为 `0`）。
   - 触发时该轮整编直接以 `global_org_dream` 模式运行，向 Leader 注入全队所有活跃常驻专才的完整组织图谱（仅显「段」不显「级」），同时覆盖当轮结项收尾与全队组织盘点。
3. **非引导式 Prompt 与中立方法论（硬原则）**：
   - **绝不出现任何诱导 Leader“必须减员 / 控人数”的提示词**；明确声明团队规模没有硬上限，**完全不做任何合并（0 合并）是完全正常且合理的选择**；
   - 仅向 Leader 阐明**能力边界（能做什么：发起 1 组或多组 N→1 交接晋升、保持现状、整理单人冗余技能、克制维护公约）**以及**中立的组织设计方法论**（如：区分单题临时步骤与跨题长期岗位、判断合并后是否能支撑更清晰的长期角色定位、遵循同段自由取舍与跨段低并高规则、不因某专才近期几题未上场而退役）。

---

### 决策 4：其他已确认的轻量改进与 Bug 修复
1. **`worker_reflection` 通用宏观提示**：仅补充一句克制的通用结构建议（主 `SKILL.md` 保持核心思路清晰、专题细则适合放进 `references/` 按需加载），不引入领域规则或低字数硬红线。
2. **明确 Bug 修复**：
   - 修复源成员退役时 `member_notes` 漏归档问题（统一在新交接原子收口与任何退役路径中归档源成员 `member_skills` + `member_notes`）；
   - 修复 `pruneMemberSkill(merge)` 未同步回写 `name / description / category / tags` 元数据列的问题。

---

### 决策 5：废除 `ephemeral_fork`，改为「同专才并发多路执行 + 个人演化按成员串行」
- **废除原因**：此前 `ephemeral_fork` 仅因 `001_up.sql` 的 `one_member_occupancy` 唯一索引强行限制“1 个 `member_id` 同时最多占 1 个未释放 `binding`”，导致同专才并行跑 2 路任务时必须克隆分身、维护 CoW 技能继承、再在做梦期由 Leader 做三方冲突合并。
- **新并发模型**：
  - **业务工作项并行**：允许同一活跃常驻专才（`core`）同时持有多个不同 `(project_id, workitem_id)` 的未释放 `binding`（仍保留 `one_work_owner` 保证每个工作项最多 1 位负责人）。每一路都有独立的 `binding_id`、`attempt_id`、`execution_leases`、Pi `SessionTree` 与 CoW 项目沙箱层，彼此完全隔离。
  - **个人演化任务按 `member_id` 串行**：同一 `member_id` 在任意时刻最多运行 **1 个自我演化类系统工作项**（`__reflect__:*`、`__fail_reflect__:*`、`__merge__:*`），通过数据库部分唯一索引 + 调度门禁双重保证。多路任务完成后，该成员的反思按序串行迭代（v1 → v2 → v3），天然零覆盖冲突、零合并成本。
  - **白板（`blank_slate`）**：仍坚持 v2.3 的 `always_fresh_hire`（按需为每个工作项现雇全新独立白板，绝不并发共用白板）。
  - **历史兼容**：保留底层跨团队显式 `forkMember` 能力与历史数据字段兼容性，但同项目/同团队调度彻底不再产生新的 `ephemeral_fork`，`team_dream` 与 `health-report` 移除日常分身处置负担。

---

### 决策 6：返工 / 中途续跑 / 失败重试的会话快照隔离铁律
- **返工（`review_rework`）与交付后微调（`leader_directive` / `broadcast_self_check`）**：保持现有机制——在同一 `binding_id` 下继承上一轮 `succeeded` attempt 的 `snapshot_ref`，恢复完整 Pi `SessionTree` 上下文记忆并保留沙箱文件，无损续跑。
- **运行中微调**：继续通过 `/internal/leases/:id/steers` 实时注入当前 `attempt`。
- **失败重试（`retry_same_worker`）**：在 `ExecutionHarness.createAttempt` 明确补齐硬铁律——**仅当 `prior.phase === 'succeeded'` 时才继承 `prior.snapshot_ref`；若 `prior.phase` 为 `failed` / `cancelled`，强制 `inheritedSnapshotRef = null`**，彻底杜绝失败或死循环污染对话树被带入下一轮重试（只保留沙箱已有文件 + `__fail_reflect__` 失败诊断摘要）。

---

### 决策 7：三维度单 `attempt` 运行时工程护栏（防死循环与墙钟失控）
面向 `apps/worker/src/sdk.ts` 与 `apps/worker/src/role-host.ts`，与现有「10 分钟静默超时」正交叠加，且保持纯客观运行时性质（不写入长期技能/笔记/健康报告，不施压压缩报告质量）：

1. **维度 1：单 `attempt` 墙钟硬熔断（Hard Wall-Clock Cap）**
   - `workitem_execution` / `direct_execution`：**40 分钟**（支持环境变量覆盖）
   - `leader_decision` / `leader_delivery`：**15 分钟**
   - `worker_reflection` / `worker_failure_reflection` / `worker_merge_absorption` / `team_dream`：**10 分钟**
   - 触发时发出 `engine.warning(code='wall_clock_budget_exhausted')` 并中止当前 `attempt`（不写污染快照），交由 `__fail_reflect__` → Leader 恢复机制接管（保留沙箱成品文件）。
2. **维度 2：一次性软提醒（One-Shot Soft Steering）**
   - 当 `workitem_execution` 到达墙钟上限的 **75%**（即 **30 分钟**）且尚未调用 `submit_deliverable` 时，通过 `session.steer(...)` 注入一次性客观提醒，提示距离硬超时仅剩约 10 分钟，优先收口并提交已有扎实成果（终局项同步发布），避免边缘核对死循环。
3. **维度 3：综合死循环哨兵（同参数 + 同工具 + 同状态无进展联合判定）**
   - **实质进展水位（Progress Watermark）**：以下任一成功即立刻重置无进展计数与计时器：① `write` / `edit` 成功，或 `bash` 执行后沙箱工作目录文件签名（路径 + mtime + size）确有变化；② `submit_deliverable` / `publish_project_delivery` / `skill_manage` / `note_manage` / `memory_manage` / `update_persona_summary` 等产出类工具成功；③ `anysearch` / `academic_search` / `deep_read` 使用此前未出现的新 query/URL 并取得返回。
   - **信号 A（精确同工具 + 同参数重复）**：在无实质写入进展状态下，完全相同的 `(tool_name, 规范化 args 摘要)` 累计重复调用达 **3 次 → 触发软提醒（`session.steer`）**；达 **5 次 → 触发硬熔断（`stagnation_loop_detected`）**。
   - **信号 B（同类只读/探测工具高频空转 + 长时间无实质进展）**：同一小类探测/核对工具（如 `bash` 无文件变更、`grep`、`read`、`find`、`ls`）连续无进展调用 **≥ 12 次且持续 ≥ 5 分钟 → 触发 1 次软提醒**；若软提醒后仍未恢复实质进展，继续空转 **≥ 8 次且再满 ≥ 3 分钟 → 触发硬熔断（`stagnation_loop_detected`）**。
   - 任一软提醒之后只要恢复实质进展，哨兵状态立即自动清零。

