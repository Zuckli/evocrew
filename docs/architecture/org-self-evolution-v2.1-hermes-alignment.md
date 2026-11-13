# 组织自进化 v2.1 演进设计：对齐 Hermes 原生技能动力学与洁净信息边界

- **状态**：已定稿（准备实施 · 2026-10-28）
- **日期**：2026-10-28
- **实证来源**：`v2-en50`（DRB-51..55 五题全链路法医审计）× 本地 Hermes 源码（`agent/prompt_builder.py`、`agent/background_review.py`、`agent/curator.py`、`tools/skill_manager_tool.py`）对照
- **关联文档**：
  - [`docs/architecture/org-self-evolution-v2.md`](./org-self-evolution-v2.md)
  - [`docs/architecture/worker-self-evolution.md`](./worker-self-evolution.md)

---

## 1. DRB-51..55 实证暴露的根因（为什么不用“硬卡规则”去补丁）

在全新隔离团队（`harness_drb_v2_en50`）从零跑完英文前 5 题（DRB-51..55）后，v2 在纯冷启动下即以超过 2 倍的交付速度（p50 21.3 分钟 vs v1 ~47 分钟）追平并微超已跑完 50 题中文热身的 v1（Overall 51.81% vs 51.76%），验证了公理 1–4 的核心骨架有效。

但逐条核查数据库事件流、技能原文、管理经验与真 Hermes 源码后，发现表面异常背后均是**信息边界串味**与**偏离 Hermes 原生机制**所致，绝不能靠加“4K 字数红线 / 限制反思写次数 / 强制先记笔记再升华 / 禁止 bio 写某类词”这类生硬补丁来压制：

1. **62 次连续碎步 `skill_manage(patch)` 的真实根因**：`health-report.ts` 设置的 `6000` 字 `is_bloated` 标红（叠加首题 `SQL_ASCII` 误报 `7965` 字）诱使 Leader 在 Team Playbook 里自创了“单个技能 ≤4K 字符”的硬指标；Worker 创建 4.5K 字的好技能后被迫连续发起 5–6 次 `patch` 逐句删 6 个词凑字数。而真 Hermes 完全无 4K 红线（`MAX_SKILL_CONTENT_CHARS = 100_000`，Curator 蒸馏分流参考线为 ~24,000 字符）。
2. **Worker `bio` 混入耗时与通过率的双重源头**：
   - 源头 A：`apps/worker/src/role-host.ts` 主动将技能的 `体积 / 一次通过率 / 中位耗时` 注入了 `worker_reflection`，迫使 Worker 反思时盯着跑表与字数；
   - 源头 B：DRB-53 的 Team Dream 中，Leader 一边看体检表一边调用 `manage_team_roster(promote_probationary, promoted_bio=...)`，**亲手把 `first-pass rate 1.0; slower than team median` 覆写进了 Worker 的 `bio`**。
3. **白天只调 4 次 `skill_view`、反思却“一题造一新技能”的根因**：
   - 白天执行缺失真 Hermes `## Skills` 的主动加载引导（*err on the side of loading matching/partially relevant skills*）；
   - 反思阶段去掉“机械 patch”时一并丢掉了真 Hermes `_SKILL_REVIEW_PROMPT` 的**类级伞形技能（Class-Level Umbrella）1→2→3→4 自然优先级**；
   - Team Dream 缺失真 Hermes `curator.py` 的**内容聚类伞形归并**视角，反而把结项后异步反思的 `project_skill_evolutions` 混在项目体检表旁边，导致 Leader 连续 3 轮误判“成员在白天执行时打磨技能拖慢项目”。

---

## 2. 洁净信息边界：角色只看属于自己职责的信号

| 阶段 / 角色 | 应该看到的信号 | 绝不应注入或串味的信号 |
|---|---|---|
| **Leader 立项（`leader_decision`）** | 全队纯净能力名片（`display_name`、`roster_tier`、Worker 自主维护的 `bio` / `specialty_tags` / 代表技能）、`inspect_member_dossier`、`leader_management_lessons`、Team Playbook | 任何运行 KPI（`use_count`、`first_pass_rate`、`median_duration_sec`） |
| **Worker 白天执行（`workitem_execution`）** | 项目目标、Leader `role_expectation`、Level-0 技能目录（主动加载引导）、工作笔记索引、`MEMORY` | 运行 KPI、团队排名、耗时对比 |
| **Worker 交付反思（`worker_reflection`）** | 本次实战过程、交付物与 Leader 实质性评审意见、已加载技能目录、个人笔记与记忆 | **移出 `skill_utility_feedback` 中的耗时、一次通过率与体积告警**；Worker 只需专注“手艺如何更强”与“向 Leader 讲清自己擅长什么” |
| **Leader 双环复盘（`team_dream`）** | 《项目客观体检表》、全队编制与技能内容结构、管理经验库、明确标注为“**结项后异步反思产出（不占白天交付墙钟）**”的 `project_skill_evolutions` | 不允许借 `promote_probationary` 覆写 Worker 自主维护的 `bio`（仅当 `bio` 为空时兜底补全），防止体检表 KPI 倒灌入能力名片 |

