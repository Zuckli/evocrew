# 面向用户的 Worker 终局交付、同会话指导/广播与团队归档系统设计

- **状态**：已批准（2026-08-27）
- **日期**：2026-08-27
- **背景复盘**：早期长研究项目交付质量根因剖析
- **关联文档**：
  - [`docs/architecture/plane-integration-architecture.md`](./plane-integration-architecture.md)
  - [`docs/architecture/worker-self-evolution.md`](./worker-self-evolution.md)
  - [`docs/architecture/living-contracts-and-team-dream.md`](./living-contracts-and-team-dream.md)

---

## 1. 问题本质与设计意图（Intent & Why）

对早期长程调研项目产出的《项目交付报告》进行全链路取证后，暴露出系统在「职责分工、内外表达边界、过程纠偏机制、渲染管线与组织生命周期」五个维度的耦合缺陷：

1. **Leader 越位干活且丧失专长进化**：
   原先最终交付报告由固定 `Leader` 通过保留工作项 `__leader_deliver__` 亲自撰写。Leader 既不走 `worker_reflection` 沉淀技能，又被提示词误导成“工程监理盘点子任务验收结论与资产索引”，导致产出一份充斥内部元数据的工程验收账单，而团队也永远无法培养出专门负责「面向用户成果合成」的专长 Worker。
2. **内部白盒符号直接泄漏到最终读者视图**：
   Worker 之间用于并行对齐的台账代号（`[F-13][R-10]`、`GAP-06`、`GT-01`）、自检脚本与日志本应只留在「项目成果」页面供白盒复盘，但系统缺少一道面向人类用户的「编译脱壳边界」，导致内部外键与反常识分档（如把姓名、学历标为“不可归因”）原样暴露给终端读者。
3. **缺乏同会话指导与微调广播，动辄重规划换人**：
   当 Leader 发现交付物违规打回，或用户临时微调需求时，系统缺乏让**原 Worker 在原会话（保留对话树与沙箱写层草稿）中接收改进意见或实时 `steer` 插话**的能力，导致上下文丢失或重规划制造重复工作项（叠加 Plane 队列单项目配额卡点，曾引发 11 项旧计划与 6 项新计划混跑成 17 项）。
4. **Markdown 伪渲染器打碎表格与格式**：
   `renderDeliveryReportHtml` 仅用 30 行字符串切分处理标题和无序列表，将全部 Markdown 表格、代码块与加粗打碎成裸文本 `<p>| ... |</p>`，并在页尾强塞百余条 SHA-256 哈希列表。
5. **自进化八股化与缺少团队级归档封存**：
   多轮同质项目把特定体裁规则写进 `team_playbooks`，且系统缺少将已污染团队整体归档封存（保留历史复盘、彻底隔离后续派单与活跃人才库）的一等公民机制。

---

## 2. 核心设计原则与反目标

### 2.1 核心原则
1. **对内白盒自由，对外强制讲人话**：中间工作项文件允许使用契约代号与校验脚本（留存在「项目成果」中心承载白盒化理念）；凡面向用户的出口（Leader 对话解释 + 最终《项目交付报告》）必须 100% 脱壳为自然可读成品。
2. **Leader 纯调度把关，Worker 承担终局交付并自进化**：Leader 只做拆解、指派、指导（Steering/广播）、验收打回与夜间团队整编，绝不亲自写业务文件或报告；最终交付报告由 Worker 完成并经 Leader 验收后触发 `worker_reflection`，培养团队专职「交付合成专家」。
3. **同人同会话连续纠偏，严格有界防死循环**：评审打回、定向指导与微调自检一律优先回到原负责 Worker 的同一连续会话与写层草稿中完成；打回次数与广播触发条件均由宿主代码强制设限。
4. **100% 领域无关**：所有门禁、提示词与渲染逻辑同等适配调研报告、数据分析与代码研发项目。

