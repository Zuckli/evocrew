<p align="center">
  <img src="./docs/assets/hero-banner.svg" alt="EvoCrew — 任务会结束，团队留下来。" width="100%" />
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-4F46E5.svg" alt="MIT License" /></a>
  <a href="https://github.com/Zuckli/evocrew/actions/workflows/ci.yml"><img src="https://github.com/Zuckli/evocrew/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D24-059669.svg" alt="Node >= 24" />
  <img src="https://img.shields.io/badge/PostgreSQL-17-336791.svg" alt="PostgreSQL 17" />
  <a href="./benchmarks/deepresearch-bench/README.zh-CN.md"><img src="https://img.shields.io/badge/DeepResearch%20Bench-55.68%25%20(100%2F100)-6366F1.svg" alt="DeepResearch Bench 55.68%" /></a>
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="#为什么做-evocrew">为什么做 EvoCrew</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#基准评测与消融实验">评测与消融</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#文档导航">文档导航</a> ·
  <a href="#路线图与已知局限">路线图与局限</a>
</p>

---

**EvoCrew** 是一个面向工程落地的**长期自进化 AI 协作团队 Harness**（*Tasks end. Teams stay.* —— 任务会结束，团队留下来）。

大多数 Multi-Agent 框架在每次任务时临时拉起一次性蜂群，任务一结束经验全部清零。EvoCrew 把 Agent 团队当作一个**持久化组织**：项目有终点，而团队编制、个人 `SKILL.md` 专长库、有界团队公约（`Team Playbook`）与审计账本留在 PostgreSQL 中，并在跨项目间通过夜间做梦整编（`__team_dream__`）持续沉淀复利。

https://github.com/user-attachments/assets/0978e766-390a-4412-b63b-e972a407f221

