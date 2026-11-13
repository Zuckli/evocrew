# 组织自进化 v2.2 演进设计：去人造红线、运行时稳态修复与缓存友好笔记目录

- **状态**：已定稿（实施中 · 2026-11-01）
- **日期**：2026-11-01
- **实证来源**：`v21-en50`（DRB-51..55 五题全链路法医审计）× 官方 OpenAI `gpt-5.5` 四臂同口径评测（Step0 / v2.0 / v1 / v2.1）
- **关联文档**：
  - [`docs/architecture/org-self-evolution-v2.1-hermes-alignment.md`](./org-self-evolution-v2.1-hermes-alignment.md)
  - [`docs/architecture/org-self-evolution-v2.md`](./org-self-evolution-v2.md)

---

## 1. DRB-51..55 四臂实证与法医审计发现

在官方 `gpt-5.5` 同口径评测下（DRB-51..55，N=5），v2.1 在组织自进化机制上已全面跑通（白天技能复用 `use_count = 14` 为 v2.0 的 3.5×，`notes_search = 19`，返工由前 3 题的 `1/2/2` 收敛至后 2 题的 `0/0`，可读性 Read `51.93%` 四臂最高，三层脱壳零泄漏）。

但全库事件流与会话快照法医审计定位出 **6 处必须根治的系统性问题**，其中既有底层运行时 bug，也有仍在扭曲无监督自进化方向的人造红线与上下文设计缺陷：

1. **【P0 Bug】`hasUnpairedToolCalls` 误杀 `stopReason='error'` 的残缺工具块 + Worker 吞错**：
   - DRB-55 主笔 `ae37a0c4` 在运行 31 分钟并已成功完成 `submit_deliverable` + `publish_project_delivery` 后，因中途某一轮上游网关异常产生了一条 `stopReason='error'` 的残缺 `toolCall`（该调用从未被执行，自然无配对 `toolResult`），在 `settle` 校验 `hasUnpairedToolCalls` 时被误判为 `snapshot_unpaired_tool_calls` 拒收；
   - 同时 `apps/worker/src/main.ts` 将非 `DomainError` 统一吞成 `execution_unavailable`，迫使系统额外空等 3m24s 租约超时并重跑 1,151s，单题墙钟飙至 `4,422s` 并误导 Leader 复盘归因。
2. **【P1 Bug】底层“纯 thinking / 空响应停机”消耗唯一业务续跑配额**：
   - `apps/worker/src/sdk.ts` 的 `agent.deliverable_continuation` 仅有 `limit=1`，且未区分“上游模型只吐 thinking / 空正文就 `stop`”的底层传输故障与“正常收尾忘调 `submit_deliverable`”的业务遗漏。DRB-52 中 `67b0fe28` 第 3 轮撞上 thinking-only `stop` 即耗光唯一配额，第 54 轮写完 54KB 正文再次撞上空停机，被判 `role_contract_unmet` 连续返工 2 次。
3. **人造速度/篇幅红线诱导系统性保守缩水（纯减法清除，不加反向补丁）**：
   - `apps/harness/src/leader/health-report.ts` 的 `PROJECT_WALL_TIME_WARN_SEC = 1800`、`wall_time_near_limit`、`serial_bottleneck` 与成员级 `slow_outlier` 告警透传给 Leader，诱导其在 5 题里反复把 `1800s` 当红灯、在管理经验库中自我锁死“压缩篇幅与缩窄分支”；
   - `apps/worker/src/role-host.ts` 的终局提示词还残留“严禁把多路草稿机械拼接成 4 万字以上臃肿文字墙”的硬数字红线。两者叠加使后 3 题终稿篇幅从 65K–122K 压到 ~50K，直接拖累 Comprehensiveness。
   - **设计铁律**：**纯减法清除所有透传给 Leader/Worker 的人造时间红灯与字数红线，绝不添加任何“禁止压缩字数”之类的反向补丁提示**，让组织自进化回归对用户任务质量的客观判断。
4. **经历（Notes）与手艺（Skills）分工不清 + 单一主编角色偏置**：
   - 审查成熟成员 5 份技能后发现，约 65% 为正交分析范式、~20% 为重复写的通用主编手艺、~15% 为单题经历/案例；同时 `role-host.ts` 的 DeepResearch v2 引导对终局工作项施加了“优先指派擅长长篇统稿专才”的单一主编偏置。
   - 应不设技能数量硬上限、不人为规定单/多主编，而是理顺 **`member_notes`（经历/案例速记与数据源门道，随项目自然增长）** 与 **`member_skills`（可复用手艺与稳定分析范式）** 的边界，移除终局单一主编偏置。
