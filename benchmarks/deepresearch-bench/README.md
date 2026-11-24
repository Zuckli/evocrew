# DeepResearch Bench Evaluation, Leaderboard Results & Controlled Ablation

English | [简体中文](./README.zh-CN.md)

This directory contains EvoCrew's complete, auditable evaluation on the official **[DeepResearch Bench](https://github.com/Ayanami0730/deep_research_bench)** (all 100 bilingual tasks: 50 Chinese + 50 English across 22 domains):
1. **Official All-100 Evaluation (continuously updated)**: **`56.37%`** (exact mean `56.3665%`), ranking **#3** on the official **[DeepResearch Bench Leaderboard (GPT-5.5)](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard)**;
2. **Same-Model 3-Arm Paired Ablation (`N = 12`)**: isolates multi-agent orchestration and cross-project self-evolution gains from base-model capability.

> **Key Milestone — Zero-Supervision Benchmark Run × Growing from 0 Workers Starting at Task #1 × Ultra-Low-Cost Open Model**
>
> - **Zero Human Supervision During Evaluation**: EvoCrew natively supports full human-in-the-loop approvals, steering, and acceptance in production; for this 100-task benchmark, we intentionally turned off all human intervention—no human labels, no score feedback loops, no benchmark-specific prompt tuning, and no mid-run steering—so the team evolved solely from project execution, objective collaboration signals, worker reflections, and two-layer Team Dream consolidation.
> - **Growing from 0 Workers Starting at Task #1**: zero pre-seeded staff and zero prior skills; starting from the very first task, the team hired fresh blank slates on demand, organically distilled `SKILL.md` skills and working notes, promoted specialists across projects, and reorganized itself autonomously.
> - **Ultra-Low-Cost Open-Source Base Model**: every task ran on the lightweight, inexpensive open model **`deepseek-v4.1-flash`** rather than an expensive closed frontier reasoning model.
> - **100% Official Evaluation Pipeline**: evaluated with the exact official DeepResearch Bench judge stack (`gpt-5.6-luna` cleaner + `gpt-5.5` RACE judge, `MAX_OUTPUT_TOKENS=64000`).
> - **Submitted to Official HuggingFace Leaderboard + Full Auditable Score Trails in Repo**:
>   - Official HuggingFace Leaderboard: [`muset-ai/DeepResearch-Bench-Leaderboard`](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard) (submitted, pending leaderboard merge)
>   - Auditable in-repo result path: **[`benchmarks/deepresearch-bench/results/race/`](./results/race/)** (`race_result.txt` aggregate metrics and per-task `raw_results.jsonl`; raw generated article texts are omitted from the git repo; scores will continue to update with ongoing runs)

---

## Eval Card