> *90 秒概念演示短片（原画版 `evocrew-launch.mp4` 见 [`v0.1.0` Release](https://github.com/Zuckli/evocrew/releases/tag/v0.1.0)）。宣传片呈现的是最终态产品界面构想；本仓库包含完整的 API / Harness / Worker 后端运行时、PostgreSQL 控制平面、内置 React/Vite 工作台 `apps/web`，以及面向 Plane CE 的可选 HTTP 协议集成。*

---

## 为什么做 EvoCrew

| 维度 | 传统一次性 Multi-Agent 脚本 | **EvoCrew** |
| --- | --- | --- |
| **团队生命周期** | 每次任务临时创建，用完即焚 | **长期持久化编制**：白板新人逐步毕业为专长成员，跨项目复用并在高并发时按需分身、事后归并回收 |
| **长期记忆管理** | 不断堆叠 Prompt / RAG，越用越臃肿失控 | **夜间做梦整编（`__team_dream__`）**：NREM 跳过零摩擦顺风局，REM 清洗方言漂移并将 `Team Playbook` 严格收敛在 ≤2,000 字 |
| **执行与交付安全** | 自由工具循环 + 共享目录互相覆盖 | **独立 CoW VFS 沙箱 + 活契约左移自检**：Worker 本地执行 `verify_command` 自验、宿主签发动作槽、仅 Leader 拥有不可变版本提交权 |
| **控制平面可靠性** | 内存事件循环，进程重启即丢状态 | **PostgreSQL 权威控制面**：202 幂等命令、CAS 版本号、`SKIP LOCKED` 租约与过期回收、epoch fencing、持久 SSE 游标续读 |
| **工程可验证性** | 以演示脚本为主，缺少回归保障 | **614 个自动化测试**：覆盖真实 PostgreSQL 约束/并发、HTTP/SSE、Worker 租约结算、React DOM 与 2×2 多进程不变量自检 |

---

## 系统架构

<p align="center">
  <img src="./docs/assets/architecture.svg" alt="EvoCrew 系统架构图" width="100%" />
</p>

仓库由三个独立 Node.js 服务和六个边界清晰的核心包组成：

| 目录 | 职责 |
| --- | --- |
| `apps/api` | 身份/租户映射、BFF 会话代理、202 幂等命令、可续读 SSE、审批与紧急撤销屏障、严格只读侧聊、静态前端托管 |
| `apps/harness` | 持久命令/outbox/inbox/timer 控制环、Superagent 路由（规则或隔离 `pi` 车道）、epoch-fenced Leader 车道、租约调度、Tool Gateway、夜间 Team Dream、PM/作业对账 |
| `apps/worker` | 租约领取/续租、显式 context manifest、独立 CoW VFS 沙箱、按实例路由的 Pi 会话、静默卡死检测与 `agent_settled` 快照结算 |
| `apps/web` | 内置 React 19 / Vite 控制台（Superagent、项目对话、团队分支、工作项/作业状态、审批、资产、只读侧聊、验收） |
| `packages/agent-core` | **第 0 环零业务词内核**：由 `redline.test.ts` 强制禁止产品名词进入核心循环，完全由声明式 `AgentProfile` 驱动，证据只来自回执 |
| `packages/domain` | 不可变经验与分身规则、fencing、权限政策、逻辑动作槽、`outcome_unknown` 门槛、公开事件脱敏裁剪 |
| `packages/db` | PostgreSQL 17 DDL（15 个可逆迁移）、唯一约束、不可变触发器、短事务、CAS revision、`SKIP LOCKED` |
| `packages/contracts` | 冻结的 Zod v2 契约、错误码、状态机迁移表与公开事件白名单 |
| `packages/adapters` | 可插拔 PM（本地 fixture 与 Plane HTTP API）、命令/SSH/Slurm 作业适配器、本地不可变对象存储、单机 CoW VFS |
| `packages/role-extensions` | Fail-closed 的每实例 Pi `ResourceLoader` 角色扩展路由与 `anysearch` 检索扩展 |

---

## 基准评测与消融实验

EvoCrew 在官方 **[DeepResearch Bench](https://github.com/Ayanami0730/deep_research_bench)** 中英全集（100 题：中文 50 题 + 英文 50 题，覆盖 22 个学科）上完成了端到端官方裁判评测（`gpt-5.6-luna` 清洗 + `gpt-5.5` RACE）。为把“底座模型实力”和“编排架构价值”严格拆开，还在同一模型（`deepseek-v4.1-flash`）、同一检索工具与逐字一致输出契约下完成了 **12 题分层锚点三臂配对消融**（锚点均值 `55.69%` 与全量 100 题 `55.68%` 误差仅 `0.01pp`）。

> **重要说明 —— 零起跑、零人工调优的 v0.1 早期粗坯基线（后续仍有显著提分空间）**
>
> 本组跑分完全由一支**从零经验起步的空白团队**连续跑完 100 题得到，全程**零题目微调、零榜单特化提示词、零人工调参或中途介入**，且底座仅使用了轻量快速模型（`deepseek-v4.1-flash`）。
>
> 更关键的是，当前 v0.1 仍有多个**尚未完善甚至已观测到失效的核心治理机制**，直接拖累了现阶段得分：
> - **个人 Skill 治理目前失效**：100 题中 9 位成员的 active `SKILL.md` 从 `3 → 584` 项无界线性膨胀（人均约 65 条），缺少剪枝、语义归并、衰减淘汰与相关性检索；同时夜间 REM 去方言在 `#76–#100` 连续 25 题退化为 `0`。
> - **共享模板与分身归并机制尚未真正跑通**：`shared_assets` 共享模板几乎全程为 `0`，分身 `fork` 在 100 题中仅触发 1 次（且撞上 `team_dream_failed`），尚未完成完整的归并/转正闭环。
> - **尚未做终局可读性压缩与自适应路由**：多专才合流稿均长 ~78k 字导致 `Readability −1.98pp`；人文/软科学综述题（`DRB-32`、`DRB-100`）也一律固定重扇出。
>
> 因此，请将当前 **`55.68%`（全量 100 题）** 与 **`+0.92pp`（消融总分）** 视为 **v0.1 未完善、未调优状态下的保守下限**——随着上述治理闭环逐一补齐（甚至在换更强底座模型之前），分数和稳定性都有望明显进一步提升。

### 核心实测结果

| 评测项 | 指标 | 实测结果 | 说明 |
| --- | --- | --- | --- |
| **全量 100 题热团队** (`fanout-warm`) | 官方 RACE 总分 | **55.68%** | 中文 50 题 `56.12%` · 英文 50 题 `55.24%` · **100/100** 全部超越专家参考稿 (>50%) |
| **配对消融（`warm − pi-single`, N=12）** | Insight / Comprehensiveness | **+1.79pp** / **+1.45pp** | 两项 Bootstrap 95% CI 均严格大于 0（`[+0.72, +2.86]` / `[+0.13, +2.59]`） |
| **配对消融（`warm − cold`, N=12）** | 热团队墙钟提速 | **1.78× 提速** | 热团队 `26.0 min` vs 冷启动 `46.2 min` · Overall `+0.50pp`（9胜/2负/1平） |
| **证据广度（N=12）** | 独立可核验 URL 数 | **2.51× 引用广度** | 热团队 `90.0` vs 冷启动 `66.3` vs 单会话 `35.8` |
| **诚实短板（`warm − pi-single`, N=12）** | Readability（可读性） | **−1.98pp** | 0胜/12负（`[-2.58, -1.42]`）— 热团队报告均长 ~78k 字、信息更密导致可读性吃亏 |

### 三臂配对消融拆解（Bootstrap 95% 置信区间）

<p align="center">
  <img src="./benchmarks/deepresearch-bench/charts/ablation-delta-ci.svg" alt="DeepResearch Bench 12 题三臂配对消融森林图" width="100%" />
</p>

### 质量 × 耗时 × 证据广度对比

<p align="center">
  <img src="./benchmarks/deepresearch-bench/charts/efficiency-vs-quality.svg" alt="三臂质量、效率与引用广度对比" width="100%" />
</p>

### 100 题连续演化诊断：什么已经跑通，什么仍未完善

从零起跑连续跑完 100 题，把“已生效机制”和“未完善短板”清晰照了出来：夜间 Team Dream 整编成功把共享 `Team Playbook` 稳定收敛在 **595–979 字**（严格低于 2,000 字硬上限）；但与此同时，**个体 `SKILL.md` 治理尚未生效（`3 → 584` 项线性膨胀）**，且 `#76` 题之后 REM 去方言归零：

<p align="center">
  <img src="./benchmarks/deepresearch-bench/charts/longitudinal-evolution-100.svg" alt="100 题演化诊断：有界公约已收敛 vs 个体技能治理待完善" width="100%" />
</p>

> **完整评测报告、v0.1 未完善缺陷深度拆解、逐题明细、失败案例分析（`DRB-32`、`DRB-100`）、公开参考对照及复现脚本见 [`benchmarks/deepresearch-bench/README.zh-CN.md`](./benchmarks/deepresearch-bench/README.zh-CN.md)。** 全部 100 题与 12 题原始报告全文及官方裁判逐题打分 JSONL 均随 `v0.1.0` Release 公开，支持独立审计。

---

## 快速开始

### 方式一：3 分钟 Docker 一键演示（零本机依赖）

无需配置任何 API Key，直接启动完整演示栈（PostgreSQL 17 + Harness + API/Web + Worker）：

```bash
git clone https://github.com/Zuckli/evocrew.git
cd evocrew
docker compose up --build
```

浏览器打开 **<http://127.0.0.1:4100>**，输入演示令牌 `demo-user-token` 即可体验完整闭环：进入示例项目 → **审批**页批准计划范围 → **工作项**页请求执行 → 观察 Worker 领取租约并发布快照 → 接受工作项成果 → **验收**页完成项目交付（项目结束后长期团队与成员身份继续保留）。

停止容器并保留演示数据：

```bash
docker compose down
```

### 方式二：本地开发与全量 614 个测试验证

需要 **Node.js >= 24**、**npm 11+** 与 **Docker**（用于启动自带 `harness_dev` 和 `harness_test` 双库的 PostgreSQL 17）：

```bash
npm ci
npm run db:up        # 在 127.0.0.1:55491 启动本地开发/测试 PostgreSQL 17
npm run verify       # 依次执行严格类型检查、前端构建与全部 614 个自动化测试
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
| **基准评测** | [DeepResearch Bench 完整评测与消融（中文）](./benchmarks/deepresearch-bench/README.zh-CN.md) · [English Report](./benchmarks/deepresearch-bench/README.md) |
| **核心架构** | [通用活契约与夜间团队做梦整编](./docs/architecture/living-contracts-and-team-dream.md) · [Worker 技能自进化](./docs/architecture/worker-self-evolution.md) · [交付导控与归档](./docs/architecture/worker-delivery-steering-and-archive.md) · [第 0 环内核](./packages/agent-core/README.md) |
| **协议与运维** | [HTTP / SSE 与 Superagent 协议](./docs/guides/protocol.md) · [真实模型、作业后端与容器部署](./docs/guides/real-environment.md) · [单机多进程架构](./docs/guides/single-host.md) · [数据库迁移与恢复](./docs/guides/migrations-and-recovery.md) |
| **集成与状态** | [作业状态机与 Slurm 适配](./docs/guides/jobs.md) · [Plane 能力探测与同步](./docs/guides/plane-capability.md) · [BFF 会话代理](./docs/guides/bff.md) · [当前已验证能力清单](./docs/status.md) |

---

## 路线图与已知局限

以下如实列出 v0.1 当前尚未完善的机制——逐一补齐这些短板，正是后续把评测分数与工程可用性推到更高水平的核心抓手：

- [ ] **个人 Skill 生命周期治理（P0）**：补齐单成员技能数量上限、语义聚类合并、基于复用率的衰减淘汰与按任务相关性检索，修复后期 REM 去方言退化（解决 `3 → 584` 无界膨胀与 `#76–#100` 清理归零）。
- [ ] **共享团队资产与分身归并加固**：提高高技能规模下 `team_dream` 的稳定性，真正打通 `shared_assets` 跨成员模板提炼与临时分身归并/转正闭环。
- [ ] **终局可读性压缩门禁**：针对消融中暴露的 `−1.98pp` Readability 短板，增加终局结构提炼与去冗重写阶段，在保留高引用密度的前提下提升阅读体验。
- [ ] **按复杂度自适应扇出路由**：对 `DRB-32` / `DRB-100` 这类人文与软科学综述自动路由到轻量执行或小团队，避免“一刀切”重扇出。
- [ ] **补齐 FACT 引用验真与更强底座评测**：接入 `JINA_API_KEY` 跑通 DeepResearch Bench FACT 网页抓取验真，并在超越 `deepseek-v4.1-flash` 的更强推理模型上复测。
- [ ] **可插拔搜索适配器与单 Key 快速启动**：在 `anysearch` 之外补充 Tavily / Brave / Exa 适配器，并支持单环境变量（`OPENAI_API_KEY` / `DEEPSEEK_API_KEY`）一键体验。

---

## 参与贡献与引用

欢迎提交 Issue 与 Pull Request，尤其是搜索适配器、FACT 评测复现、可读性门禁与前端控制台改进。贡献规范请参阅 [`CONTRIBUTING.md`](./CONTRIBUTING.md)。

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