5. **人造身份占位标签污染纯净选人**：
   - 系统自动创建的储备成员仍使用 `储备成员 #N` / `Worker N` / `储备研究员 #N`，`drb2-roster.ts` 甚至使用 `...专家` 头衔。应全面恢复无偏置的普通中文人名池（团队内去重），迫使 Leader 仅凭真实能力画像与技能选人。
6. **`member_notes` 常驻目录的 KV-Cache 稳定度、容量上限与直读闭环**：
   - 认知上应采用 **Level-0 轻量目录常驻上下文 + Level-1 按需读取原文**（再认优于盲搜），而非让 Worker 先盲猜自己记过什么。
   - 但现有初版存在 3 个工程缺陷：① `worker_notes_digest` 与 `skills_catalog` 均按 `hit_count/use_count DESC, updated_at DESC` 排序，每次读取都会打乱目录顺序破坏跨会话前缀缓存；且 `role-host.ts` 把强动态的 `# 项目` 排在 `# 你的角色` 与 `# 规则` 之前；② 目录硬截前 12 条（查询 `LIMIT 20`），50 题后新笔记易被老高命中条目挤出视野；③ 目录渲染了 8 位短 ID，但 `notes_search` 工具不支持按 `note_id` 精准直读原文。

---

## 2. 详细设计与改造方案

### 2.1 运行时稳定性硬修复（P0 / P1）

#### P0：`hasUnpairedToolCalls` 忽略错误/中止消息 + 真实错误透出
- **`packages/domain/src/snapshot.ts`**：遍历 `active_leaf_id` 所在活跃分支时，若 assistant 消息的 `stopReason === 'error' || stopReason === 'aborted'`，直接跳过该消息内的残缺 `toolCall`（它们从未真正执行，不应被计为未配对调用）。正常 `stopReason`（`toolUse` / `stop` / `length` / 未标注）仍严格校验配对。
- **`apps/worker/src/main.ts`**：激活失败告警日志输出真实错误码与摘要（`DomainError.code` / HTTP 错误状态与服务端 `error` 字段 / `Error.message`），彻底停止吞错为模糊的 `execution_unavailable`。

#### P1：底层“纯 thinking / 空响应停机”自愈重试与业务续跑彻底解耦
- **`apps/worker/src/sdk.ts`**：
  - 在 `message_end` 订阅中精确识别最后一个 assistant 消息是否为 **empty/thinking-only stop**：`stopReason === 'stop'` 且 `content` 中**既无非空 `text` 块、也无 `toolCall` 块**（如仅含 `thinking` 块或空数组）。
  - 将后续续跑收拢为统一的有界循环，维护三个**独立计数器**：
    1. `lengthContinuations`（上限 `LENGTH_CONTINUATION_LIMIT = 2`）：处理 `stopReason === 'length'` 截断；
    2. `emptyStopContinuations`（上限 `EMPTY_STOP_CONTINUATION_LIMIT = 3`，环境变量可配）：处理任意角色遭遇的上游 thinking-only / 空响应停机，发出 `agent.empty_stop_continuation` 事件并触发简短中性恢复提示，**绝不消耗业务交付续跑配额**；
    3. `deliverableContinuations`（上限 `1`）：仅在非空正常停机且 `workitem_execution` 仍缺少 `deliverable:` 证据时触发 `agent.deliverable_continuation` 提醒补提交；若补提交过程中再次撞上 `length` 或 empty/thinking-only `stop`，循环仍可由底层自愈接住。

---

### 2.2 纯减法：移除人造红线（零反向补丁）