---

## 3. 完整对齐 Hermes 原生自进化技能机制（零硬字数/次数限制）

完整保留真 Hermes 的三段式自进化闭环，用“形态目标 + 自然优先级 + 批量原子工具 + 内容聚类整编”取代一切机械红线：

### 3.1 白天执行：Hermes 式渐进式披露与主动加载
- 对齐真 Hermes `agent/prompt_builder.py` 的 `## Skills` 引导：动手前先扫 Level-0 技能目录，**只要有匹配或部分相关的技能就优先调用 `skill_view(name)` 加载参考**（*err on the side of loading*），只有在确实无任何相关技能时才跳过加载。
- 如此技能才能真正在白天被复用，并在实战中暴露缺漏或过时之处，形成闭环演进的正向飞轮。

### 3.2 交付后反思：对齐真 Hermes `_SKILL_REVIEW_PROMPT`（纯自发、无催促、无转正激励）
- **纯自发原则（零业绩催促）**：**绝不向 Worker 透出“必须沉淀技能”“不沉淀就浪费机会”或“沉淀技能才能转正/升级”等任何激励或催促文案**。Worker 只获得 Leader 的任务期望（`role_expectation`），交完活后完全由自己干净地判断是否有值得留存的经验——觉得没有就直接安静结束；自发觉得值得保留时再动手整理。
- **明确目标形态**：当 Worker 自发决定沉淀技能时，追求 **Class-Level Umbrella Skills（类级伞形技能）**——`SKILL.md` 沉淀该类任务的常驻流程与避坑规则，仅在特定子场景才用到的专题深度/决策表/脚手架/校验脚本沉到 `references/<topic>.md`、`templates/`、`scripts/`（按主题扩展，不做单次事件文件）。
- **四级自然优先级**（选最早适用的一级，不卡次数、不卡笔记前置）：
  1. **更新本轮加载过的技能**：本轮用 `skill_view` 读过且发现缺步、错误或新偏好/新坑 → 直接原位 `patch`；
  2. **更新已有的类级伞形技能**：本轮未加载但现有某大类技能可覆盖 → `patch` 增加小节或拓宽 trigger；
  3. **补充/扩展附属文件**：专题深度、脚手架或脚本通过 `write_file` 落入已有伞形技能的 `references/`、`templates/`、`scripts/` 并在 `SKILL.md` 留一行索引；
  4. **创建新类级伞形技能**：确无任何已有技能覆盖这一“工作大类”时，才 `create` 新的**类级**技能（不以单次题目、日期或孤立案例命名）。
- **工具与护栏对齐 Hermes**：
  - `skill_manage` 支持**原子批量 `operations` 数组**（兼容旧平铺参数），单次调用即可完成创建+附属文件或多点修改；
  - 保留 **Read-Before-Write** 纪律（修改已有技能前先用 `skill_view` 读当前原文）；
  - 引入真 Hermes `_DO_NOT_CAPTURE_BLOCK` 智慧：不把环境临时故障、负向工具禁令（如“某工具不可用”）、未跑通的失败尝试或单次任务叙事固化为技能规则。

### 3.3 团队整编（Team Dream）：对齐真 Hermes Curator（`agent/curator.py`）
- **取消 4K/6K 字数红线**：将技能体量诊断提示线对齐真 Hermes（`SKILL_BLOAT_DIAGNOSTIC_CHARS` 默认提升至 **~20,000–24,000 字符**），提示意图是**“把专题深度蒸馏分流到 `references/`”**而非逼人删词；
- **放弃以 `use_count` 排序的 `pruning_candidates`**：遵循真 Hermes Curator 原则——**按内容重叠与大类归属判断合并，绝不用 `use_count=0` 当理由删除或跳过归并**；
- **Umbrella-Building Consolidation（伞形归并）**：当同一成员名下积累出多个同属一个大类的窄技能（如 4–5 个不同体裁的研究报告技能）时，引导整理为 1 个类级伞形技能（共享骨架进 `SKILL.md`，各体裁深度下沉为 `references/<topic>.md`）并归档被吸收的窄技能。

---

## 4. `SKILL.md`、`MEMORY.md` 与 `member_notes` 的自然三层分工

不再把 `member_notes` 当作创建技能的前置审批漏斗，而是按信息寿命与复用范围自然分工：

