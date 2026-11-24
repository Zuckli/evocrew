<p align="center">
  <img src="./docs/assets/hero-banner.svg" alt="EvoCrew — 任务会结束，团队留下来。" width="100%" />
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-4F46E5.svg" alt="MIT License" /></a>
  <a href="https://github.com/Zuckli/evocrew/actions/workflows/ci.yml"><img src="https://github.com/Zuckli/evocrew/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D24-059669.svg" alt="Node >= 24" />
  <img src="https://img.shields.io/badge/PostgreSQL-17-336791.svg" alt="PostgreSQL 17" />
  <a href="./benchmarks/deepresearch-bench/README.zh-CN.md"><img src="https://img.shields.io/badge/DeepResearch%20Bench-56.37%25%20%233%20(deepseek--v4.1--flash)-6366F1.svg" alt="DeepResearch Bench 56.37% Rank #3" /></a>
  <a href="https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard"><img src="https://img.shields.io/badge/%F0%9F%A4%97%20Leaderboard-Rank%20%233%20(GPT--5.5)-F59E0B.svg" alt="HuggingFace Leaderboard Rank #3" /></a>
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="./README.en.md">English</a>
</p>

<p align="center">
  <a href="#benchmark-突破无人工干预评测--从第-1-题从-0-成长以低成本开源模型冲击榜单第-3">Benchmark 突破</a> ·
  <a href="#为什么做-evocrew">为什么做 EvoCrew</a> ·
  <a href="#核心自进化机制v25-架构">最新架构与机制</a> ·
  <a href="#系统架构与目录">系统架构</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#文档导航">文档导航</a>
</p>

---

**EvoCrew** 是一个面向工程落地的**长期自进化 AI 协作团队 Harness**（*Tasks end. Teams stay.* —— 任务会结束，团队留下来），原生内置**计划审批、人在回路导控、人工验收与紧急撤销屏障**等完整生产级治理机制。

大多数 Multi-Agent 框架每次任务临时拉起一次性蜂群，任务结束经验清零。EvoCrew 把 Agent 团队建模为一个**持久化自进化组织**：从 **0 个 Worker** 起步，按需招聘、在实战中自主沉淀技能与笔记、按实战里程碑晋升段位、通过 Worker 自主交接完成合岗瘦身，并在项目间的两层夜间做梦（`Team Dream`）中持续演进组织结构。

https://github.com/user-attachments/assets/fed116fd-30e6-41f4-9328-f471b3b5082f

---

## Benchmark 突破：无人工干预评测 × 从第 1 题从 0 成长，以低成本开源模型冲击榜单第 3