- **`apps/harness/src/leader/health-report.ts`**：
  - 移除 `PROJECT_WALL_TIME_WARN_SEC` 导出常量与 `ProjectHealthReport.wall_time_warn_sec` 字段（不再向 Leader 注入 `1800s` 时间警戒线）；
  - `evaluateDreamTriggers` 移除 `wall_time_near_limit` 与 `serial_bottleneck` 两个基于时长/串行度的人造触发器，仅保留：
    - `collaboration_friction`（重规划 / 返工 / 异常失败）
    - `ephemeral_forks_pending`（存在待归并分身）
    - `bloated_skill_detected`（单份 `SKILL.md` 超 24,000 字符需向 `references/` 分流）
    - `periodic_cadence`（定期复盘节奏）
  - `MemberHealthDiagnostic.anomaly_flags` 移除 `slow_outlier`，仅保留客观异常（`rework_in_project`、`failure_in_project`、`bloated_skill`）；
  - 客观事实字段（`project_wall_time_sec`、`avg_concurrency`、`single_node_serial_ratio`、`project_median_duration_sec` 等）保留用于数据库审计与观测报表，不贴任何红灯标签。
- **`apps/harness/src/leader/team-dream.ts` & `apps/worker/src/role-host.ts`**：
  - `team_dream` 引导语去掉针对“墙钟耗时 / 单点串行比例”的压速引导，聚焦拆解合理性、返工与失败根因、分身归并与技能内容聚类；
  - `SANDBOX_ROLE_DIRECTIVE.workitem_execution` 删除“严禁把多路草稿机械拼接成 4 万字以上臃肿文字墙”的硬字数红线，改为纯质性去重表述（不设任何字数上下限，也不加反向补丁提示）。

---

### 2.3 理顺 `member_notes` vs `member_skills` 分工 & 去单一主编偏置

- **`apps/worker/src/role-host.ts`**：
  - 在 `worker_reflection` 与 `workitem_execution` 中明确自然分工：
    - **`member_skills`（`SKILL.md` + `references/`）**：承载**可复用手艺与稳定分析范式**（跨项目适用的流程、框架、校验模板与脚本）；
    - **`member_notes`（工作笔记）**：承载**具体经历/案例速记、数据源 URL 形态、特定机构/工具/反爬门道与踩坑备忘**（随项目自然增长，不设人工“必须升华”漏斗）；
  - 在 `DEEP_RESEARCH_V2_DIRECTIVE_ADDON.leader_decision` 中移除“末端终局报告工作项建议优先指派擅长长篇统稿与结构化分析的专才”的单一主编偏置，让 Leader 依据题目结构与成员真实能力画像自由排兵。

---

### 2.4 `member_notes` Level-0 常驻目录、精准直读与 KV-Cache 前缀分层

| 维度 | 改造前 | v2.2 设计 |
|---|---|---|
| **单成员活跃笔记上限** | `MAX_ACTIVE_NOTES_PER_MEMBER = 40` | 默认提升至 **`80`**（可由环境变量覆盖），支持 50+ 题自然积累经历与数据源速记 |
| **目录容量与排序** | `execution.ts` 查 `LIMIT 20`、`role-host.ts` 硬截 `12` 条，按 `hit_count DESC, updated_at DESC` 排（每次查笔记都会洗牌） | 查询活跃总条数 `worker_notes_total` + 最近 **50 条**，最终按 **`created_at ASC, id ASC`** 稳定追加序排列（CoW 分身先父后己各自 `created_at ASC`）；老条目字节永不重排，新笔记永远 append 在末尾；超出 50 条时标题行提示 `展示最近 50 / 共 N 条，更早笔记可用 notes_search(query) 检索` |
| **技能目录排序** | `skills_catalog` 按 `pinned DESC, use_count DESC, updated_at DESC` 排（每次 `skill_view` 都会洗牌） | 改为 **`pinned DESC, created_at ASC, slug ASC`** 稳定追加序，同样消除 `use_count` 递增导致的跨会话前缀失效 |
| **目录条目标题格式** | `- \`id前8位\` {topic} [tags]` | 保持单行极轻格式（每条 ~20–25 tokens，50 条仅 ~1K tokens < 128K 的 0.8%），无需再叠冗长 `description`；强化 `note_manage` 参数提示，引导将 `topic` 写成“一眼可判断何时查阅的一句话标题” |
| **按 ID 精准直读** | `notes_search` 仅支持 `query` / `tags` 模糊检索，看着目录里的短 ID 仍需猜词搜索 | `notes_search` 新增可选参数 `note_id`（支持完整 ID 或 ≥4 位短前缀如目录中的 8 位短 ID），一次精准拉出原文；同时保留 `query` / `tags` 模糊检索；命中统计同样遵循“仅白天业务执行计数，反思不污染” |
| **系统提示词 KV-Cache 前缀分层** | `# 项目`（每题必变）排在第 1 节，`# 规则`（全静态）排在最后 | 重排为 **静态区（`# 你的角色` → `# 规则`）→ 慢变区（`# 你的画像、工作笔记与技能库` / `# Leader 管理经验库` / `# 全队能力名片`）→ 动态区（`# 项目` → `# 项目上下文` → `# 协作作用域` → `# 当前工作项` → 邮箱 / 历史 / 其他工作项）**；单次会话内快照继续冻结（会话内 100% 命中），且跨工作项、返工重跑与白天转反思均能最大化复用整段前缀缓存 |