| 层次 | 承载内容 | 生命周期与加载方式 |
|---|---|---|
| **`SKILL.md` + `references/` + `templates/` + `scripts/`** | **怎么做一类活**（跨项目可迁移的程序性工作流、判断框架、避坑机理、模板与脚本） | 完整走 Hermes 原生渐进式披露（Level-0 目录 → `skill_view` 按需展开 → 反思演进 → Curator 伞形归并） |
| **`MEMORY.md`（`bounded_memory`，2200 字）** | **跨所有任务的极简声明式原则与工作偏好** | 每轮会话冻结注入系统提示词，短小精炼、自然合并旧条目 |
| **`member_notes`（工作笔记，可选）** | **易过期的外部环境与数据源实战门道**（站点 403/反爬替代路由、官方数据 URL 形态、特定 PDF 解析坑、特定领域文献线索）——恰好承接真 Hermes 明确不让污染通用 `SKILL.md` 的内容 | 白天随手记、按需 `notes_search` 检索；**仅白天 `workitem_execution` 命中才计入 `hit_count` 与 `verified_project_ids`**（反思盘点不污染统计）；确已升华出通用方法论时可顺手 `promote`，绝不强求 |

---

## 5. 纯工程卫生修复清单（不干预模型行为）

1. **Playbook 渲染净化**：`team_playbooks.playbook_md` 使用干净换行/条目拼接，消除正文暴露裸 `§` 分隔符的问题。
2. **`deliverable_required` 原地自动提醒续跑**：当 Worker 已在沙箱写完产出文件但结束回合前遗漏调用 `submit_deliverable` 时，在当前 attempt 内自动发出 1 次轻量续跑提醒，避免无谓触发整轮 Leader 打回返工。
3. **退役成员旧技能状态同步**（将随第 6 节退役机制最终方案一并落地）：成员状态变化后，确保数据库查询与状态统计不再出现“已退场成员仍挂载 `status='active'` 技能”的口径不一致。

---

## 6. Worker 极简三态生命周期与合岗代谢机制（最终定稿）

### 6.1 取消 `probationary` 与一切“因不上场而退役”机制
在 AI Agent 团队中，不派单的专才 **0 算力消耗、0 token 开销**，仅在全队名片里占一行文本（~100 字符）；跨学科长程运行天然存在题材波峰波谷，绝不应因连续几题未上场而裁掉已跑通的领域专才。因此：
- **彻底废除 `probationary`（见习期）状态**及其配套的 `promote_probationary` / `retire_probationary` / `probation_review_due` 审批摩擦；
- **彻底废除 `retire_member`（单人闲置退役）**；
- **彻底从 Team Dream 体检表与快照中移除 `idle_projects_since_last_work`、`long_idle_core` 与未参战成员扫描**——Team Dream 的项目体检表只关心本轮实际参战成员的执行质量与协同效率，不展示任何成员“闲置了多少题”，从根源杜绝 Leader 产生“把闲置席位裁掉”的误导冲动。

### 6.2 三态流转与“有技能才更新画像”铁律

```
自动补位/建队 ──▶ [reserve]（储备白板，始终维持 ≥2 席）
                      │
                      │ 自发沉淀出首个活跃 SKILL.md 后自动流转（绝不向 Worker 透出此晋级激励）
                      ▼
                   [core]（常驻专才 · 允许维护个人画像 bio / specialty_tags）
                      │
                      │ 仅当与另一位 core 定位实质重叠时（Leader 决策合岗）
                      ▼
               [merge_and_retire] ──▶ [retired]（移交增量资产并同步归档源成员原技能）

并发高峰自动 fork ──▶ [ephemeral_fork]（临时分身）
                      ├── 默认：结项合流回母体（merge_and_retire）──▶ [retired]
                      └── 极少数演化出独立新方向：直接转入 ──▶ [core]
```

- **只有沉淀出技能后，画像才更新**：
  - `is_blank_slate` 与 `reserve → core` 的**唯一判定条件为 `activeSkillCount > 0`**；
  - 当成员尚无任何活跃技能（`activeSkillCount === 0`）时，不允许通过 `update_persona_summary` 凭空写 `bio` 或 `specialty_tags` 把自己过早定死——先有属于自己的经验，才需要在名片上被 Leader 看到；
  - 若 `reserve` 成员完成一轮任务后自发决定不写技能（轻量结束或仅记工作笔记），则自然保持纯粹的 `reserve` 白板。

### 6.3 仅保留两类清晰、无歧义的退场路径
1. **并发分身回收（`consolidate_fork_member(decision="merge_and_retire")`）**：并行高峰自动 `fork` 出的 `ephemeral_fork`，任务结束后将增量技能与笔记合流回母体并退役。
2. **定位重叠合岗（`manage_team_roster(action="merge_and_retire")`）**：仅当两位 `core` 专才的核心能力定位高度重合、合并后能形成更清晰的单一专才时，由 Leader 发起合岗并指定接收方；代码层在转移资产后**同步将源成员原名下 `member_skills` 置为 `archived`**，并由 Team Dream 按 Hermes Curator 视角整理合并后的伞形技能。