在生产使用中，EvoCrew 提供完整的人工审批、导控与验收闭环，支持人类持续反馈指导团队演进；而在官方 **[DeepResearch Bench](https://github.com/Ayanami0730/deep_research_bench)**（中英全量 **100 题**：中文 50 题 + 英文 50 题，横跨 22 个学科）评测中，我们为了极致验证团队自身的自进化上限，**刻意关闭全部人工反馈与中途介入，从第 1 道题开始让一支 0 员工白板团队完全靠自己从 0 成长**，结果跑出了极具标志意义的架构实证：

- **评测全程完全无人监督**：100 题跑分期间零人工标注、零打分回传、零榜单特化提示词、零中途人工干预——团队仅依靠自身项目交付、反思与两层夜间整编持续自进化。
- **从第 1 道题、0 个 Worker 开始从 0 成长**：零预置员工、零前置技能，从第 1 题起按需现雇白板、在实战中自发分化出不同领域专才并跨项目复利协作。
- **仅使用极低成本的开源模型 `deepseek-v4.1-flash`**：无需昂贵闭源旗舰推理模型，仅凭轻量低价开源模型跑完全部 100 题。
- **与官方完全一致的评测体系**：严格运行官方 `gpt-5.6-luna` 清洗 + `gpt-5.5` RACE 裁判管线。
- **跑出 `56.37%` 高分（精确均值 `56.3665%`），在官方 GPT-5.5 榜单排名第 3**：100/100 题全部超越人类专家参考稿（>50%），其中 **Insight 维度高达 `58.05%`（全榜第 2）**——即便在零人工反馈的极限评测中已达榜三，在真实生产的人机协同反馈闭环下更具成长潜力。
- **结果已提交 HuggingFace 官方榜单，并在本仓库公开全部可审计分数明细**（原始文章正文未纳入仓库，成绩将随架构演进持续更新）：
  - **HuggingFace 官方榜单**：[`https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard`](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard)（已提交，待榜单合并展示）
  - **本仓库可审计结果路径**：[`benchmarks/deepresearch-bench/results/race/`](./benchmarks/deepresearch-bench/results/race/)
    - [`race_result.txt`](./benchmarks/deepresearch-bench/results/race/race_result.txt) — 官方口径五项总分汇总
    - [`raw_results.jsonl`](./benchmarks/deepresearch-bench/results/race/raw_results.jsonl) — 100 题逐题官方评分明细

### 官方 GPT-5.5 排行榜对照（All-100）

| 排名 | 系统 / 提交 | Overall ↑ | Comprehensiveness | Insight | Instruction Following | Readability | 备注 |
| :---: | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | `TerseMind DeepResearch` | 56.82% | 58.03% | 58.25% | 56.34% | 51.26% | — |
| 2 | `cellcog-max` | 56.72% | 57.06% | 57.67% | 56.58% | 53.81% | — |
| **3** | **EvoCrew** | **56.37%** | **56.62%** | **58.05%** | **56.06%** | **52.00%** | **`deepseek-v4.1-flash` · 评测零人工介入 · 0 Worker 起步（持续更新）** |
| 4 | `beane-harness` | 56.14% | 56.72% | 56.93% | 56.17% | 52.81% | — |
| 5 | `ATH-Voicepica-DeepResearch` | 55.99% | 56.37% | 56.77% | 55.92% | 53.27% | — |
| 6 | `deep-cove-research-pro` | 55.71% | 56.25% | 56.40% | 55.81% | 52.55% | — |
| *参考* | `gemini-2.5-pro-deepresearch` | 49.98% | 50.01% | 49.92% | 50.22% | 49.58% | 官方闭源参考（EvoCrew 100 胜 0 负） |
| *参考* | `openai-deepresearch` | 47.84% | 48.05% | 46.69% | 49.29% | 47.62% | 官方闭源参考（EvoCrew 100 胜 0 负） |
| *参考* | `perplexity-Research` | 43.05% | 41.78% | 41.27% | 45.31% | 46.03% | 官方闭源参考（EvoCrew 100 胜 0 负） |

> **说明**：上表 `56.37%` 为全量 100 题官方评分结果（中文 50 题 `57.15%` · 英文 50 题 `55.58%` · `100/100 >50%` · `65/100 >55%` · `11/100 >60%`），后续将随架构演进持续刷新。不同榜单系统的底层模型与搜索引擎不同，严格架构归因请见下方同模型三臂配对消融。

### 同模型三臂配对消融（N = 12 · 严格拆解架构净收益）

在完全相同的 `deepseek-v4.1-flash`、相同 `anysearch` 检索工具与逐字一致输出契约下，12 题分层锚点三臂配对结果如下：

| 对比维度 | 指标 | 实测结果 | 说明 |
| --- | --- | --- | --- |
| **总架构增益** (`warm − pi-single`) | Overall / Insight / Comp | **+1.37pp** / **+2.30pp** / **+1.91pp** | 三项 Bootstrap 95% CI 均严格大于 0（10 胜 2 负） |
| **纯自进化复利** (`warm − cold`) | 效率 & 分数双提升 | **1.78× 提速** & **+0.95pp** | 热团队 `26.0 min` vs 冷启动 `46.2 min` · **11 胜 0 负 1 平** |
| **证据覆盖广度** (`N = 12`) | 独立可核验 URL 数 | **2.51× 引用广度** | 热团队 `90.0` vs 冷启动 `66.3` vs 单会话 `35.8` |

<p align="center">
  <img src="./benchmarks/deepresearch-bench/charts/ablation-delta-ci.svg" alt="DeepResearch Bench 12 题三臂配对消融森林图" width="100%" />
</p>

<p align="center">
  <img src="./benchmarks/deepresearch-bench/charts/efficiency-vs-quality.svg" alt="三臂质量、效率与引用广度对比" width="100%" />
</p>

> 完整评测数据、v0.1 → v2.5 架构演进实证与复现脚本见 **[`benchmarks/deepresearch-bench/README.zh-CN.md`](./benchmarks/deepresearch-bench/README.zh-CN.md)**。

---

## 为什么做 EvoCrew

| 维度 | 传统一次性 Multi-Agent 脚本 | **EvoCrew** |
| --- | --- | --- |
| **团队生命周期** | 每次任务临时创建，用完即焚 | **0 员工自然生长的持久化组织**：按需现雇、自发成专才、按实战晋升段位、跨项目复用 |
| **长期记忆管理** | 不断堆叠 Prompt / RAG，越用越臃肿失控 | **Hermes 对齐三层认知 + 两层夜间做梦**：伞形 `SKILL.md`、常驻笔记目录与 ≤2,000 字团队公约有界演进 |
| **组织代谢与合岗** | 角色写死或靠主管硬拼 Prompt 丢细节 | **Worker 自主交接合岗 + 储备池分流**：留任 Worker 挂载只读 `handover/` 择优吸收做减法，严禁凭空自创 |
| **执行与控制面安全** | 内存循环易丢状态、共享目录互相覆盖 | **PostgreSQL 17 持久化控制面 + CoW 沙箱 + 三维度运行护栏**：崩溃可恢复、并发防竞态、先验真再交付 |

---

## 核心自进化机制（v2.5 架构）

历经 `v1 → v2.0 → v2.1 → v2.2 → v2.3 → v2.4 → v2.5` 多轮 100 题长程法医审计与重构，EvoCrew 已形成一套**洁净信息边界、无硬红线偏置、既支持完整人工审批验收治理又能自主演进**的组织自进化引擎：

### 1. 零预置按需现雇与「同专才并发 / 个人演化串行」模型
- **从 0 个 Worker 起步（`zero_preseed` + `always_fresh_hire`）**：不再锁死固定编制人数，也不预设“某领域专家”头衔（采用 **120+ 无偏置自然中文人名池**）。每次派单需要新角色时现雇全新白板，仅当其自发沉淀出首个活跃 `SKILL.md` 时才毕业转为常驻专才（`core`）并允许维护个人画像；反思后仍为 0 技能则自动退役。
- **彻底废除 `ephemeral_fork` 临时分身**：放开同一 `core` 专才并行承接多个业务工作项（独立 `binding`、独立 CoW 写层、独立会话树），同时通过 PostgreSQL 部分唯一索引 `one_member_evolution_occupancy` 保证同一成员的个人演化任务（`__reflect__` / `__fail_reflect__` / `__merge__`）严格串行，零写冲突、零克隆膨胀。
- **`reserve` 储备池弹性分流**：支持将高垂直、阶段性闲置的专才通过 `move_to_reserve` 温和转入储备池（不退役、完整保留技能与笔记），名片末尾折叠索引；一旦未来项目再次指派并验收通过，自动回流升回 `core`。

### 2. 洁净信息边界与 Hermes 对齐三层个人记忆
- **洁净信息边界（纯减法去人造红线）**：Leader 立项选人只看 Worker 自主维护的纯净能力画像与「段」，严禁混入耗时、通过率等运行 KPI；已彻底移除速度红灯与字数红线，避免系统为迎合跑表而压缩报告质量。
- **三层个人认知与 KV-Cache 前缀分层**：
  - **类级伞形技能（`SKILL.md` + `references/` + `templates/` + `scripts/`）**：遵循 Hermes 渐进式披露（Level-0 目录 → `skill_view` 按需展开 → 反思演进）；`skill_manage` 支持批量原子操作并在回执中附带 `10K / 14K` 字符软硬水位，引导将专题细则自然下沉到 `references/`。
  - **随身工作信条（`MEMORY.md`）**：严格 ≤2,200 字符冻结快照，随会话加载保护前缀缓存。
  - **工作笔记（`member_notes`）**：承载易过期的案例速记、数据源 URL 形态与踩坑备忘（上限 80 条），Level-0 轻量目录按 `created_at ASC` 稳定追加常驻上下文，支持 `notes_search(note_id)` 短前缀精准直读。
  - **KV-Cache 三段前缀布局**：系统提示词严格按「静态区（角色/规则）→ 慢变区（画像/笔记目录/技能目录/团队名片）→ 动态区（项目/工作项/邮箱）」分层，跨轮返工与跨任务最大化复用前缀缓存。

### 3. 「段-级」晋升体系与 Worker 自主交接合岗（`worker_merge_absorption`）
- **段-级体系与可见性隔离**：后端维护精确的 `rank_level`（每段 3 级：`1-1..1-3` 为 `1段`，`2-1..2-3` 为 `2段`，以此类推）；**注入 Leader 的所有视角只展示「段」绝不暴露「级」**，避免同段微差干扰排阵；跨段合岗强制只允许低段并入高段。
- **实战整段晋升，终结资历倒挂**：专才每累计在 **`K = 3` 个不同项目**中实现干净一次通过（验收无返工/失败），确定性直晋 **1 整段**（`rank_level += 3`）；完成一次合岗吸收稳健升 1 级。
- **权责解耦的多组并行自主交接**：合岗不再由 Leader 粗糙代写合并技能——Leader 仅规划 `N → 1` 合岗拓扑并给出单一清晰的长期角色定位期望，Harness 并行唤醒各组留任 Worker 挂载只读 `handover/` VFS（完整呈现退役同事画像、`SKILL.md`、附属文件与全部笔记）。留任 Worker **自主择优吸收、果断做减法融合、严禁凭空自创**；结算后在单数据库事务内原子完成留任者晋级、源成员退役以及源成员技能与笔记的全量归档。

### 4. 两层夜间做梦整编（Two-Layer Team Dream）
- **Layer 1 · `project_dream`（单轮结项整编）**：项目交付后运行，聚焦本轮协作摩擦、即时同质合岗、`move_to_reserve` 分流与 ≤2,000 字 `Team Playbook` 维护，自动排除纯基础设施断租误触发。
- **Layer 2 · `global_org_dream`（全局组织整编）**：采用冷却窗 + 净增门槛 + 周期兜底触发（`(projects_since_last_global_dream >= 4 && net_new_core >= 5) || projects_since_last_global_dream >= 8`），以非引导式中立方法论审视全队组织图谱（明确声明 0 合并完全合理）。

### 5. 三维度运行时护栏、检索闭环与多副本防竞态
- **三维度单 `attempt` 工程护栏（`runtime-guardrail.ts`）**：硬墙钟熔断（业务 40m / Leader 15m / 反思做梦 10m）+ 75% 一次性软提醒 + 综合死循环哨兵（工作区进度水位 + 精确同参重复 + 探测空转），并将 `bash` 的 `TMPDIR` 收拢进工作区 `.work_tmp/` 防止数据落盘 `/tmp` 失明。
- **失败快照隔离与恢复授权透传**：同会话返工（`review_rework`）继承上一轮 `succeeded` 会话树无损续跑；失败重试强制清零会话树（保留沙箱草稿）杜绝死循环上下文污染；Reviewer 强制加载 `leader_retry_guidance` 与更新后的验收标准。
- **检索最后一公里与左移静态体检**：内置 `anysearch` + `academic_search` + `deep_read`（45s 超时、HTML 自动提取数据/PDF 附件链接、`action="download"` 原始 `.csv/.xlsx/.json` 直存、URL 核验账本）；`submit_deliverable` 内置空文件 / `[TBD]` / 已确认 `403·404` 死链左移拦截；`bash` 连续联网撞 `403/404` 时注入条件式软摩擦提示。
- **多副本控制面确定性收敛**：按已释放 `binding` 计数生成稳定派单幂等键、保护运行中活租约不被重复 fence、过期租约回收后先经故障恢复闭环再派单、精准识别 `infra_lease_expired` 防止宿主机休眠断租误诊污染 `Team Playbook`。

---

## 系统架构与目录

<p align="center">
  <img src="./docs/assets/architecture.svg" alt="EvoCrew 系统架构图" width="100%" />
</p>

仓库由三个独立 Node.js 服务和六个边界清晰的核心包组成：

| 目录 | 职责 |
| --- | --- |
| `apps/api` | 身份/租户映射、BFF 会话代理、202 幂等命令、可续读 SSE、审批与紧急撤销屏障、严格只读侧聊、静态前端托管 |
| `apps/harness` | 持久命令/outbox/inbox/timer 控制环、Superagent 路由、epoch-fenced Leader 车道、多副本稳定调度器、Tool Gateway、故障恢复、两层 Team Dream 与并行 `team-merge` 交接 |
| `apps/worker` | 租约领取/续租、KV-Cache 三段前缀装配、独立 CoW VFS 沙箱、按角色路由的 Pi 会话、三维度运行护栏（`runtime-guardrail`）、`agent_settled` 快照结算 |
| `apps/web` | 内置 React 19 / Vite 控制台（Superagent、项目对话、团队分支与血缘、工作项/作业状态、审批、资产、只读侧聊、验收） |
| `packages/agent-core` | **第 0 环零业务词内核**：由 `redline.test.ts` 强制禁止产品名词进入核心循环，完全由声明式 `AgentProfile` 驱动，证据只来自回执 |
| `packages/domain` | 不可变经验与身份规则、fencing、权限政策、逻辑动作槽、`outcome_unknown` 门槛、公开事件脱敏裁剪 |
| `packages/db` | PostgreSQL 17 DDL（**18 个可逆迁移** `001–018`）、唯一约束、不可变触发器、短事务、CAS revision、`SKIP LOCKED`、120+ 无偏置中文人名池 |
| `packages/contracts` | 冻结的 Zod v2 契约、错误码、状态机迁移表与公开事件白名单 |
| `packages/adapters` | 可插拔 PM（本地 fixture 与 Plane HTTP API）、命令/SSH/Slurm 作业适配器、本地不可变对象存储、单机 CoW VFS |
| `packages/role-extensions` | Fail-closed 的每实例 Pi `ResourceLoader` 角色扩展路由、`anysearch`、`academic_search`、`deep_read`（含数据直存与 URL 账本）、`blocked-sources` 与 Hermes 画像扩展 |

---

## 快速开始

### 方式一：3 分钟 Docker 一键演示（零本机依赖）

无需配置任何 API Key，直接启动完整演示栈（PostgreSQL 17 + Harness + API/Web + Worker）：

```bash
git clone https://github.com/Zuckli/evocrew.git
cd evocrew
docker compose up --build
```

浏览器打开 **<http://127.0.0.1:4100>**，输入演示令牌 `demo-user-token` 即可体验完整闭环：进入示例项目 → **审批**页批准计划范围 → **工作项**页请求执行 → 观察团队执行并发布结果 → 接受工作项成果 → **验收**页完成项目交付（项目结束后，团队与专才经验留下来）。

停止容器并保留演示数据：

```bash
docker compose down
```

### 方式二：本地开发与全量 673 个自动化测试验证

需要 **Node.js >= 24**、**npm 11+** 与 **Docker**（用于启动自带 `harness_dev` 和 `harness_test` 双库的 PostgreSQL 17）：

```bash
npm ci
npm run db:up        # 在 127.0.0.1:55491 启动本地开发/测试 PostgreSQL 17
npm run verify       # 依次执行严格类型检查、前端构建与全部 77 个文件 / 673 个自动化测试
npm run demo         # 启动本地三服务，访问 http://127.0.0.1:4100
```

运行单机多进程不变量自检（`2 Harness × 2 Worker` 共用 PostgreSQL）：

```bash
npm run check:stack
```

### 方式三：接入真实模型、外部作业后端与 Plane

请参阅 **[`docs/guides/real-environment.md`](./docs/guides/real-environment.md)**，了解如何通过 `npm run demo:real` 接入真实 LLM、`smoke:self-evolution` / `smoke:team-dream` 实测、配置命令/SSH/Slurm 作业包装程序以及对接 Plane CE。

---

## 核心工程与安全不变量

- **第 0 环纯净红线**：`packages/agent-core/test/redline.test.ts` 在 CI 中强制保证核心运行时不含任何产品业务词。
- **默认最小权限与撤销屏障**：全局默认权限为 `permission_unconfigured`；紧急撤销先短事务落库屏障再返回，旧授权无法覆写更新的撤销。
- **宿主签发动作槽**：模型无法自造可执行副作用，`propose_operation` 仅能针对宿主签发槽位执行并按 `(tenant, execution_intent, step, action_generation)` 去重。
- **未知态绝不盲重提**：外部 PM/作业调用掉响应后进入 `outcome_unknown`，强制先查账对账，禁止盲目重发副作用。
- **凭据与流隔离**：Worker 进程不持有数据库凭据；所有公开 SSE 事件经 `packages/domain/src/public.ts` 自动脱敏密钥、Token、完整提示词与本机路径。

完整威胁模型与沙箱边界见 **[`SECURITY.md`](./SECURITY.md)**。

---

## 文档导航

| 分类 | 文档 |
| --- | --- |
| **基准评测** | [DeepResearch Bench 完整评测、榜单对比与消融（中文）](./benchmarks/deepresearch-bench/README.zh-CN.md) · [English Report](./benchmarks/deepresearch-bench/README.md) · [100 题官方评分目录](./benchmarks/deepresearch-bench/results/race/) |
| **组织自进化架构** | [v2.5 法医诊断与系统性演进](./docs/architecture/org-self-evolution-v2.5-forensic-and-evolution.md) · [v2.4 段-级体系、自主交接合岗与两层做梦](./docs/architecture/org-self-evolution-v2.4-rank-handover-and-two-layer-dream.md) · [v2.2 洁净信号与 KV-Cache 笔记目录](./docs/architecture/org-self-evolution-v2.2-clean-signal-and-memory.md) · [v2.1 Hermes 对齐](./docs/architecture/org-self-evolution-v2.1-hermes-alignment.md) · [v2 期望驱动成长链](./docs/architecture/org-self-evolution-v2.md) |
| **基础架构设计** | [通用活契约与夜间团队做梦整编](./docs/architecture/living-contracts-and-team-dream.md) · [Worker 技能自进化](./docs/architecture/worker-self-evolution.md) · [交付导控与归档](./docs/architecture/worker-delivery-steering-and-archive.md) · [第 0 环内核](./packages/agent-core/README.md) |
| **协议与运维** | [HTTP / SSE 与 Superagent 协议](./docs/guides/protocol.md) · [真实模型、作业后端与容器部署](./docs/guides/real-environment.md) · [单机多进程架构](./docs/guides/single-host.md) · [数据库迁移与恢复](./docs/guides/migrations-and-recovery.md) |
| **集成与状态** | [作业状态机与 Slurm 适配](./docs/guides/jobs.md) · [Plane 能力探测与同步](./docs/guides/plane-capability.md) · [BFF 会话代理](./docs/guides/bff.md) · [当前已验证能力清单](./docs/status.md) |

---

## 路线图与持续迭代

- [x] **零预置人才成长、Hermes 对齐三层认知、段-级晋升、自主交接合岗与两层做梦（v2.0 – v2.5）**：已全量落地并通过 77 文件 / 673 项自动化测试验证。
- [x] **三维度运行时护栏、检索工具链最后一公里（`deep_read` / `academic_search`）与左移死链/占位符体检**：已落地。
- [ ] **v2.5 长程 100 题评测持续更新**：基于 v2.5 完整架构持续推进 100 题无监督运行并刷新公开榜单成绩。
- [ ] **按复杂度自适应扇出路由**：对简单叙事型题目自动路由至轻量团队或单会话。
- [ ] **补齐 FACT 网页引用验真与更强底座模型评测**：接入 `JINA_API_KEY` 跑通 DeepResearch Bench FACT 链路，并验证更强推理底座的上限表现。
- [ ] **可插拔搜索适配器与单 Key 快速启动**：在 `anysearch` 之外补充 Tavily / Brave / Exa 适配器，并支持单环境变量一键体验。

---

## 参与贡献与引用

欢迎提交 Issue 与 Pull Request。贡献规范请参阅 [`CONTRIBUTING.md`](./CONTRIBUTING.md)。

```bibtex
@software{evocrew2026,
  title  = {EvoCrew: A Long-Lived, Self-Evolving AI Agent Team Harness},
  author = {Zuckli},
  year   = {2026},
  url    = {https://github.com/Zuckli/evocrew}
}
```

## 开源协议

本项目基于 **[MIT License](./LICENSE)** 开源。Copyright © 2026 Zuckli.
