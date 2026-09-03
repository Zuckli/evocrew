# DeepResearch Bench Evaluation & Controlled Ablation

English | [简体中文](./README.zh-CN.md)

This directory contains EvoCrew's complete, auditable evaluation on the official **[DeepResearch Bench](https://github.com/Ayanami0730/deep_research_bench)** (all 100 bilingual tasks: 50 Chinese + 50 English across 22 domains) together with a **3-arm paired ablation study** designed to isolate where multi-agent orchestration and cross-project self-evolution actually add value—and where they do not.

> **Important Context — Untuned Zero-Start v0.1 Baseline (Significant Headroom Ahead)**
>
> All results below were produced **starting from a completely blank team (0 prior skills), with zero manual tuning, zero task-specific prompt coaching, and zero human intervention across all 100 tasks**, on a lightweight base model (`deepseek-v4.1-flash`).
>
> Crucially, **several core governance loops are still unfinished or degraded in v0.1**—most notably unbounded personal skill growth (`3 → 584` with no pruning/dedup/retrieval), late-stage REM cleanup flatlining (`0` after task `#76`), unused shared templates (`shared_assets ≈ 0`), and no readability compression or adaptive fan-out routing (detailed in [Section 1.2](#12-observed-v01-governance-gaps--why-this-is-a-lower-bound)). Treat `55.68%` as an **early lower bound** with concrete engineering upside rather than a ceiling.

---

## Eval Card

| Field | Specification |
| --- | --- |
| **Benchmark** | [DeepResearch Bench](https://github.com/Ayanami0730/deep_research_bench) — All 100 queries (50 ZH `#1–#50`, 50 EN `#51–#100`, 22 domains) |
| **Base Model (All Arms)** | `deepseek-v4.1-flash` via LiteLLM (identical model, thinking budget, and max output tokens) |
| **Search Tool (All Arms)** | Identical `anysearch` role extension (`packages/role-extensions/src/anysearch.ts`) |
| **Prompt Contract** | Word-for-word identical output & citation contract across all arms (`scripts/bench/drb-zh.ts`) |
| **Manual Tuning / Steering** | **None** — zero prior skills, zero prompt iteration on benchmark tasks, zero mid-run human intervention |
| **Official Judge Pipeline** | `gpt-5.6-luna` cleaner + `gpt-5.5` RACE evaluator (official leaderboard judge configuration, `MAX_OUTPUT_TOKENS=64000`) |
| **Evaluation Dates** | Full 100-task longitudinal warm run: `2026-11-22`; 12-task 3-arm ablation: `2026-11-25` |
| **Auditable Artifacts** | Per-task scores & trajectories in [`results/`](./results/); full raw articles & official judge JSONL outputs packaged in the GitHub `v0.1.0` Release (`evocrew-drb-v0.1.0-artifacts.tar.gz`) |

---

## 1. Executive Summary

### 1.1 Full 100-Task Longitudinal Run (`fanout-warm`)

Starting from zero accumulated experience, one persistent team executed all 100 bilingual DeepResearch Bench tasks sequentially without human intervention—retaining specialist profiles, distilled `SKILL.md` skills, a bounded `Team Playbook` (≤2,000 chars), and nightly `__team_dream__` consolidation across tasks:

| Split | N | Overall | Comprehensiveness | Insight | Instruction Following | Readability | Beat Expert Ref (>50%) | >55% | >60% |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **All-100** | 100 | **55.68%** | 55.79% | **57.50%** | 55.41% | 51.35% | **100 / 100** | 48 | 9 |
| ZH-50 (`#1–#50`) | 50 | **56.12%** | 56.04% | 57.84% | 56.29% | 51.73% | 50 / 50 | 26 | 7 |
| EN-50 (`#51–#100`) | 50 | **55.24%** | 55.55% | 57.15% | 54.53% | 50.96% | 50 / 50 | 22 | 2 |

**Operational Telemetry (All-100)**:
- **Evidence density & completion**: mean **184** inline Markdown citations and **88** unique verifiable URLs per report; **0** length truncations (`stop_reason=length`).
- **True parallel fan-out**: peak active worker concurrency **9**, mean **5.3** work items and **0.46** leader-triggered reworks per project; median wall-clock delivery **33.7 min** (`2023.3 s`), mean nightly consolidation **69.7 s**.
- **Team Playbook bounding worked**: across 100 consecutive tasks (99 logged sleep transitions), the nightly consolidated `Team Playbook` stayed stably bounded at **595–979 chars** (far below the 2,000-char hard cap), while the roster grew from `3 specialists + 1 blank` to `9 specialists`.

![100-Task Longitudinal Evolution](./charts/longitudinal-evolution-100.svg)

> *Transparency note*: Task `#38` (`DRB-26`) exceeded the 90-minute driver wait window and its completed sandbox `DELIVERY_REPORT.md` was recovered into `raw/fanout-warm.jsonl`; consequently `results/all100-evolution.csv` contains 99 logged sleep-consolidation transitions while `results/all100-scores.csv` scores all 100/100 tasks.

### 1.2 Observed v0.1 Governance Gaps & Why This Is a Lower Bound

Running 100 consecutive tasks with zero manual intervention surfaced concrete, measurable flaws in EvoCrew v0.1's current implementation. These directly cap today's scores and show exactly where upcoming gains will come from:

1. **Personal skill governance failed to bound growth (`3 → 584` active `SKILL.md` entries)**: Active personal skills grew almost linearly (~5.8 new skills per task, averaging ~65 skills per specialist by task `#100`). v0.1 currently lacks **per-member skill caps, semantic clustering/merging, utility decay/pruning, and relevance-ranked retrieval**, so noisy and redundant skills accumulate across long runs.
2. **Nightly REM dialect cleanup degraded in the late run**: Across the 99 logged sleep transitions (`89 REM`, `7 NREM`, `2 team_dream_failed`, `1 12-min sleep_barrier_timeout`), REM dialect cleanup ran **376 times during tasks `#1–#75`**, then **flatlined at `0` for all 25 remaining tasks (`#76–#100`)** as total skill count crossed ~400.
3. **Shared team templates & fork-merge consolidation barely exercised**: `shared_assets` stayed at `0` for 96 of 99 logged transitions (briefly hitting `1` during `#21–#23` before returning to `0`); ephemeral worker forking triggered only **once** (`#95`, where nightly consolidation failed with `team_dream_failed`), yielding `0` completed fork merges and `0` promotions.
4. **No readability compression pass (`Readability −1.98pp`)**: Synthesized reports average ~78k chars and 184 citations without a final structural tightening pass, penalizing readability across 12/12 ablation tasks.
5. **Uniform heavy fan-out + lightweight base model**: Every query received the same multi-specialist fan-out (hurting narrative queries like `DRB-32` and `DRB-100`), and all runs used the fast/lightweight `deepseek-v4.1-flash` rather than a stronger frontier reasoning model.

Taken together, **`55.68%` is what an unpruned, untuned v0.1 harness achieves out of the box**—fixing personal skill governance, stabilizing late-stage consolidation, and adding readability tightening + adaptive routing represent immediate, architecture-level upside.

---

## 2. Controlled 3-Arm Paired Ablation (N = 12)

A raw benchmark score alone cannot separate **model strength** from **harness architecture**. To make causal claims falsifiable, a controlled 3-arm ablation was run on **12 stratified anchor tasks** (`13, 20, 23, 27, 32, 36` ZH + `57, 63, 68, 79, 86, 100` EN across 9 domains) sampled from the mature phase of the warm run (anchor mean `55.69%` matches full-100 mean `55.68%` within `0.01pp`):

| Arm | Active Mechanisms | Stripped Mechanisms |
| --- | --- | --- |
| **`fanout-warm`** | DAG fan-out + Living Contracts / Leader Review + Cross-project `SKILL.md` + `Team Playbook` + Nightly `__team_dream__` | None |
| **`fanout` (cold)** | Fresh blank team per task; keeps daytime DAG fan-out, Living Contracts & Leader Review | 0 prior skills, 0 playbook, 0 dream memory |
| **`pi-single`** | Same base model (`deepseek-v4.1-flash`) + same `anysearch` extension + verbatim output contract, single session | All multi-agent & persistent-memory mechanisms |

### 2.1 Paired Deltas & Bootstrap 95% Confidence Intervals

![Paired Ablation Forest Plot](./charts/ablation-delta-ci.svg)

#### Total Architecture Gain (`fanout-warm − pi-single`)

| Dimension | Warm | Single | Δ (pp) | Bootstrap 95% CI | Win / Loss / Tie |
| --- | ---: | ---: | ---: | ---: | :---: |
| **Overall RACE** | **55.69** | 54.77 | **+0.92** | `[-0.08, +1.82]` | 8 / 3 / 1 |
| **Comprehensiveness** | **55.88** | 54.43 | **+1.45** | `[+0.13, +2.59]` | 9 / 3 / 0 |
| **Insight** | **57.27** | 55.47 | **+1.79** | `[+0.72, +2.86]` | 10 / 2 / 0 |
| Instruction Following | 55.66 | 55.14 | +0.52 | `[-0.54, +1.70]` | 6 / 6 / 0 |
| **Readability** | 51.51 | **53.49** | **−1.98** | `[-2.58, -1.42]` | 0 / 12 / 0 |

#### Component Decomposition

| Comparison | Overall Δ (95% CI) | Insight Δ (95% CI) | Readability Δ (95% CI) | Overall W/L/T |
| --- | ---: | ---: | ---: | :---: |
| **Static Fan-out** (`cold − pi`) | +0.42 `[-0.13, +1.01]` | **+0.96** `[+0.41, +1.57]` | **−1.14** `[-1.64, -0.63]` | 6 / 6 / 0 |
| **Self-Evolution + Dream** (`warm − cold`) | +0.50 `[-0.41, +1.26]` | +0.83 `[-0.15, +1.69]` | **−0.84** `[-1.58, -0.18]` | 9 / 2 / 1 |

### 2.2 Speed, Length & Sourcing Breadth

![Quality vs Efficiency vs Evidence Breadth](./charts/efficiency-vs-quality.svg)

| Metric (N = 12) | `fanout-warm` | `fanout` (cold) | `pi-single` |
| --- | ---: | ---: | ---: |
| **Mean wall-clock time** | **26.0 min** | 46.2 min | **8.9 min** |
| **Median wall-clock time** | 26.6 min | 46.1 min | 8.3 min |
| **Total wall-clock (12 tasks)** | 5.20 h | 9.24 h | 1.78 h |
| **Mean report length** | 78,244 chars | 48,722 chars | 38,272 chars |
| **Mean inline citations** | **183.5** | 128.3 | 90.3 |
| **Mean unique URLs** | **90.0** | 66.3 | 35.8 |
| **Leader rework rate** | 1.00 / task (6/12) | 0.58 / task (3/12) | — |

### 2.3 Honest Takeaways & Counterexamples

1. **Multi-agent fan-out delivers real, statistically significant depth gains—not free magic.** Insight (`+1.79pp`, CI `[+0.72, +2.86]`) and Comprehensiveness (`+1.45pp`, CI `[+0.13, +2.59]`) improve reliably, and unique cited sources rise **2.51×** (`90.0` vs `35.8`).
2. **Cross-project self-evolution is first an efficiency engine, second a modest quality lift.** Comparing `warm` vs `cold`, the score lift is `+0.50pp` (9W/2L/1T, CI spans 0), whereas execution time drops **1.78×** (`46.2 → 26.0 min`) because specialists reuse distilled workflows instead of discovering conventions from scratch.
3. **Readability is the largest open trade-off (`−1.98pp`, 0W/12L).** Multi-agent synthesis produces longer, denser reports (~78k chars, 183 inline links), which RACE's readability rubric penalizes relative to tighter single-session prose (~38k chars).
4. **Soft-science / narrative tasks can favor single-session routing.** In `DRB-32` (History: `warm 52.84` vs `cold 56.12` vs `pi 55.87`) and `DRB-100` (Social Life: `warm 52.13` vs `pi 53.20`), heavyweight multi-specialist fan-out underperformed lighter execution. Adaptive fan-out routing and a post-synthesis readability tightening pass are top roadmap items.

<details>
<summary><strong>Expand per-task 12-anchor breakdown (all 12 tasks)</strong></summary>

| ID | Lang | Domain | Warm | Cold | Single | Warm−Cold | Cold−Single | Warm−Single | Warm Skills | Wall-Clock (W / C / S min) |
| ---: | :---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 13 | ZH | Science & Technology | 54.80 | **56.15** | 54.84 | −1.34 | +1.31 | −0.03 | 163 | 27.8 / 61.8 / 9.1 |
| 20 | ZH | Software Development | **61.42** | 60.09 | 58.18 | +1.33 | +1.92 | +3.25 | 237 | 34.8 / 69.8 / 3.1 |
| 23 | ZH | Education & Jobs | **57.05** | 56.69 | 55.05 | +0.36 | +1.64 | +2.00 | 210 | 20.9 / 23.1 / 11.5 |
| 27 | ZH | Health | **55.45** | 54.94 | 52.82 | +0.52 | +2.12 | +2.64 | 215 | 19.3 / 30.5 / 4.8 |
| 32 | ZH | History | 52.84 | **56.12** | 55.87 | −3.29 | +0.26 | −3.03 | 187 | 41.0 / 51.3 / 7.4 |
| 36 | ZH | Industrial | **54.31** | 53.23 | 53.35 | +1.08 | −0.12 | +0.96 | 196 | 17.3 / 22.6 / 16.8 |
| 57 | EN | Finance & Business | **56.00** | 54.72 | 54.92 | +1.27 | −0.19 | +1.08 | 275 | 17.3 / 86.7 / 7.5 |
| 63 | EN | Science & Technology | **56.93** | 54.66 | 54.87 | +2.27 | −0.21 | +2.06 | 425 | 18.6 / 76.6 / 11.3 |
| 68 | EN | Software Development | 53.74 | 53.72 | **54.21** | +0.02 | −0.49 | −0.47 | 468 | 31.6 / 72.7 / 5.2 |
| 79 | EN | Literature | **55.88** | 54.62 | 54.51 | +1.27 | +0.10 | +1.37 | 344 | 27.6 / 41.8 / 3.5 |
| 86 | EN | Industrial | **57.76** | 55.28 | 55.45 | +2.48 | −0.17 | +2.31 | 459 | 30.4 / 35.0 / 15.3 |
| 100 | EN | Social Life | 52.13 | 52.04 | **53.20** | +0.10 | −1.17 | −1.07 | 420 | 25.5 / 24.0 / 11.2 |

</details>

---

## 3. Public Leaderboard Reference Context (All-100)

For order-of-magnitude context only, the table below compares EvoCrew's full 100-task run against public submissions included in DeepResearch Bench under the same official `gpt-5.5` RACE evaluator (see [`results/h2h-reference.json`](./results/h2h-reference.json)):

> **Important methodological caveat**: External systems listed below use **different underlying LLMs, search engines, and evaluation dates**. This table provides scale context only—**do not** use it to attribute the entire margin to EvoCrew's orchestration layer. For clean architectural attribution, rely strictly on the same-model paired ablation in Section 2.

| Public Reference System | N Compared | EvoCrew (`fanout-warm`) | Reference | Δ (pp) | Head-to-Head (W / L) |
| --- | ---: | ---: | ---: | ---: | :---: |
| `WhaleCloud-DocChain_0612` | 100 | **55.68** | 54.78 | +0.90 | 72 / 28 |
| `deep-dog-2` | 100 | **55.68** | 54.32 | +1.37 | 79 / 21 |
| `bodhi` | 100 | **55.68** | 54.07 | +1.61 | 78 / 22 |
| `lunon_full100_FINAL.submission` | 99 | **55.70** | 53.47 | +2.23 | 86 / 13 |
| `dalpha-deepresearch` | 100 | **55.68** | 53.09 | +2.59 | 95 / 5 |
| `sourcery` | 99 | **55.70** | 51.18 | +4.51 | 96 / 3 |
| `gemini-2.5-pro-deepresearch` | 100 | **55.68** | 49.98 | +5.70 | 100 / 0 |
| `openai-deepresearch` | 100 | **55.68** | 47.84 | +7.85 | 100 / 0 |
| `perplexity-Research` | 100 | **55.68** | 43.05 | +12.63 | 100 / 0 |
| `grok-deeper-search` | 100 | **55.68** | 41.22 | +14.46 | 100 / 0 |

---

## 4. Reproducing the Benchmark

### Prerequisites

1. Node.js `>= 24`, PostgreSQL 17 (`npm run db:up`), and a configured model provider in `~/.pi/agent/{models,auth}.json` (or `PI_MODELS_PATH` / `PI_AUTH_PATH`).
2. Web search credentials in `~/.pi/agent/web-search.json` for the `anysearch` extension (`packages/role-extensions/src/anysearch.ts`).
3. Clone the official benchmark repository for queries, criteria, and official RACE scripts:

```bash
git clone --depth 1 https://github.com/Ayanami0730/deep_research_bench.git .data/bench/deep_research_bench
python3 -m venv .data/bench/deep_research_bench/.venv
.data/bench/deep_research_bench/.venv/bin/pip install -r .data/bench/deep_research_bench/requirements.txt
```

### Option A — 5-Minute Single-Task Smoke Run (`DRB-20`)

Runs one paired task (`fanout-warm` + `pi-single`) end to end:

```bash
npm run db:up
npx tsx scripts/bench/drb-zh.ts \
  --arm both \
  --ids 20 \
  --spawn-stack \
  --model litellm/deepseek-v4.1-flash \
  --out .data/bench/smoke-drb20
```

### Option B — 12-Task 3-Arm Ablation Reproduction

```bash
# Run single-session baseline + cold fan-out on the 12 anchor IDs
npx tsx scripts/bench/drb-zh.ts \
  --arm cold-both \
  --ids 13,20,23,27,32,36,57,63,68,79,86,100 \
  --spawn-stack \
  --model litellm/deepseek-v4.1-flash \
  --out .data/bench/ablation12-repro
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
  --raw_data_dir .data/bench/ablation12-repro/raw \
  --output_dir .data/bench/ablation12-repro/out/race/fanout-warm \
  --max_workers 8
```

### Regenerating Charts from Data

```bash
node benchmarks/deepresearch-bench/scripts/generate-charts.mjs
```

---

## 5. Known Limitations & Open Evaluation Work

- **FACT citation verification not yet run**: RACE measures report quality against expert references and rubrics, not live URL claim entailment. Running the full FACT scrape-and-verify pipeline (requiring `JINA_API_KEY`) is tracked as a high-priority follow-up.
- **No `fanout-naive` arm yet**: Living Contracts + `ModelLeaderReviewer` have not yet been isolated separately from DAG fan-out.
- **Sample size for paired ablation (`N = 12`)**: Chosen to keep 3-arm execution affordable while covering 9 domains and both languages; several `warm − cold` quality deltas span 0 at `N = 12` and benefit from larger paired samples.
- **Search provider coupling**: Benchmarks currently use `anysearch`; adding pluggable Tavily / Brave / Exa adapters is on the roadmap for broader community reproduction.

---

## Directory Contents

```text
benchmarks/deepresearch-bench/
├── README.md                          # This report (English)
├── README.zh-CN.md                    # Full report (Chinese)
├── charts/
│   ├── ablation-delta-ci.svg          # 12-task 3-arm forest plot with 95% CI
│   ├── efficiency-vs-quality.svg      # Quality × wall-clock × unique URLs
│   └── longitudinal-evolution-100.svg # 100-task skills vs bounded playbook
├── results/
│   ├── all100-summary.json            # Full 100-task summary & domain splits
│   ├── all100-scores.csv              # Per-task RACE scores (N=100)
│   ├── all100-evolution.csv           # 99 logged sleep-consolidation transitions
│   ├── ablation12-per-task.json       # Per-task 3-arm raw metrics (N=12)
│   ├── ablation12-pair-stats.json     # Paired deltas, 95% CI & W/L/T stats
│   └── h2h-reference.json             # Public leaderboard reference comparison
└── scripts/
    └── generate-charts.mjs            # Deterministic SVG chart generator
```
