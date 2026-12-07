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
  <a href="http://112.126.90.244"><img src="https://img.shields.io/badge/%E5%9C%A8%E7%BA%BF%E8%AF%95%E7%94%A8-Live%20Demo-10B981.svg" alt="在线试用 Live Demo" /></a>
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="./README.en.md">English</a>
</p>

<p align="center">
  <a href="http://112.126.90.244"><strong>在线试用</strong></a> ·
  <a href="#为什么做-evocrew">项目灵感</a> ·
  <a href="#三层团队结构与工作流程">三层结构与运转方式</a> ·
  <a href="#基于-plane-打造的产品形态与特色功能">Plane 产品界面与功能</a> ·
  <a href="#核心自进化机制">核心机制</a> ·
  <a href="#benchmark-实证无人监督从-0-成长以开源小模型跑出榜单第-3">Benchmark 实证</a> ·
  <a href="#快速开始">快速开始</a>
</p>

---

> **在线产品试用已开放**：前往 **[http://112.126.90.244](http://112.126.90.244)**，输入任意邮箱免验证即可注册登录（附交互式新人指南）。站点预置了由真实大模型团队完整交付的旗舰项目 **「近半年新品竞品分析」**（含泳道、DAG 波次、交付报告 Pages、SHA-256 资产与 Worker `SKILL.md` 档案），并支持新建个人私有项目在**安全模拟模式**下走完规划、审批与交付闭环（因公网多租户沙箱安全设计尚未完全就绪，暂不对公网开放真实模型与 Shell 执行；如需深度体验真实大模型全链路，欢迎通过 GitHub 或 `zixiang0324@foxmail.com` 联系）。
>
> **Benchmark 里程碑**：在官方 **[DeepResearch Bench](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard)（中英全量 100 题）** 上，EvoCrew **评测全程无人监督、从 0 个 Worker 起步自进化**，仅用低成本开源模型 `deepseek-v4.1-flash` 跑出 **`56.37%`**（Insight 洞察力 `58.05%` 全榜第 2），位列官方 GPT-5.5 榜单 **第 3 名** → [**查看完整榜单对比、官方评分明细与同模型消融实验**](#benchmark-实证无人监督从-0-成长以开源小模型跑出榜单第-3)

## 为什么做 EvoCrew

这个项目的灵感来自**真实的团队与真实的项目管理**。

在现实世界里，一支成熟的研发或研究团队做完一个项目后，并不会一切归零——项目虽然结束了，但**团队留了下来**：整个团队沉淀了配合默契与规范，团队里的每一位成员也积累了属于自己的实战经验与专业手艺；下次再遇到同类需求，他们不需要从头摸索，只会越做越快、越做越好。

然而，今天绝大多数 Multi-Agent 系统与 Agent Team 依然是**一次性任务脚本**：每次接到需求临时拉起几个 Agent，任务一结束，状态和经验瞬间清零，下次一切重来。

**EvoCrew**（*Tasks end. Teams stay.* —— 任务会结束，团队留下来）想要改变这一点。我们把多智能体协作建模为一支**长期存续、能够自我进化的真实组织**，并让整套执行引擎（Harness）**自然融入日常项目管理工作流**之中。

https://github.com/user-attachments/assets/fed116fd-30e6-41f4-9328-f471b3b5082f

---

## 三层团队结构与工作流程

EvoCrew 参照真实组织的协作方式，设计了清晰的**三层结构**：**Superagent（PM）→ 团队与 Leader（项目负责人）→ Worker（团队成员）**，并在项目结束后通过**做梦机制（Team Dream）**完成组织复盘与整编。

<p align="center">
  <img src="./docs/assets/workflow-zh.svg" alt="EvoCrew 三层团队结构与工作流程" width="100%" />
</p>

完整的一次项目协作就像和一家真实工作室合作一样自然：

1. **PM 接单与分派团队**：你只需像跟项目经理聊天一样说出初步想法。最上层的 **Superagent（PM）** 会读取现有各支团队的画像与历史沉淀，自动判断是否归入已有项目、交给哪支成熟团队承接，或是拉起一支全新团队，并指定对应的 **Leader** 来接待你。
2. **与 Leader 沟通细化需求、规划 DAG**：进入项目对接后，你可以直接与 **Leader** 持续对话，补充业务边界、上传参考文档或数据附件。等你确认完整需求与规划方案后，Leader 会将目标拆解为带前后依赖关系的 **DAG 任务项**，分配给队内合适的专才——如果现有成员覆盖不了某类工作，Leader 会**按需招募全新的白板成员**加入。
3. **成员并行执行、反馈卡点、自主沉淀 Skill**：每位 **Worker** 在各自隔离的工作区里按波次推进任务，逐个提交可核验的阶段成果；遇到信息缺口或异常时，主动向 Leader 反馈协调或调整方案。工作项通过验收后，Worker 会**自主复盘刚才的实战经历**，把真正可复用的方法论沉淀为自己的 **Skill（技能卡）** 与工作笔记。
4. **项目结束后的「做梦机制」（Team Dream）**：整个项目验收交付后，团队并不会就此解散，而是进入后台的**做梦整编阶段**。Leader 会从全局视角回顾这一轮协作：把跨成员的配合经验凝练进精简的《团队手册》，对持续稳定交付的成员晋升段位，对技能重叠的岗位发起**同事间自主交接合岗**，将阶段性用不上的垂直专才温和转入**储备池**——让团队在一次次项目中不断变强，却始终保持精干。

---

## 基于 Plane 打造的产品形态与特色功能

这套 Harness 并不是一个只能跑在终端里的黑盒脚本，它**天然为真实项目管理而生**——项目、任务项、状态流转、附件、审批与交付物都可以无缝接入标准项目管理体系。

我们已基于开源项目管理工具 **[Plane](https://github.com/makeplane/plane)** 开发了完整的产品前端，现已开放**公网在线产品试用站：[http://112.126.90.244](http://112.126.90.244)**（输入任意邮箱免验证即可注册登录），让你像在现代项目管理工具里带一支真实团队一样，直观地与你的 AI 团队协作。

> **在线试用说明**：登录后将自动进入预制只读旗舰项目 **「近半年新品竞品分析」**（真实大模型全链路产出），并配有右上角交互式「新人指南」；你也可以新建属于自己的**私有项目**，通过内置安全模拟引擎（Fixture）完整演练 Superagent PM 路由、规划确认、审批与交付闭环。公网版暂不对开放互联网暴露真实大模型与 Shell 执行权限（非系统能力限制，出于公网多租户沙箱安全考量）；如需深度体验真实模型全链路，欢迎联系 GitHub 或 `zixiang0324@foxmail.com`。

### 1. PM 接待需求、匹配团队并转接项目 Leader 细化规划

在统一对话入口说出你的初步需求，**Superagent（PM）** 会评估现有项目与团队画像，给出明确的归属与建队建议；确认后直接转接给指定团队的 **Leader**，与你继续沟通细节、支持直接上传文件附件，并在你批准规划方案后才正式开工。

<p align="center">
  <img src="./docs/assets/product/superagent-pm-chat.png" alt="Superagent（PM）接待需求、匹配团队并转接项目 Leader" width="100%" />
</p>

### 2. 项目泳道图：实时掌握每个任务项的状态流转

工作项自动映射到项目泳道视图中——从 **等待前置依赖 → 就绪待派发 → Worker 实时执行中 → Leader 验收与自进化 → 已验收固化**，每个任务处于什么环节、由哪位成员负责、产出了多少交付物，全都一目了然；左下角随时可展开实时运行停靠窗，查看成员当前正在做什么。

<p align="center">
  <img src="./docs/assets/product/project-swimlane.png" alt="基于 Plane 的实时进展泳道图" width="100%" />
</p>

### 3. 前后依赖波次（DAG）与按成员泳道的多元视角

除了经典列表和状态泳道，项目页面还内置了**前后依赖波次（DAG）**与**按负责成员查看**视角：你可以一眼看清第 1 波由谁打底、第 2 波哪几位成员双线并行、第 3 波由谁汇总交付，也能按单个 Worker 查看其名下全部任务与交付成果。

<p align="center">
  <img src="./docs/assets/product/project-dag-waves.png" alt="前后依赖波次（DAG）工作项视图" width="100%" />
</p>

### 4. 数字团队广场：清晰管理每一支长期成长的团队

在**数字团队广场**中，你可以像浏览公司组织架构一样查看每一支长期存续的团队——看到每支团队的统筹 Leader、活跃专才与白板储备、团队累计沉淀的 Skill 技能数与已校验交付资产，随时复用成熟团队承接新项目。

<p align="center">
  <img src="./docs/assets/product/teams-plaza.png" alt="数字团队广场与团队名录" width="100%" />
</p>

### 5. 拥有专属头像、花名、画像与技能库的 Worker 个人档案

在 EvoCrew 里，每位 Worker 都不是冷冰冰的 `agent_01`，而是拥有**专属手绘头像、雅致花名、能力标签、个人能力画像、成长履历与作品集**的真实团队成员。点开任意成员主页，即可查阅其从实战中自主沉淀出的每一份 `SKILL.md` 技能手册与历史参与项目。

<p align="center">
  <img src="./docs/assets/product/worker-profile.png" alt="Worker 个人档案：手绘头像、花名、能力画像与沉淀技能库" width="100%" />
</p>

---

## 核心自进化机制

为了保证团队跑过几十上百个项目之后**真正越用越强、而不至于越用越乱**，EvoCrew 在最新架构（v2.5）中落定了五项关键机制：

- **从 0 个员工按需生长，拒绝僵化模板**：团队不需要预先硬编码一堆“角色人设”，可以从 **0 个 Worker** 起步，需要什么能力再招募白板新人（配合 120+ 去偏置自然花名池）；只有真正通过实战沉淀出个人 Skill 的成员才会毕业成为常驻专才，表现稳定的成员会按干净交付里程碑自动晋升段位。
- **分层个人记忆，记得住又不臃肿**：每位 Worker 拥有三层轻量认知——常驻的精简工作信条（`MEMORY.md`）、按时间沉淀的工作笔记目录，以及按需展开阅读的伞形技能手册（`SKILL.md` 及附属参考资料）。平时干活只挂轻量目录，真正用到时再精准查阅，既保留经验又不撑爆上下文。
- **专才并发执行 × 个人成长串行安全**：同一位成熟专才可以在各自隔离的沙箱中同时支持多个任务项，互不干扰；而涉及其个人技能更新、反思和合岗的演化动作严格按成员串行互斥，彻底避免并发写冲突。
- **两层「做梦机制」与同事自主交接合岗**：项目刚结束时先做单轮局部复盘（维护有字数上限的《团队手册》、处理明显重叠或闲置分流）；累积多轮项目后再做全局组织整编。当两位成员技能高度重叠需要合并时，不再由 Leader 粗糙代写合并文档，而是**把离任同事的笔记与技能原样交接给留任 Worker，由留任 Worker 亲自择优吸收、果断做减法**，最大程度保留真实手艺。
- **人在回路治理与生产级护栏**：面向真实协作，系统原生内置计划审批、执行中插话导控、成果人工验收与紧急撤销屏障；同时在底层配备时间/死循环护栏、深度网页/学术文献/数据直取工具与提交前死链体检，并由 PostgreSQL 17 持久化控制面保障崩溃可恢复、并发不串台。

> 想深入了解底层实现细节（数据库 18 份迁移、Hermes 记忆对齐、KV-Cache 前缀分层、两层 Team Dream 门控、三维度护栏与多副本并发收敛），可参阅 [`docs/architecture/`](./docs/architecture/) 中的完整设计文档。

---

## Benchmark 实证：无人监督从 0 成长，以开源小模型跑出榜单第 3

虽然 EvoCrew 在真实业务中拥有完整的人类审批、对话细化与验收反馈闭环，但为了**极致验证这套长期团队自进化机制本身的硬实力**，我们在官方 **[DeepResearch Bench](https://github.com/Ayanami0730/deep_research_bench)**（中英全量 **100 题**：中文 50 题 + 英文 50 题，覆盖 22 个学科）上做了一场极其严苛的压力测试：

- **评测全程完全无人工反馈监督**：100 题跑分期间**关闭全部人工反馈与中途介入**——零人工标注、零打分回传、零榜单特化提示词，团队完全靠自己完成交付、反思与夜间做梦演进。
- **从第 1 道题、0 个 Worker 开始从 0 成长**：零预置员工、零前置技能，从第 1 题起按需招募白板成员，在 100 道跨学科难题中自然长出专才分工与组织经验。
- **仅使用非常便宜的开源模型 `deepseek-v4.1-flash`**：无需昂贵的闭源旗舰推理模型，以极低推理成本跑完全部 100 题。
- **严格复现官方测评体系**：使用与官方榜单完全一致的评测管线（`gpt-5.6-luna` 清洗 + `gpt-5.5` RACE 官方裁判）。
- **跑出 `56.37%` 高分（精确均值 `56.3665%`），位列官方 GPT-5.5 榜单第 3 名**：100/100 题全部超越人类专家参考稿（>50%），其中 **Insight（洞察力）高达 `58.05%`（全榜第 2）**。这意味着——**哪怕在完全没人教、从 0 起步的极限评测里都能打到榜单第 3，在真实生产有人类持续反馈加持下更具潜力。**
- **分数结果已提交 HuggingFace 官方榜单，并在本仓库公开可核验明细**（原始生成文章正文未纳入仓库，后续迭代成绩将持续更新）：
  - **HuggingFace 官方榜单**：[`https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard`](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard)（已提交，待榜单合并展示）
  - **本仓库可审计结果路径**：[`benchmarks/deepresearch-bench/results/race/`](./benchmarks/deepresearch-bench/results/race/)
    - [`race_result.txt`](./benchmarks/deepresearch-bench/results/race/race_result.txt) — 官方口径五项总分汇总
    - [`raw_results.jsonl`](./benchmarks/deepresearch-bench/results/race/raw_results.jsonl) — 100 题逐题官方评分明细

### 官方 GPT-5.5 排行榜对照（All-100）

| 排名 | 系统 / 提交 | Overall ↑ | Comprehensiveness | Insight | Instruction Following | Readability | 备注 |
| :---: | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | `TerseMind DeepResearch` | 56.82% | 58.03% | 58.25% | 56.34% | 51.26% | — |
| 2 | `cellcog-max` | 56.72% | 57.06% | 57.67% | 56.58% | 53.81% | — |
| **3** | **EvoCrew** | **56.37%** | **56.62%** | **58.05%** | **56.06%** | **52.00%** | **`deepseek-v4.1-flash` · 评测全程零人工介入 · 0 Worker 从 0 成长** |
| 4 | `beane-harness` | 56.14% | 56.72% | 56.93% | 56.17% | 52.81% | — |
| 5 | `ATH-Voicepica-DeepResearch` | 55.99% | 56.37% | 56.77% | 55.92% | 53.27% | — |
| 6 | `deep-cove-research-pro` | 55.71% | 56.25% | 56.40% | 55.81% | 52.55% | — |
| *参考* | `gemini-2.5-pro-deepresearch` | 49.98% | 50.01% | 49.92% | 50.22% | 49.58% | 官方闭源参考（EvoCrew 100 胜 0 负） |
| *参考* | `openai-deepresearch` | 47.84% | 48.05% | 46.69% | 49.29% | 47.62% | 官方闭源参考（EvoCrew 100 胜 0 负） |
| *参考* | `perplexity-Research` | 43.05% | 41.78% | 41.27% | 45.31% | 46.03% | 官方闭源参考（EvoCrew 100 胜 0 负） |

> **说明**：上表 `56.37%` 为全量 100 题官方评分结果（中文 50 题 `57.15%` · 英文 50 题 `55.58%` · `100/100 >50%` · `65/100 >55%` · `11/100 >60%`），后续将随架构演进持续刷新。由于不同榜单系统的底层模型与搜索引擎各不相同，下方同模型三臂配对消融用于严格拆解纯架构净收益。

### 同模型三臂配对消融（N = 12 · 证明自进化带来的真实复利）

在完全相同的 `deepseek-v4.1-flash`、相同检索工具与逐字一致输出契约下，对比「单会话直出 (`pi-single`)」「每次冷启动多智能体 (`cold`)」「经自进化成长的成熟团队 (`warm`)」：

| 对比维度 | 指标 | 实测结果 | 说明 |
| --- | --- | --- | --- |
| **总架构净收益** (`warm − pi-single`) | Overall / Insight / Comp | **+1.37pp** / **+2.30pp** / **+1.91pp** | 三项 Bootstrap 95% CI 均严格大于 0（10 胜 2 负） |
| **纯自进化复利** (`warm − cold`) | 提速 & 提分同步发生 | **1.78× 提速** & **+0.95pp** | 成熟团队 `26.0 min` vs 冷启动 `46.2 min` · **11 胜 0 负 1 平** |
| **证据覆盖广度** (`N = 12`) | 独立可核验 URL 数 | **2.51× 引用广度** | 成熟团队 `90.0` vs 冷启动 `66.3` vs 单会话 `35.8` |

<p align="center">
  <img src="./benchmarks/deepresearch-bench/charts/ablation-delta-ci.svg" alt="DeepResearch Bench 12 题三臂配对消融森林图" width="100%" />
</p>

<p align="center">
  <img src="./benchmarks/deepresearch-bench/charts/efficiency-vs-quality.svg" alt="三臂质量、效率与引用广度对比" width="100%" />
</p>

> 完整评测报告、治理演进实证与复现脚本见 **[`benchmarks/deepresearch-bench/README.zh-CN.md`](./benchmarks/deepresearch-bench/README.zh-CN.md)**。

---

## 系统架构与目录

<p align="center">
  <img src="./docs/assets/architecture.svg" alt="EvoCrew 系统架构图" width="100%" />
</p>

仓库包含三个独立的 Node.js 服务与六个边界清晰的核心包，既可独立运行内置控制台，也可通过 BFF 与 Plane 适配器无缝对接基于 Plane 的完整产品前端：

| 目录 | 职责 |
| --- | --- |
| `apps/api` | 身份与租户映射、Plane BFF 会话代理、202 幂等命令、可续读 SSE、审批与紧急撤销屏障、只读侧聊、静态前端托管 |
| `apps/harness` | 持久控制环、Superagent（PM）路由、Leader 车道、多副本稳定调度、Tool Gateway、故障恢复、两层 Team Dream 与并行合岗交接 |
| `apps/worker` | 租约领取/续租、隔离 CoW 沙箱、按角色路由的 Pi 会话、三维度运行护栏、成果快照结算与个人反思 |
| `apps/web` | 内置轻量控制台（Superagent、项目对话、团队名录、工作项、审批、资产、验收） |
| `packages/agent-core` | 零业务词的第 0 环通用 Agent 内核（CI 红线检查保障纯净解耦） |
| `packages/domain` | 不可变经验与身份规则、权限政策、逻辑动作槽与公开事件脱敏 |
| `packages/db` | PostgreSQL 17 持久化层（18 份可逆迁移 `001–018`）、事务锁、120+ 无偏置花名池 |
| `packages/contracts` | Zod v2 冻结契约、状态机与错误码定义 |
| `packages/adapters` | 可插拔 PM 适配器（本地 fixture 与 Plane HTTP API）、SSH/Slurm 作业执行器、对象存储与单机 CoW VFS |
| `packages/role-extensions` | 按角色隔离的工具扩展路由：`anysearch`、`academic_search`、`deep_read`（PDF/HTML/数据直取与 URL 核验账本）与 Hermes 画像技能工具 |

---

## 快速开始

### 方式一：3 分钟 Docker 一键体验（零本机依赖）

无需配置任何 API Key，直接启动完整演示栈（PostgreSQL 17 + Harness + API/Web + Worker）：

```bash
git clone https://github.com/Zuckli/evocrew.git
cd evocrew
docker compose up --build
```

浏览器打开 **<http://127.0.0.1:4100>**，输入演示令牌 `demo-user-token`，即可完整体验「进入示例项目 → 审批计划 → 派发执行 → 接受成果 → 项目验收」闭环。停止容器并保留数据：

```bash
docker compose down
```

### 方式二：本地开发与全量 673 项自动化测试

需要 **Node.js >= 24**、**npm 11+** 与 **Docker**（用于启动本地开发/测试 PostgreSQL 17）：

```bash
npm ci
npm run db:up        # 在 127.0.0.1:55491 启动 PostgreSQL 17（harness_dev / harness_test）
npm run verify       # 类型检查 + 前端构建 + 全部 77 个测试文件 / 673 个用例
npm run demo         # 启动本地三服务，访问 http://127.0.0.1:4100
```

接入真实大模型（LiteLLM / OpenAI / Anthropic 等）、接入开源 Plane 实例，或部署单机多进程集群（`2 Harness × 2 Worker`），请参阅：
- [真实模型、作业后端与容器部署指南](./docs/guides/real-environment.md)
- [Plane 集成与能力探测指南](./docs/guides/plane-capability.md)
- [单机多进程部署指南](./docs/guides/single-host.md)

---

## 文档导航

| 分类 | 文档 |
| --- | --- |
| **基准评测** | [DeepResearch Bench 完整评测与消融（中文）](./benchmarks/deepresearch-bench/README.zh-CN.md) · [English Report](./benchmarks/deepresearch-bench/README.md) · [100 题官方评分目录](./benchmarks/deepresearch-bench/results/race/) |
| **组织自进化设计** | [v2.5 法医诊断与演进](./docs/architecture/org-self-evolution-v2.5-forensic-and-evolution.md) · [v2.4 段-级体系、自主交接合岗与两层做梦](./docs/architecture/org-self-evolution-v2.4-rank-handover-and-two-layer-dream.md) · [v2.2 洁净信号与笔记目录](./docs/architecture/org-self-evolution-v2.2-clean-signal-and-memory.md) · [v2.1 Hermes 对齐](./docs/architecture/org-self-evolution-v2.1-hermes-alignment.md) · [v2 期望驱动成长链](./docs/architecture/org-self-evolution-v2.md) |
| **核心架构** | [活契约与夜间团队做梦](./docs/architecture/living-contracts-and-team-dream.md) · [Worker 技能自进化](./docs/architecture/worker-self-evolution.md) · [交付导控与归档](./docs/architecture/worker-delivery-steering-and-archive.md) · [安全模型](./SECURITY.md) |
| **协议与运维** | [HTTP / SSE 与 Superagent 协议](./docs/guides/protocol.md) · [数据库迁移与恢复](./docs/guides/migrations-and-recovery.md) · [BFF 会话代理](./docs/guides/bff.md) · [当前已验证能力清单](./docs/status.md) |

---

## 路线图

- [x] **三层组织协作与自进化架构（v2.5）**：零预置按需招聘、分层个人记忆、段-级晋升、Worker 自主交接合岗、两层做梦与三维度运行时护栏（77 测试文件 / 673 用例全绿）。
- [x] **基于 Plane 的产品集成与多视图体验**：Superagent PM 接待、Leader 需求沟通与附件上传、实时进展泳道、DAG 波次视图、数字团队广场与 Worker 个人档案。
- [x] **开放基于 Plane 的在线产品试用页面**：已上线 **[http://112.126.90.244](http://112.126.90.244)**，支持免验证注册、浏览真实大模型交付的旗舰项目与安全模拟闭环体验。
- [ ] **持续刷新 DeepResearch Bench 长程评测与 FACT 网页引用验真**：接入 `JINA_API_KEY` 补齐 FACT 验真并探索更强推理底座。
- [ ] **自适应任务路由与更多可插拔搜索源**：对轻量任务自动匹配精简编排，补充 Tavily / Brave / Exa 搜索适配器。

---

## 参与贡献与开源协议

欢迎提交 Issue 与 Pull Request，贡献规范见 [`CONTRIBUTING.md`](./CONTRIBUTING.md)。

```bibtex
@software{evocrew2026,
  title  = {EvoCrew: A Long-Lived, Self-Evolving AI Agent Team Harness},
  author = {Zuckli},
  year   = {2026},
  url    = {https://github.com/Zuckli/evocrew}
}
```

本项目基于 **[MIT License](./LICENSE)** 开源。Copyright © 2026 Zuckli.
