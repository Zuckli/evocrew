# DeepResearch Bench 评测结果、榜单表现与三臂消融实验

[English](./README.md) | 简体中文

本目录记录 EvoCrew 在官方 **[DeepResearch Bench](https://github.com/Ayanami0730/deep_research_bench)** 中英全集（100 题：中文 50 题 + 英文 50 题，覆盖 22 个学科）上的完整可审计评测结果，包括：
1. **官方全量 100 题评测成绩（持续更新中）**：**`56.37%`**（精确均值 `56.3665%`），在官方 **[DeepResearch Bench Leaderboard (GPT-5.5)](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard)** 排名 **第 3**；
2. **同底座三臂配对消融实验（N = 12）**：把“底座模型能力”与“团队编排 + 自进化架构价值”严格拆解为可证伪的独立分量。

> **核心亮点 —— 评测全程零人工介入 × 从第 1 题 0 个 Worker 从 0 成长 × 极低成本开源模型**
>
> - **评测全程完全无人监督**：EvoCrew 在生产环境原生支持完整的人工审批、导控与验收闭环；而在本次 100 题基准测试中，我们刻意关闭全部人工介入——全程零人工标注、零打分回传、零针对题目的提示词微调、零中途人工干预，仅凭团队自身项目交付、客观协作信号、个人反思与夜间整编完成自进化。
> - **从第 1 道题、0 个 Worker 开始从 0 成长**：零预置员工、零前置技能，从第 1 题起按需现雇白板、在真实任务中自发沉淀 `SKILL.md` 与工作笔记并成长为专才，跨项目复利沉淀组织经验与分工协作。
> - **极低成本开源底座模型**：全部 100 题均运行于轻量、极低成本的开源模型 **`deepseek-v4.1-flash`**（无需昂贵闭源旗舰推理模型）。
> - **与官方完全一致的评测体系**：严格采用官方 DeepResearch Bench 评测管线（`gpt-5.6-luna` 清洗 + `gpt-5.5` RACE 裁判，`MAX_OUTPUT_TOKENS=64000`）。
> - **结果已提交官方 HuggingFace 排行榜并随本仓库公开可审计明细**：
>   - 官方 HuggingFace 榜单：[`muset-ai/DeepResearch-Bench-Leaderboard`](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard)（已提交，待榜单合并更新）
>   - 本仓库可审计结果路径：**[`benchmarks/deepresearch-bench/results/race/`](./results/race/)**（包含 `race_result.txt` 五项总分汇总与 `raw_results.jsonl` 逐题分；原始文章正文未纳入本开源仓库，后续迭代成绩将持续更新）

---

## 评测说明卡（Eval Card）

| 项目 | 配置与口径 |
| --- | --- |
| **基准测试集** | [DeepResearch Bench](https://github.com/Ayanami0730/deep_research_bench) — 中英全量 100 题（ZH `#1–#50`、EN `#51–#100`，22 个学科领域） |
| **执行底座模型** | **`deepseek-v4.1-flash`**（极低成本开源模型，经 LiteLLM；三臂消融底座、推理预算与输出上限完全一致） |
| **初始团队状态** | **0 个 Worker（零预置员工、零前置技能）**，由系统在真实任务中自然招聘、分化、沉淀并整编 |
| **人工监督 / 干预** | **完全为零** —— 零人工反馈监督、零榜单刷题提示词、零中途人工改写 |
| **官方裁判链路** | 与官方完全一致：`gpt-5.6-luna` 清洗 + `gpt-5.5` RACE 官方裁判（`MAX_OUTPUT_TOKENS=64000`） |
| **官方榜单路径** | [HuggingFace · `muset-ai/DeepResearch-Bench-Leaderboard`](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard) |
| **本仓库可审计路径** | [`results/race/`](./results/race/)（`race_result.txt` / `raw_results.jsonl`，不含文章原文）与 [`results/`](./results/)（12 题同模型配对消融明细） |

---

## 1. 官方 100 题评测成绩与排行榜对比（56.37% · 排名第 3）

### 1.1 五项核心得分（`results/race/race_result.txt`）

| 子集 | 题数 N | Overall | Comprehensiveness | Insight | Instruction Following | Readability | 超越专家参考稿 (>50%) | >55% | >60% |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **All-100 全集** | 100 | **56.37%** *(56.3665%)* | **56.62%** | **58.05%** | **56.06%** | **52.00%** | **100 / 100** | **65** | **11** |
| ZH-50 (`#1–#50`) | 50 | **57.15%** | 57.31% | **58.65%** | 57.30% | 52.62% | 50 / 50 | 38 | 8 |
| EN-50 (`#51–#100`) | 50 | **55.58%** | 55.93% | **57.45%** | 54.82% | 51.37% | 50 / 50 | 27 | 3 |

- **全集稳健性**：100 题全部超越专家参考稿（最低分 `52.60%`、中位数 `55.80%`、最高分 `64.10%`），`65 / 100` 题超过 `55%`，`11 / 100` 题超过 `60%`。

### 1.2 官方 HuggingFace GPT-5.5 排行榜对照（排名第 3）

对照官方 [DeepResearch Bench Leaderboard (`data_gpt55/leaderboard.csv`)](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard) 截至 `2026-12-10` 全部公开系统：

> **方法论提示**：不同榜单系统的底层模型、搜索引擎与评测时期各不相同，下表用于直观定位综合量级；严格的“编排与自进化净增益”归因请以第 3 节同底座三臂配对消融为准。

| 排名 | 系统 / 提交 | Overall ↑ | Comprehensiveness | Insight | Instruction Following | Readability | 备注 |
| :---: | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | `TerseMind DeepResearch` | 56.82 | 58.03 | 58.25 | 56.34 | 51.26 | — |
| 2 | `cellcog-max` | 56.72 | 57.06 | 57.67 | 56.58 | 53.81 | — |
| **3** | **EvoCrew** | **56.37** | **56.62** | **58.05** | **56.06** | **52.00** | **`deepseek-v4.1-flash` · 评测全程零人工介入 · 0 Worker 起步（待榜单合并）** |
| 4 | `beane-harness` | 56.14 | 56.72 | 56.93 | 56.17 | 52.81 | — |
| 5 | `ATH-Voicepica-DeepResearch` | 55.99 | 56.37 | 56.77 | 55.92 | 53.27 | — |
| 6 | `deep-cove-research-pro` | 55.71 | 56.25 | 56.40 | 55.81 | 52.55 | — |
| 7 | `deep-cove-research` | 55.29 | 55.84 | 55.95 | 55.32 | 52.37 | — |
| 8 | `WhaleCloud-DocChain_0612` | 54.78 | 55.14 | 55.33 | 54.85 | 52.48 | — |
| 9 | `deep-dog-2` | 54.32 | 54.68 | 55.32 | 54.26 | 51.05 | — |
| 10 | `bodhi` | 54.07 | 54.15 | 54.60 | 54.41 | 51.87 | — |
| *参考* | `gemini-2.5-pro-deepresearch` | 49.98 | 50.01 | 49.92 | 50.22 | 49.58 | 官方闭源基线（EvoCrew 100 胜 0 负） |
| *参考* | `openai-deepresearch` | 47.84 | 48.05 | 46.69 | 49.29 | 47.62 | 官方闭源基线（EvoCrew 100 胜 0 负） |
| *参考* | `perplexity-Research` | 43.05 | 41.78 | 41.27 | 45.31 | 46.03 | 官方闭源基线（EvoCrew 100 胜 0 负） |
| *参考* | `grok-deeper-search` | 41.22 | 39.65 | 38.12 | 44.62 | 45.72 | 官方闭源基线（EvoCrew 100 胜 0 负） |

值得注意的是，EvoCrew 仅凭低成本的 `deepseek-v4.1-flash`，其 **Insight 维度达到 `58.05%`**——位居整个榜单第 2（超越 `cellcog-max 57.67%` 与 `beane-harness 56.93%`），充分验证了即便在评测全程关闭人工反馈的情况下，多专才并行扇出 + 长期团队自进化仍能带来显著的分析深度复利。

---

## 2. 从 v0.1 到 v2.5：架构演进如何修复早期短板

在早期 v0.1 的长程运行诊断中，我们清晰识别了若干可度量的组织治理短板：个人技能无界膨胀（`3 → 584`）、后期 REM 清洗退化、8 人固定编制锁死、速度红线诱导缩水等。在随后 **v2.0 → v2.5** 的迭代中（完整设计均已开源于 [`docs/architecture/`](../../docs/architecture/)），这些核心机制已系统性重构并经实测验证：

| v0.1 早期暴露问题 | v2.0 – v2.5 已落地的系统性机制 | 实测验证效果 |
| --- | --- | --- |
| **8 人编制与并发耦合、临时分身膨胀** | **零预置按需现雇（`zero_preseed` + `always_fresh_hire`）+ 废除 `ephemeral_fork`**：允许同一专才并行执行多个业务项、个人演化按成员串行，配 120+ 无偏置中文人名池与 `reserve` 储备池 | `v23-en50` / `v24-en50` 全程 `0` 临时分身；同领域（DRB-55）5/6 工作项自然复用专才，白天 `skill_view` 达 9 次，得分 `56.23%` 居六臂第一 |
| **个人技能无界堆砌（`3 → 584`）与补丁肥胖** | **Hermes 对齐三层认知**：类级伞形 `SKILL.md`（10K/14K 水位回执分流至 `references/`）+ `MEMORY.md`（≤2,200 字）+ `member_notes`（Level-0 目录常驻 + `note_id` 直读 + 80 条上限）+ KV-Cache 三段前缀分层 | `v24-en50` 连续 21 题技能稳定控制在 ~47 项（人均 ~1.5 项），白天技能复用显著上升，三层脱壳 L0/L1/L2 泄漏全 `0` |
| **Leader 代合并手艺失真 & 资历倒挂** | **「段-级」晋升体系 + Worker 自主交接合岗（`worker_merge_absorption`）**：实战每满 3 个不同项目干净一次过直晋 1 整段；Leader 仅见「段」不见「级」；留任 Worker 挂只读 `handover/` VFS 择优吸收做减法、严禁自创 | 合岗交接多组并行、零手艺丢真；`project_dream` + 带冷却窗的 `global_org_dream` 两层做梦稳定运转 |
| **长程运行死循环 / 90 分钟强杀 / `bash+curl` 撞墙** | **三维度运行时护栏**（40/15/10 min 硬熔断 + 75% 软提醒 + 停滞循环哨兵）+ **`deep_read` / `academic_search` 升级**（HTML 附件发现 + 结构化直存 + URL 账本 + `submit_deliverable` 左移静态体检 + `bash` 连续 403/404 软摩擦）+ **双副本派单防竞态** | 根除跨成员 `generation` 排序弹回、双副本活租约误杀、休眠断租污染 Playbook 等 P0/P1 缺陷，全量测试通过 |

### 100 题跨项目长期演化诊断

![100 题跨项目演化诊断](./charts/longitudinal-evolution-100.svg)

---

## 3. 同底座三臂配对消融实验（N = 12）

单一榜单总分无法区分“底座模型强”与“编排架构有效”。为此分层抽取 **12 道锚点题**（ZH `#13,20,23,27,32,36` + EN `#57,63,68,79,86,100`，覆盖 9 个学科），在同一 `deepseek-v4.1-flash` 模型、同一检索工具与逐字相同输出契约下完成三臂配对拆解：

| 实验臂 | 保留机制 | 剥离变量 |
| --- | --- | --- |
| **`fanout-warm`** | DAG 扇出 + 活契约/评审返工 + 跨项目 `SKILL.md` + `Team Playbook` + 夜间 `__team_dream__` | 无 |
| **`fanout`（冷启动）** | 每题新建空白团队；保留日间扇出 / 活契约 / Leader 复核 | 0 历史技能、0 公约、0 做梦记忆 |
| **`pi-single`** | 同模型 + 同检索 + 同契约，单会话直出 | 全部多智能体与长期记忆机制 |

### 3.1 配对差值与 Bootstrap 95% 置信区间

![三臂消融森林图](./charts/ablation-delta-ci.svg)

#### 总架构净增益（`fanout-warm − pi-single`）

| 维度 | Warm | Single | Δ (pp) | Bootstrap 95% CI | 胜 / 负 / 平 |
| --- | ---: | ---: | ---: | ---: | :---: |
| **Overall RACE** | **56.14** | 54.77 | **+1.37** | `[+0.66, +2.02]` | 10 / 2 / 0 |
| **Comprehensiveness** | **56.34** | 54.43 | **+1.91** | `[+0.93, +2.78]` | 9 / 3 / 0 |
| **Insight** | **57.77** | 55.47 | **+2.30** | `[+1.48, +3.11]` | 11 / 1 / 0 |
| Instruction Following | 56.00 | 55.14 | +0.86 | `[+0.01, +1.91]` | 7 / 5 / 0 |
| **Readability** | 51.87 | **53.49** | **−1.62** | `[-2.23, -1.01]` | 1 / 11 / 0 |

#### 分量拆解

| 对比组 | Overall Δ (95% CI) | Insight Δ (95% CI) | Readability Δ (95% CI) | Overall 胜/负/平 |
| --- | ---: | ---: | ---: | :---: |
| **纯静态多智能体扇出** (`cold − pi`) | +0.42 `[-0.13, +1.01]` | **+0.96** `[+0.41, +1.57]` | **−1.14** `[-1.64, -0.63]` | 6 / 6 / 0 |
| **纯自进化与做梦复利** (`warm − cold`) | **+0.95** `[+0.53, +1.41]` | **+1.34** `[+0.79, +1.91]` | −0.48 `[-1.10, +0.15]` | **11 / 0 / 1** |

### 3.2 质量 × 耗时 × 证据广度

![质量、效率与引用广度对比](./charts/efficiency-vs-quality.svg)

| 指标（N = 12） | `fanout-warm` | `fanout`（冷启动） | `pi-single` |
| --- | ---: | ---: | ---: |
| **墙钟均值（min/题）** | **26.0 min** | 46.2 min | **8.9 min** |
| **墙钟中位（min/题）** | 26.6 min | 46.1 min | 8.3 min |
| **12 题总耗时** | 5.20 h | 9.24 h | 1.78 h |
| **平均正文字符数** | 78,244 | 48,722 | 38,272 |
| **平均内联 Markdown 链接** | **183.5** | 128.3 | 90.3 |
| **平均独立 URL 数** | **90.0** | 66.3 | 35.8 |

核心发现：
1. **洞察与覆盖度收益显著**：Insight `+2.30pp`、Comprehensiveness `+1.91pp`（Bootstrap 95% CI 均严格大于 0），独立可核验引用源达单会话 **2.51×**（`90.0` vs `35.8`）。
2. **长期自进化同时带来提速与提分**：热团队相对冷启动多智能体 **提速 1.78×**（`46.2 → 26.0 min`），Overall 提升 `+0.95pp`（**11 胜 0 负 1 平**）。
3. **诚实短板**：长报告信息密度带来 Readability 权衡（最新全集 Readability 已提升至 `52.00%`）；且极少数轻叙事题（如 `DRB-100`）单会话仍有优势，适合进一步引入自适应路由。

---

## 4. 复现步骤

详见英文报告 [Section 4: Reproducing the Benchmark](./README.md#4-reproducing-the-benchmark)。最简 5 分钟单题冒烟：

```bash
npm run db:up
npx tsx scripts/bench/drb-zh.ts \
  --arm both \
  --ids 20 \
  --spawn-stack \
  --model litellm/deepseek-v4.1-flash \
  --out .data/bench/smoke-drb20
```

---

## 5. 目录文件索引

```text
benchmarks/deepresearch-bench/
├── README.md                          # 英文完整评测报告
├── README.zh-CN.md                    # 本文（中文完整评测报告）
├── charts/
│   ├── ablation-delta-ci.svg          # 12 题三臂配对消融森林图（95% CI）
│   ├── efficiency-vs-quality.svg      # 质量 × 耗时 × 独立引用源对比
│   └── longitudinal-evolution-100.svg # 100 题基线纵向演化图
├── results/
│   ├── race/                          # ★ 官方 100 题评测结果（56.37% · 排名第 3，不含文章原文）
│   │   ├── race_result.txt            # 五项官方口径汇总分
│   │   └── raw_results.jsonl          # 100 题逐题官方评分明细
│   ├── ablation12-per-task.json       # 12 题三臂消融逐题明细
│   ├── ablation12-pair-stats.json     # 配对差值、95% CI 与胜负统计
│   └── h2h-reference.json             # 历史参考系统逐题对照
└── scripts/
    └── generate-charts.mjs            # 确定性 SVG 图表生成脚本
```