### 2.2 反目标（Anti-Goals）
- 严禁在没有用户新消息时由 Leader 自发向在途或已分配 Worker 发送全局通知或 Steering 骚扰；
- 严禁将 180° 目标反转或结构大改伪装成全局微调通知（大改必须走 `propose_plan` 重新经过用户确认门禁）；
- 严禁无休止打回导致死循环（单工作项评审打回硬上限 `MAX_REVIEW_REWORK_ROUNDS = 2`）；
- 严禁删除历史项目 `60680ef7` 或归档团队的任何复盘数据，也绝不允许归档团队及其任何成员被后续项目匹配。

---

## 3. 六层系统架构设计

### 3.1 第一层：Leader 纯调度化 + Worker 终局交付与专长养成
1. **规划期终局交付节点**：
   - Leader 在 `propose_plan` 拆解 DAG 时，末端收口工作项（单任务项目即为该唯一任务）设置 `is_final_delivery: true`（宿主对唯一汇点或显式标记项启用 `publish_project_delivery` 工具）。
   - 该工作项按体裁自适应产出最终用户成果：
     - **研究/方案/写作类**：融合全部上游分片，输出结构完整、叙事连贯、零内部代号的可读正式报告全文；
     - **软件开发/数据分析类**：输出面向用户的清晰开发/分析结论、关键发现、运行使用指南与已知边界。
2. **兜底自动补建交付工作项（派给 Worker 而非 Leader）**：
   - 若用户手动在 Plane 删改工作项导致全部业务项 `accepted` 后仍无 `project_delivery_published`，`tickLeaderDeliveries` 自动创建一个由 **Worker** 执行的终局交付工作项（经 `ready-set` 优先匹配具备交付合成专长的 Worker，无则指派空闲白板 Worker，**绝不派给 `team.leader_id`**）。
3. **验收回写与技能沉淀**：
   - 终局交付 Worker 提交后，必须经过 `ModelLeaderReviewer` 验收（重点审查可读性、完整性与零内部黑话）；
   - 验收 `accept` 后，宿主自动将其发布的报告回写至 Plane Pages、`DELIVERY_REPORT.md` 与项目描述摘要，并正常调度 `worker_reflection` 让该 Worker 沉淀/升级交付合成类 `SKILL.md`。

### 3.2 第二层：同会话连续改进、写层草稿继承与有界打回门禁
1. **草稿无损继承**：
   - `reviewSettledResult` 判定 `rework` 时，不再直接丢弃尝试写层，而是将 `carry_over_attempt_id` 指向刚结束的 `attempt_id`、`preserve_drafts = true`、`last_review_feedback` 写入具体评审意见，递增 `review_rework_count`；新尝试挂载写层拷贝完草稿后再隔离旧写层。
2. **原会话对话续接（`buildTurnPrompt`）**：
   - 当 `workitem_execution` 检测到 `hasRestore === true` 时，不再重发首次开工通用模板，而是将 `last_review_feedback` / `leader_directive` / `self_check_broadcast` 组装成结构化主管指导消息送入原 Pi 会话，使同一 Worker 顺着既有记忆与文件原地修改。
3. **防死循环硬上限**：
   - `MAX_REVIEW_REWORK_ROUNDS = 2`。评审器仅对核心缺失、跳过自检或最终报告不可读等实质硬伤打回；当 `review_rework_count >= 2` 时，只要提交了非空有效产物即强制收敛放行。

### 3.3 第三层：实时 Steering 注入（`direct_worker`）与受控全局微调广播（`broadcast_team_notice`）
1. **数据库支撑（迁移 `014`）**：
   - 新增 `attempt_steers` 表：记录待投递给运行中尝试的实时插话消息（含 `source_kind`、`message`、`delivered_at`）。