---

### 2.5 恢复普通中文人名池（团队内去重、零人工角色预设）

- 新增 **`packages/db/src/member-names.ts`**（通过 `@harness/db` 导出）：
  - 沿用工作台视觉一致的纯中文人名池：
    - Leader 池：`陆衡, 沈枢, 周策, 宋钧, 纪纲, 方略, 秦章, 贺庭`
    - Worker 池：`林墨, 苏砚, 顾微, 沈知, 周澈, 许宁, 陈叙, 温言, 唐寻, 叶蓁, 江朔, 白榆, 季安, 夏禾, 闻笛, 纪星, 程野, 孟溪, 卓然, 韩序, 裴度, 谢清, 虞山, 乔木`
  - 提供 `pickNextMemberDisplayNameTx(c, tenant, teamId, role)`：查询同团队已用名（含历史退役成员，避免重名混淆），按序选取首个未用名；超出 24 人时自动追加自然序号（如 `林墨·2`）。
- 全面替换默认占位名：
  - `packages/db/src/persona.ts`：`ensureMemberProfileTx`（未传 `displayName` 时自动按团队挑人名）、`replenishReservePool` 与 `manageTeamRoster(replenish_reserve)` 彻底移除 `储备成员 #N`；
  - `apps/harness/src/sandbox-provision.ts`：`ensureMinimumWorkers` 移除 `Worker ${idx}`，改用人名池自动分配；
  - `scripts/bench/drb2-roster.ts`：移除 `...专家` 与 `储备研究员 #N` 等命名标签，改用普通中文人名，所有专业定位完全由 `bio` / `specialty_tags` / `skills` 表达。
  - 若调用方/用户/Agent 显式传入 `displayName`，仍 100% 尊重不覆写。

---

### 2.6 评测与观测脚本口径修复

- **`scripts/bench/drb-zh.ts`**：统计 `skill.viewed` 时按 `attempts JOIN bindings` 区分**白天业务执行（`skillViewCalls`）**与**反思/做梦阶段（`reflectionSkillViewCalls`）**，防止反思期 Read-Before-Write 的 `skill_view` 混入白天技能复用统计。
- 核验 `.data/bench/v21-en50/eval-en5.py` 已使用正确字段 `skill_md`（全库无 `body_md` 残留）。

---

## 3. 验证计划

1. 补齐并更新单元测试：
   - `packages/domain` / `apps/worker/src/worker.test.ts`：`hasUnpairedToolCalls` 忽略 `stopReason='error' | 'aborted'` 残缺 `toolCall`，仍拦截正常 `toolUse` 未配对调用；
   - `apps/worker/src/sdk.test.ts`：验证 thinking-only / 空响应 `stop` 走独立底层自愈重试（不消耗 `deliverable_continuation`），且后续真正漏交时仍可触发 1 次业务提醒；
   - `apps/harness/src/org-self-evolution-v2.test.ts`：验证 `health-report` 不再发 `wall_time_near_limit` / `serial_bottleneck` / `slow_outlier`，验证 `note_id`（含 8 位短前缀）精准检索与白天计数；
   - `packages/db/src/persona.test.ts`：验证中文人名池团队内去重分配、`note_id` 短前缀直读、活跃笔记上限提升；
   - `apps/worker/src/role-host.test.ts`：验证 `systemPrompt` 静态→慢变→动态分层顺序、跨项目/追加新笔记时的 KV-Cache 前缀字节稳定性、最多 50 条笔记目录及超量提示、以及去除“4 万字”与单一主编偏置。
2. 执行全量验证（`npm run verify` 或 `typecheck` + `build` + 完整 `vitest` 套件）全部绿灯后收口停下。