| Field | Specification |
| --- | --- |
| **Benchmark** | [DeepResearch Bench](https://github.com/Ayanami0730/deep_research_bench) — All 100 queries (50 ZH `#1–#50`, 50 EN `#51–#100`, 22 domains) |
| **Base Model** | **`deepseek-v4.1-flash`** via LiteLLM (inexpensive open-source model; identical across all ablation arms) |
| **Starting Roster** | **0 Workers (zero pre-seeded staff, zero prior skills)** — organically hired, graduated, and reorganized on demand |
| **Human Supervision During Eval** | **Zero** — all human feedback, task-specific coaching, and mid-run intervention disabled during benchmark evaluation |
| **Official Judge Pipeline** | Identical to official leaderboard: `gpt-5.6-luna` cleaner + `gpt-5.5` RACE judge (`MAX_OUTPUT_TOKENS=64000`) |
| **Official Leaderboard** | [HuggingFace · `muset-ai/DeepResearch-Bench-Leaderboard`](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard) |
| **Auditable Result Paths** | [`results/race/`](./results/race/) (`race_result.txt` / `raw_results.jsonl`, excluding raw article text) & [`results/`](./results/) (12-task same-model paired ablation) |

---

## 1. Official All-100 Evaluation & Leaderboard Context (56.37% · Rank #3)

### 1.1 Five Official RACE Metrics (`results/race/race_result.txt`)

| Split | N | Overall | Comprehensiveness | Insight | Instruction Following | Readability | Beat Expert Ref (>50%) | >55% | >60% |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **All-100** | 100 | **56.37%** *(56.3665%)* | **56.62%** | **58.05%** | **56.06%** | **52.00%** | **100 / 100** | **65** | **11** |
| ZH-50 (`#1–#50`) | 50 | **57.15%** | 57.31% | **58.65%** | 57.30% | 52.62% | 50 / 50 | 38 | 8 |
| EN-50 (`#51–#100`) | 50 | **55.58%** | 55.93% | **57.45%** | 54.82% | 51.37% | 50 / 50 | 27 | 3 |

- **Consistency across all 100 tasks**: **100/100** beat the expert reference (min `52.60%`, median `55.80%`, max `64.10%`), with **65/100** scoring above `55%` and **11/100** scoring above `60%`.

### 1.2 Official HuggingFace GPT-5.5 Leaderboard Standing (Rank #3)

Compared against all public entries on the official [DeepResearch Bench Leaderboard (`data_gpt55/leaderboard.csv`)](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard) as of `2026-12-10`:

> **Methodological caveat**: External leaderboard entries use different underlying LLMs, search engines, and evaluation dates. Use this table for order-of-magnitude standing; rely on Section 3's same-model 3-arm paired ablation for strict architectural attribution.

| Rank | System / Submission | Overall ↑ | Comprehensiveness | Insight | Instruction Following | Readability | Notes |
| :---: | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | `TerseMind DeepResearch` | 56.82 | 58.03 | 58.25 | 56.34 | 51.26 | — |
| 2 | `cellcog-max` | 56.72 | 57.06 | 57.67 | 56.58 | 53.81 | — |
| **3** | **EvoCrew** | **56.37** | **56.62** | **58.05** | **56.06** | **52.00** | **`deepseek-v4.1-flash` · Zero-supervision eval · 0-Worker start (pending merge)** |
| 4 | `beane-harness` | 56.14 | 56.72 | 56.93 | 56.17 | 52.81 | — |
| 5 | `ATH-Voicepica-DeepResearch` | 55.99 | 56.37 | 56.77 | 55.92 | 53.27 | — |
| 6 | `deep-cove-research-pro` | 55.71 | 56.25 | 56.40 | 55.81 | 52.55 | — |
| 7 | `deep-cove-research` | 55.29 | 55.84 | 55.95 | 55.32 | 52.37 | — |
| 8 | `WhaleCloud-DocChain_0612` | 54.78 | 55.14 | 55.33 | 54.85 | 52.48 | — |
| 9 | `deep-dog-2` | 54.32 | 54.68 | 55.32 | 54.26 | 51.05 | — |
| 10 | `bodhi` | 54.07 | 54.15 | 54.60 | 54.41 | 51.87 | — |
| *Ref* | `gemini-2.5-pro-deepresearch` | 49.98 | 50.01 | 49.92 | 50.22 | 49.58 | Official proprietary baseline (EvoCrew 100W / 0L) |
| *Ref* | `openai-deepresearch` | 47.84 | 48.05 | 46.69 | 49.29 | 47.62 | Official proprietary baseline (EvoCrew 100W / 0L) |
| *Ref* | `perplexity-Research` | 43.05 | 41.78 | 41.27 | 45.31 | 46.03 | Official proprietary baseline (EvoCrew 100W / 0L) |
| *Ref* | `grok-deeper-search` | 41.22 | 39.65 | 38.12 | 44.62 | 45.72 | Official proprietary baseline (EvoCrew 100W / 0L) |

Even on the inexpensive `deepseek-v4.1-flash` base model, EvoCrew achieves **58.05% Insight** (#2 across the entire leaderboard, ahead of `cellcog-max` at `57.67%` and `beane-harness` at `56.93%`), demonstrating the analytical depth compounded by parallel specialist fan-out and cross-project team self-evolution—even with zero human feedback during the benchmark run.

---

## 2. Architecture Evolution from v0.1 to v2.5

Early longitudinal diagnostics in v0.1 surfaced clear, measurable governance gaps—unbounded skill growth (`3 → 584`), late-stage REM cleanup degradation, fixed 8-member roster coupling, and wall-clock warning bias. Iterations **v2.0 → v2.5** (full design docs in [`docs/architecture/`](../../docs/architecture/)) systematically resolved these root causes:

| v0.1 Bottleneck | v2.0 – v2.5 Architectural Solution | Verified Impact |
| --- | --- | --- |
| **Fixed 8-member cap & ephemeral fork bloat** | **Zero-preseed on-demand hiring (`zero_preseed` + `always_fresh_hire`) + abolition of `ephemeral_fork`**: concurrent business workitems per specialist with per-member serialized evolution, 120+ neutral Chinese display names, and an active `reserve` pool | `0` ephemeral forks in `v23-en50` / `v24-en50`; same-domain reuse (DRB-55) reused specialists on 5/6 workitems with 9 daytime `skill_view` calls, scoring `56.23%` (#1 of 6 arms) |
| **Unbounded personal skill bloat (`3 → 584`)** | **Hermes-aligned 3-tier personal memory**: class-level umbrella `SKILL.md` (10K/14K watermark receipts pushing specifics to `references/`), `MEMORY.md` (≤2,200 chars), `member_notes` (Level-0 index + `note_id` direct lookup + 80-note cap), and 3-zone KV-Cache prompt prefix layout | `v24-en50` kept active skills tightly bounded (~47 skills across 21 consecutive tasks, ~1.5/specialist) with zero L0/L1/L2 leakage |
| **Leader proxy-merging skills & rank inversion** | **Tier-Sublevel Rank System + Worker Autonomous Merge Handover (`worker_merge_absorption`)**: every `K=3` distinct clean projects awards `+1` full tier (`rank_level += 3`); Leader sees Tier only; retaining Workers read-only mount `handover/` VFS to selectively absorb & subtract without fabrication | Parallel multi-group handovers with atomic source retirement & note/skill archiving; two-layer `project_dream` + cooldown-gated `global_org_dream` |
| **Stagnation loops, 90m timeouts & `bash+curl` 403/404 storms** | **3D Runtime Guardrails** (40/15/10 min hard wall-clock + 75% soft steer + stagnation loop sentinel), upgraded **`deep_read` / `academic_search`** (HTML link discovery, raw data download, URL check ledger, shift-left `submit_deliverable` static lint, `bash` 403/404 soft friction), and multi-replica dispatch hardening | Eliminated cross-member `generation` bounce-back, duplicate-replica lease fencing, and host-sleep Playbook pollution |

### 100-Task Longitudinal Evolution Diagnostics

![100-Task Longitudinal Evolution](./charts/longitudinal-evolution-100.svg)

---

## 3. Controlled 3-Arm Paired Ablation (N = 12)

To separate base-model capability from harness architecture, 12 stratified anchor tasks (`13, 20, 23, 27, 32, 36` ZH + `57, 63, 68, 79, 86, 100` EN across 9 domains) were run under identical `deepseek-v4.1-flash` model, search extension, and verbatim output contract:

| Arm | Active Mechanisms | Stripped Mechanisms |
| --- | --- | --- |
| **`fanout-warm`** | DAG fan-out + Living Contracts / Leader Review + Cross-project `SKILL.md` + `Team Playbook` + Nightly `__team_dream__` | None |
| **`fanout` (cold)** | Fresh blank team per task; keeps daytime DAG fan-out, Living Contracts & Leader Review | 0 prior skills, 0 playbook, 0 dream memory |
| **`pi-single`** | Same base model (`deepseek-v4.1-flash`) + same `anysearch` extension + verbatim output contract, single session | All multi-agent & persistent-memory mechanisms |

### 3.1 Paired Deltas & Bootstrap 95% Confidence Intervals

![Paired Ablation Forest Plot](./charts/ablation-delta-ci.svg)

#### Total Architecture Gain (`fanout-warm − pi-single`)

| Dimension | Warm | Single | Δ (pp) | Bootstrap 95% CI | Win / Loss / Tie |
| --- | ---: | ---: | ---: | ---: | :---: |
| **Overall RACE** | **56.14** | 54.77 | **+1.37** | `[+0.66, +2.02]` | 10 / 2 / 0 |
| **Comprehensiveness** | **56.34** | 54.43 | **+1.91** | `[+0.93, +2.78]` | 9 / 3 / 0 |
| **Insight** | **57.77** | 55.47 | **+2.30** | `[+1.48, +3.11]` | 11 / 1 / 0 |
| Instruction Following | 56.00 | 55.14 | +0.86 | `[+0.01, +1.91]` | 7 / 5 / 0 |
| **Readability** | 51.87 | **53.49** | **−1.62** | `[-2.23, -1.01]` | 1 / 11 / 0 |

#### Component Decomposition

| Comparison | Overall Δ (95% CI) | Insight Δ (95% CI) | Readability Δ (95% CI) | Overall W/L/T |
| --- | ---: | ---: | ---: | :---: |
| **Static Fan-out** (`cold − pi`) | +0.42 `[-0.13, +1.01]` | **+0.96** `[+0.41, +1.57]` | **−1.14** `[-1.64, -0.63]` | 6 / 6 / 0 |
| **Self-Evolution + Dream** (`warm − cold`) | **+0.95** `[+0.53, +1.41]` | **+1.34** `[+0.79, +1.91]` | −0.48 `[-1.10, +0.15]` | **11 / 0 / 1** |

### 3.2 Quality × Execution Speed × Evidence Breadth

![Quality vs Efficiency vs Evidence Breadth](./charts/efficiency-vs-quality.svg)

| Metric (N = 12) | `fanout-warm` | `fanout` (cold) | `pi-single` |
| --- | ---: | ---: | ---: |
| **Mean wall-clock time** | **26.0 min** | 46.2 min | **8.9 min** |
| **Median wall-clock time** | 26.6 min | 46.1 min | 8.3 min |
| **Total wall-clock (12 tasks)** | 5.20 h | 9.24 h | 1.78 h |
| **Mean report length** | 78,244 chars | 48,722 chars | 38,272 chars |
| **Mean inline citations** | **183.5** | 128.3 | 90.3 |
| **Mean unique URLs** | **90.0** | 66.3 | 35.8 |

---

## 4. Reproducing the Benchmark

### Prerequisites

1. Node.js `>= 24`, PostgreSQL 17 (`npm run db:up`), and a configured model provider in `~/.pi/agent/{models,auth}.json` (or `PI_MODELS_PATH` / `PI_AUTH_PATH`).
2. Web search credentials in `~/.pi/agent/web-search.json` for `anysearch` (`packages/role-extensions/src/anysearch.ts`).
3. Clone the official benchmark repository for queries, criteria, and official RACE scripts:

```bash
git clone --depth 1 https://github.com/Ayanami0730/deep_research_bench.git .data/bench/deep_research_bench
python3 -m venv .data/bench/deep_research_bench/.venv
.data/bench/deep_research_bench/.venv/bin/pip install -r .data/bench/deep_research_bench/requirements.txt
```

### 5-Minute Single-Task Smoke Run (`DRB-20`)

```bash
npm run db:up
npx tsx scripts/bench/drb-zh.ts \
  --arm both \
  --ids 20 \
  --spawn-stack \
  --model litellm/deepseek-v4.1-flash \
  --out .data/bench/smoke-drb20
```

### Official RACE Scoring

```bash
export LLM_BACKEND=openai
export OPENAI_BASE_URL="<your-endpoint>"
export OPENAI_API_KEY="<your-key>"
export RACE_MODEL=gpt-5.5
export CLEAN_MODEL=gpt-5.6-luna
export MAX_OUTPUT_TOKENS=64000

python -u .data/bench/deep_research_bench/deepresearch_bench_race.py fanout-warm \
  --raw_data_dir .data/bench/smoke-drb20/raw \
  --output_dir .data/bench/smoke-drb20/out/race/fanout-warm \
  --max_workers 8
```

---

## 5. Directory Contents

```text
benchmarks/deepresearch-bench/
├── README.md                          # This report (English)
├── README.zh-CN.md                    # Full report (Chinese)
├── charts/
│   ├── ablation-delta-ci.svg          # 12-task 3-arm forest plot with 95% CI
│   ├── efficiency-vs-quality.svg      # Quality × wall-clock × unique URLs
│   └── longitudinal-evolution-100.svg # 100-task baseline trajectory
├── results/
│   ├── race/                          # ★ Official All-100 RACE scores (56.37% · Rank #3; raw articles omitted)
│   │   ├── race_result.txt            # 5 official RACE aggregate metrics
│   │   └── raw_results.jsonl          # Per-task official scores (N=100)
│   ├── ablation12-per-task.json       # 12-task 3-arm raw metrics
│   ├── ablation12-pair-stats.json     # Paired deltas, 95% CI & W/L/T stats
│   └── h2h-reference.json             # Public leaderboard reference comparison
└── scripts/
    └── generate-charts.mjs            # Deterministic SVG chart generator
```