2. **四重宿主硬护栏**：
   - **护栏 1（仅限用户新消息唤醒）**：`ExecutionHarness.createAttempt` 计算 `has_user_message_wake`（当次唤醒邮箱含真实用户消息或外部评论，且项目已有已规划工作项）。仅当 `has_user_message_wake === true` 时，`leader_decision` 工具表才挂载并允许调用 `direct_worker` 与 `broadcast_team_notice`。
   - **护栏 2（防 180° 大转弯互斥）**：同一轮 Leader 会话中，`propose_plan`（用于拓扑结构变更或大方向调整）与 `broadcast_team_notice` 严格互斥；广播单条 `<= 500` 字、单轮最多 `1` 条、单项目累计最多 `5` 条。
   - **护栏 3（在途 Worker 实时 `session.steer`）**：
     - 新增内部租约端点 `POST /internal/leases/:id/steers`（拉取未投递消息并原子确认已读）；
     - `PiWorker` 每 `1.2s` 轻量轮询，收到消息后立即调用 `PiSdkAdapter` 暴露的 `session.steer(...)`，并发射 `worker.steered` 事件至实时流。
   - **护栏 4（已完成 Worker 快速自检防雪崩）**：
     - `direct_worker` 指向已完成项时：用原 `member_id` + 原会话快照重开增量修改；
     - `broadcast_team_notice` 落地时：对在途 Worker 插入实时 `steer`；对待启动项挂载广播上下文；对已 `accepted` 的上游业务项以 `reopen_mode = 'broadcast_self_check'` 重开原人原会话自检（每条广播每项限 1 次）。`ready-set` 对处于 `broadcast_self_check` 的上游**不中断已在运行的下游任务**，仅让未启动的终局交付节点等待上游自检重新确认 `accepted`。

### 3.4 第四层：面向用户脱壳门禁 + 自进化反八股治理
1. **`publish_project_delivery` 确定性脱壳检查器**：
   - 检测内部台账引用簇（如连续 `[F-01][R-03]`、`[Cn-01]`、`GAP-01`）、宿主保留词（`__leader_`、`__reflect__`、`plan_digest`、`sha256:`）等工程黑话；首次命中返回结构化整改说明要求当场脱壳重写（连续 2 次可附理由放行防死锁）。
2. **自进化反八股**：
   - `worker_reflection` 改为按需提炼（常规执行若既有技能已覆盖可直接收口，无需每单强行新建/膨胀技能）；
   - `Team Playbook` 与 `team_dream` 明确禁止写入特定任务体裁的分档词表、台账列头或自检章节模板。

### 3.5 第五层：Plane 队列定向刷穿与全保真 Markdown 渲染
1. **`PlanePmAdapter.flush` 支持定向项目刷穿**：
   - 新增 `{ targetProjectId, perProjectCap }` 参数，在 `confirmProjectPlan` 与最终交付回写时一次性刷穿目标项目的挂起任务，确保 `superseded` 废弃工作项及时在 Plane 归入 `cancelled`，并在未映射恢复分支中拦截终态复活。
2. **完整结构化渲染**：
   - 重写 `renderDeliveryReportHtml`：完整支持 GFM 表格（输出契合 Plane ProseMirror Schema 的 `<table><tbody><tr><th><p>...</p></th>...`）、围栏代码块、多级标题、引用块、有序/无序列表、分隔线及行内加粗/斜体/代码/链接，移除页尾机械追加的资产哈希与技能列表；
   - 同步补齐 `plane-fork` `AssetCenter` 在线阅读器的行内 Markdown、引用与分隔线渲染。

### 3.6 第六层：一等公民团队归档（Team Archive）与存量环境封存
1. **归档接口与状态流转**：
   - 新增幂等接口 `POST /v1/teams/:teamId/archive`（Harness `POST /internal/teams/:teamId/archive`）：校验无未释放运行绑定后，将 `teams.lifecycle` 更新为 `'retired'`（UI 展示为「已归档」），100% 保留团队成员、技能账本、公约与历史项目供复盘。
2. **全链路匹配硬隔离**：
   - 在 `selectOrInitializeTeamForProject`、`CreateProject`（`core.ts`）、Superagent（`decisions.ts`）、`bootstrap.ts`、跨成员记忆检索（`memory.ts`）中强制要求 `teams.lifecycle = 'active'`；归档旧团队后，新建项目自动初始化全新团队、全新 Leader 与全新白板 Worker。
3. **Teams 广场与详情页展示**：
   - `GET /internal/teams/directory` 的活跃 KPI 与「活跃专长人才库 (`specialists`)」严格排除已归档团队及其全部员工，仅在团队卡片列表中保留展示（排在活跃团队之后，标注「已归档」徽标）；团队卡片与详情页支持归档操作与封存态只读提示。
