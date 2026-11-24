<p align="center">
  <img src="./docs/assets/hero-banner.svg" alt="EvoCrew — Tasks end. Teams stay." width="100%" />
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-4F46E5.svg" alt="MIT License" /></a>
  <a href="https://github.com/Zuckli/evocrew/actions/workflows/ci.yml"><img src="https://github.com/Zuckli/evocrew/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D24-059669.svg" alt="Node >= 24" />
  <img src="https://img.shields.io/badge/PostgreSQL-17-336791.svg" alt="PostgreSQL 17" />
  <a href="./benchmarks/deepresearch-bench/README.md"><img src="https://img.shields.io/badge/DeepResearch%20Bench-56.37%25%20%233%20(deepseek--v4.1--flash)-6366F1.svg" alt="DeepResearch Bench 56.37% Rank #3" /></a>
  <a href="https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard"><img src="https://img.shields.io/badge/%F0%9F%A4%97%20Leaderboard-Rank%20%233%20(GPT--5.5)-F59E0B.svg" alt="HuggingFace Leaderboard Rank #3" /></a>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  <a href="#benchmark-breakthrough-rank-3-growing-from-0-workers-on-task-1-in-zero-supervision-eval">Benchmark Breakthrough</a> ·
  <a href="#why-evocrew">Why EvoCrew</a> ·
  <a href="#self-evolution-mechanisms-v25-architecture">Architecture &amp; Mechanisms</a> ·
  <a href="#system-architecture">System Layout</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#documentation">Documentation</a>
</p>

---

**EvoCrew** is an open-source, production-oriented harness for **long-lived, self-evolving AI agent teams** (*Tasks end. Teams stay.*), built with **explicit human-in-the-loop plan approvals, steering, acceptance, and emergency revoke barriers** for real-world governance.

Most multi-agent frameworks spin up disposable swarms that forget everything once a task ends. EvoCrew models an agent team as a **durable self-evolving organization**: starting from **0 Workers**, hiring blank slates on demand, organically distilling skills and working notes, earning tier promotions through clean project deliveries, absorbing overlapping roles via autonomous worker handovers, and reorganizing across projects through two-layer nightly `Team Dream` consolidation.

https://github.com/user-attachments/assets/fed116fd-30e6-41f4-9328-f471b3b5082f

---

## Benchmark Breakthrough: Rank #3 Growing from 0 Workers on Task 1 in Zero-Supervision Eval

In production, EvoCrew ships full human-in-the-loop approval, steering, and acceptance workflows so humans can continuously guide the team. To stress-test pure organizational self-evolution on the official **[DeepResearch Bench](https://github.com/Ayanami0730/deep_research_bench)** (all **100 bilingual PhD-level tasks**: 50 Chinese + 50 English across 22 domains), we **intentionally disabled all human feedback and mid-run intervention, letting a 0-Worker team grow entirely from scratch starting from Task #1**:

- **Zero Human Supervision Throughout the 100-Task Eval**: no human labels, no score-based coaching, no benchmark-specific prompt engineering, and no mid-run intervention—the team evolved solely through real deliveries, reflections, and two-layer nightly consolidation.
- **Growing from Scratch Starting at Task #1 with 0 Workers**: zero pre-seeded staff and zero prior skills; the team hired blank slates on demand from Task #1, graduated domain specialists organically, and compounded organizational expertise across all 100 tasks.
- **Ultra-Low-Cost Open-Source Model (`deepseek-v4.1-flash`)**: all 100 tasks ran on an inexpensive, lightweight open model rather than a costly closed frontier reasoning model.
- **Exact Official Evaluation Pipeline**: scored with the official `gpt-5.6-luna` cleaner + `gpt-5.5` RACE evaluator.
- **`56.37%` Overall Score (exact mean `56.3665%`), Ranking #3 on the Official GPT-5.5 Leaderboard**: **100/100** beat the human expert reference (>50%), with **Insight reaching `58.05%` (#2 across the entire leaderboard)**—demonstrating how far the self-evolving organization climbs even before real-world human feedback enters the loop.
- **Submitted to HuggingFace & Auditable Score Artifacts Published in Repo** (raw generated article texts are excluded from the repository; scores continue to update with ongoing runs):
  - **Official HuggingFace Leaderboard**: [`https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard`](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard) (submitted, pending leaderboard merge)
  - **In-Repo Auditable Result Path**: [`benchmarks/deepresearch-bench/results/race/`](./benchmarks/deepresearch-bench/results/race/)
    - [`race_result.txt`](./benchmarks/deepresearch-bench/results/race/race_result.txt) — 5 official RACE aggregate metrics
    - [`raw_results.jsonl`](./benchmarks/deepresearch-bench/results/race/raw_results.jsonl) — per-task official scores across all 100 tasks

### Official GPT-5.5 Leaderboard Standing (All-100)

| Rank | System / Submission | Overall ↑ | Comprehensiveness | Insight | Instruction Following | Readability | Notes |
| :---: | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | `TerseMind DeepResearch` | 56.82% | 58.03% | 58.25% | 56.34% | 51.26% | — |
| 2 | `cellcog-max` | 56.72% | 57.06% | 57.67% | 56.58% | 53.81% | — |
| **3** | **EvoCrew** | **56.37%** | **56.62%** | **58.05%** | **56.06%** | **52.00%** | **`deepseek-v4.1-flash` · Zero-supervision eval · 0-Worker start (updating)** |
| 4 | `beane-harness` | 56.14% | 56.72% | 56.93% | 56.17% | 52.81% | — |
| 5 | `ATH-Voicepica-DeepResearch` | 55.99% | 56.37% | 56.77% | 55.92% | 53.27% | — |
| 6 | `deep-cove-research-pro` | 55.71% | 56.25% | 56.40% | 55.81% | 52.55% | — |
| *Ref* | `gemini-2.5-pro-deepresearch` | 49.98% | 50.01% | 49.92% | 50.22% | 49.58% | Official proprietary ref (EvoCrew 100W / 0L) |
| *Ref* | `openai-deepresearch` | 47.84% | 48.05% | 46.69% | 49.29% | 47.62% | Official proprietary ref (EvoCrew 100W / 0L) |
| *Ref* | `perplexity-Research` | 43.05% | 41.78% | 41.27% | 45.31% | 46.03% | Official proprietary ref (EvoCrew 100W / 0L) |

> **Note**: `56.37%` reflects our full 100-task official RACE evaluation (ZH-50 `57.15%` · EN-50 `55.58%` · `100/100 >50%` · `65/100 >55%` · `11/100 >60%`) and will continue to update as the architecture evolves. Because leaderboard entries differ in base models and search stacks, see the same-model paired ablation below for strict architectural attribution.

### Same-Model 3-Arm Paired Ablation (N = 12 · Strict Architectural Attribution)

Using the exact same `deepseek-v4.1-flash` base model, `anysearch` extension, and verbatim output contract across 12 stratified anchor tasks:

| Comparison | Metric | Result | Notes |
| --- | --- | --- | --- |
| **Total Harness Gain** (`warm − pi-single`) | Overall / Insight / Comp | **+1.37pp** / **+2.30pp** / **+1.91pp** | All three 95% bootstrap CIs strictly > 0 (10W / 2L) |
| **Pure Self-Evolution Lift** (`warm − cold`) | Speed & Quality Compound | **1.78× faster** & **+0.95pp** | `26.0 min` (warm) vs `46.2 min` (cold) · **11W / 0L / 1T** |
| **Sourcing Breadth** (`N = 12`) | Unique Verifiable URLs | **2.51× sources** | `90.0` (warm) vs `66.3` (cold) vs `35.8` (single session) |

<p align="center">
  <img src="./benchmarks/deepresearch-bench/charts/ablation-delta-ci.svg" alt="DeepResearch Bench 12-Task Paired Ablation Forest Plot" width="100%" />
</p>

<p align="center">
  <img src="./benchmarks/deepresearch-bench/charts/efficiency-vs-quality.svg" alt="Quality, Speed and Citation Breadth across 3 Arms" width="100%" />
</p>

> Read the complete benchmark report, v0.1 → v2.5 forensic fixes, and reproduction commands in **[`benchmarks/deepresearch-bench/README.md`](./benchmarks/deepresearch-bench/README.md)**.

---

## Why EvoCrew

| Capability | Typical Multi-Agent Script | **EvoCrew** |
| --- | --- | --- |
| **Team Lifespan** | Ephemeral per run; cold-starts every task | **Persistent zero-start organization** — hires on demand, graduates specialists, earns tier promotions across projects |
| **Memory Growth** | Unbounded prompt/RAG logs that bloat and drift | **Hermes-aligned 3-tier memory + Two-layer Team Dream** — umbrella `SKILL.md`, indexed notes, and ≤2,000-char playbook |
| **Role Consolidation** | Hardcoded roles or lossy Leader rewrite merges | **Worker autonomous merge handover + reserve pool** — retaining Workers mount read-only `handover/` VFS to selectively absorb without fabrication |
| **Control Plane & Safety** | In-memory loops & shared scratchpads | **Durable PostgreSQL 17 authority + CoW sandboxes + 3D guardrails** — crash-safe, race-free, verified before delivery |

---

## Self-Evolution Mechanisms (v2.5 Architecture)

Across `v1 → v2.5` longitudinal forensic audits, EvoCrew evolved into a clean-signal organizational self-evolution engine—designed for full human-in-the-loop governance in production while remaining self-sustaining even when evaluated with zero human feedback:

### 1. Zero-Preseed On-Demand Hiring & Concurrent Specialist Execution
- **Zero-Preseed Start (`zero_preseed` + `always_fresh_hire`)**: No artificial roster cap and no biased role titles (120+ neutral Chinese display names via `packages/db/src/member-names.ts`). Blank slates are hired on demand; a blank slate graduates to `core` only upon organically distilling its first active `SKILL.md`, and automatically retires if it finishes reflection with zero skills.
- **Abolition of `ephemeral_fork`**: A `core` specialist can execute multiple business workitems concurrently (each with isolated binding, CoW write layer, and session tree), while personal evolution tasks (`__reflect__` / `__fail_reflect__` / `__merge__`) serialize strictly per member via PostgreSQL partial unique index `one_member_evolution_occupancy`.
- **Elastic `reserve` Pool**: Narrow or temporarily unused specialists can be moved to `reserve` (`move_to_reserve`) with skills and notes intact, shown as a compact footer index; reusing and accepting a `reserve` specialist automatically promotes them back to `core`.

### 2. Clean Signal Boundaries & Hermes-Aligned 3-Tier Personal Memory
- **Clean Signal Isolation**: During planning (`leader_decision`), the Leader sees only each specialist's self-maintained capability card and Tier—never wall-clock speed or pass-rate KPIs. Artificial wall-clock warnings and word-count ceilings have been completely removed so the organization never shrinks quality to chase speed metrics.
- **3-Tier Personal Memory & KV-Cache Prefix Layout**:
  - **Class-Level Umbrella Skills (`SKILL.md` + `references/` + `templates/` + `scripts/`)**: Hermes progressive disclosure (Level-0 index → on-demand `skill_view` → reflection), atomic batch `skill_manage`, and `10K / 14K`-char watermark receipts that encourage offloading topic specifics to `references/`.
  - **Bounded Personal Principles (`MEMORY.md`)**: Frozen ≤2,200-char snapshot injected per session.
  - **Working Notes (`member_notes`)**: Captures volatile data-source URLs, domain quirks, and case caveats (up to 80 active notes), rendered as a stable append-order (`created_at ASC`) Level-0 index with direct short-ID lookup (`notes_search(note_id)`).
  - **3-Zone KV-Cache Prefix Ordering**: System prompts are layered strictly as **Static (Role/Rules) → Slow-Changing (Profile/Notes/Skills/Roster) → Dynamic (Project/Workitem/Mailbox)** to maximize prompt prefix cache hits across reworks and tasks.

### 3. Tier-Sublevel Rank System & Autonomous Worker Merge Handover (`worker_merge_absorption`)
- **Tier-Sublevel Model & Visibility Barrier**: Internally maintained as `rank_level` (3 sublevels per tier: `1-1..1-3` = Tier 1, `2-1..2-3` = Tier 2, ...). **Every Leader-facing view exposes only Tier (`1段 / 2段 / …`), never sublevel**; cross-tier merges strictly enforce lower-tier into higher-tier.
- **Clean-Project Milestone Promotion**: Every **`K = 3` distinct projects** cleanly accepted with zero rework/failure deterministically awards **+1 full tier** (`rank_level += 3`), ending rank inversion; completing a merge handover awards `+1` sublevel.
- **Decoupled Parallel Merge Handover**: The Leader decides only the `N → 1` topology and a single clear long-term role expectation; Harness wakes each retaining Worker in parallel with a read-only `handover/` VFS containing the retiring peers' profiles, full `SKILL.md` trees, and notes. The retaining Worker **selectively absorbs high-value craft, subtracts duplicates, and is strictly forbidden from fabricating new material**; on settle, Harness atomically promotes the retainer, retires sources, and archives all source skills and notes.

### 4. Two-Layer Nightly Team Dream (`project_dream` + `global_org_dream`)
- **Layer 1 · `project_dream`**: Runs after project delivery to resolve collaboration friction, execute immediate merges or `move_to_reserve`, and maintain the ≤2,000-char `Team Playbook` (ignoring pure infrastructure lease expirations).
- **Layer 2 · `global_org_dream`**: Cooldown- and cadence-gated global organizational review (`(projects_since_last_global_dream >= 4 && net_new_core >= 5) || projects_since_last_global_dream >= 8`) using neutral, non-coercive org-design guidance (0 merges is explicitly valid).

### 5. 3D Runtime Guardrails, Research Tooling & Multi-Replica Convergence
- **3D Per-Attempt Guardrails (`runtime-guardrail.ts`)**: Hard wall-clock caps (40m execution / 15m Leader / 10m reflection & dream), a one-shot 75% soft steer, and a composite stagnation sentinel (workspace progress watermark + identical-arg repeats + read-only probe loops), with bash `TMPDIR` anchored inside `.work_tmp/`.
- **Clean Retry Isolation & Review Override**: Rework inherits the prior `succeeded` `SessionTree`; failed retries force a clean session tree (preserving sandbox drafts); `ModelLeaderReviewer` receives `leader_retry_guidance` and updated acceptance criteria.
- **Research Last-Mile & Shift-Left Static Lint**: `anysearch` + `academic_search` + upgraded `deep_read` (45s timeout, HTML data/PDF link discovery, `action="download"` for raw `.csv/.xlsx/.json`, URL check ledger); `submit_deliverable` shift-left lint catches empty files, `[TBD]` placeholders, and verified `403/404` dead links; `bash` adds conditional soft friction only when repeated curl/wget calls hit `403/404`.
- **Multi-Replica Race Hardening**: Stable dispatch idempotency keys based on released binding count, live-lease protection against duplicate-replica fencing, mandatory failure-recovery closure before re-dispatch, and deterministic `infra_lease_expired` classification to prevent host-sleep disconnects from polluting `Team Playbook`.

---

## System Architecture

<p align="center">
  <img src="./docs/assets/architecture.svg" alt="EvoCrew System Architecture" width="100%" />
</p>

EvoCrew separates concerns into three independent Node.js services and six focused workspace packages:

| Path | Responsibility |
| --- | --- |
| `apps/api` | Auth/tenant mapping, BFF session proxy, 202 idempotent commands, cursor-resumable SSE, approvals, emergency revoke barriers, read-only side chat, static web host |
| `apps/harness` | Durable command/outbox/inbox/timer loop, Superagent routing, epoch-fenced Leader lane, multi-replica scheduler, Tool Gateway, failure recovery, two-layer Team Dream & parallel `team-merge` |
| `apps/worker` | Lease claim/renewal, 3-zone KV-Cache manifests, isolated CoW VFS sandboxes, role-routed Pi sessions, 3D `runtime-guardrail`, `agent_settled` snapshots |
| `apps/web` | Built-in React 19 / Vite workspace (Superagent, project threads, team branches, work items, approvals, assets, read-only side chat, acceptance) |
| `packages/agent-core` | **Layer-0 role-agnostic runtime** — zero product vocabulary (enforced by `redline.test.ts`), profile-driven Pi agent loop, receipt-only evidence |
| `packages/domain` | Immutable experience & identity rules, fencing, policies, logical action slots, unknown-outcome guards, public event secret redaction |
| `packages/db` | PostgreSQL 17 DDL (**18 reversible migrations** `001–018`), unique constraints, immutability triggers, short transactions, CAS revisions, `SKIP LOCKED`, 120+ neutral name pool |
| `packages/contracts` | Strict Zod v2 schemas, error codes, lifecycle state machines, and allowlisted public event contracts |
| `packages/adapters` | Pluggable PM (local fixture & Plane HTTP API), command/SSH/Slurm job runners, immutable object store, project CoW VFS |
| `packages/role-extensions` | Fail-closed per-instance Pi `ResourceLoader` routing, `anysearch`, `academic_search`, `deep_read` (raw download + URL ledger), `blocked-sources`, and Hermes persona extensions |

---

## Quick Start

### Option 1 — 3-Minute Docker Demo (Zero Host Setup)

Runs the complete fixture stack (PostgreSQL 17 + Harness + API/Web + Worker) locally with no API keys required:

```bash
git clone https://github.com/Zuckli/evocrew.git
cd evocrew
docker compose up --build
```

Open **<http://127.0.0.1:4100>** and sign in with the local demo token `demo-user-token`.

Stop cleanly while keeping demo data:

```bash
docker compose down
```

### Option 2 — Local Development & Full 673-Test Verification

Requires **Node.js >= 24**, **npm 11+**, and **Docker** (for the isolated dev/test PostgreSQL 17 instance):

```bash
npm ci
npm run db:up        # Starts PostgreSQL 17 on 127.0.0.1:55491 with harness_dev & harness_test
npm run verify       # Runs strict typecheck, web production build, and all 77 files / 673 tests
npm run demo         # Starts Harness + API + Worker locally at http://127.0.0.1:4100
```

Verify single-host multi-process invariants (`2 harness × 2 workers` sharing PostgreSQL):

```bash
npm run check:stack
```

### Option 3 — Live LLMs, Custom Job Runners & Plane Integration

See **[`docs/guides/real-environment.md`](./docs/guides/real-environment.md)** for running `npm run demo:real` with live Pi-compatible LLM providers, `smoke:self-evolution` / `smoke:team-dream`, command/SSH/Slurm job runners, and optional Plane CE synchronization.

---

## Core Engineering & Security Invariants

- **Layer-0 purity**: `packages/agent-core/test/redline.test.ts` fails CI if product terms (`project`, `workitem`, `lease`, `team`, etc.) leak into the core runtime.
- **No silent authority**: Global default permission is `permission_unconfigured`; emergency revoke barriers persist in PostgreSQL before acknowledging and cannot be overridden by stale grants.
- **Host-issued Action Slots**: Models cannot invent executable side effects; `propose_operation` targets host-issued logical slots deduplicated by `(tenant, execution_intent, step, action_generation)`.
- **Unknown-outcome safety**: Lost responses from external job/PM systems enter `outcome_unknown` and reconcile before acting—never blindly re-submitting side effects.
- **Credential & stream isolation**: Worker processes receive no database credentials; public SSE streams pass through `packages/domain/src/public.ts` to redact API keys, tokens, prompts, and local paths.

See **[`SECURITY.md`](./SECURITY.md)** for the full threat model and sandbox boundary caveats.

---

## Documentation

| Category | Document |
| --- | --- |
| **Benchmarks** | [DeepResearch Bench Report, Leaderboard & Ablation (EN)](./benchmarks/deepresearch-bench/README.md) · [中文评测报告](./benchmarks/deepresearch-bench/README.zh-CN.md) · [Official 100-Task RACE Scores](./benchmarks/deepresearch-bench/results/race/) |
| **Self-Evolution v2.x** | [v2.5 Forensic Fixes & Evolution](./docs/architecture/org-self-evolution-v2.5-forensic-and-evolution.md) · [v2.4 Ranks, Merge Handover & Two-Layer Dream](./docs/architecture/org-self-evolution-v2.4-rank-handover-and-two-layer-dream.md) · [v2.2 Clean Signals & KV-Cache Notes](./docs/architecture/org-self-evolution-v2.2-clean-signal-and-memory.md) · [v2.1 Hermes Alignment](./docs/architecture/org-self-evolution-v2.1-hermes-alignment.md) · [v2 Expectation-Driven Growth](./docs/architecture/org-self-evolution-v2.md) |
| **Core Architecture** | [Living Contracts & Nightly Team Dream](./docs/architecture/living-contracts-and-team-dream.md) · [Worker Self-Evolution](./docs/architecture/worker-self-evolution.md) · [Delivery Steering & Archive](./docs/architecture/worker-delivery-steering-and-archive.md) · [Layer-0 Agent Core](./packages/agent-core/README.md) |
| **Protocols & Ops** | [HTTP, SSE & Superagent Protocol](./docs/guides/protocol.md) · [Live Models, Job Runners & Containers](./docs/guides/real-environment.md) · [Single-Host Multi-Process Stack](./docs/guides/single-host.md) · [Migrations & Recovery](./docs/guides/migrations-and-recovery.md) |
| **Integrations & Status** | [Job Runner State Machine & Slurm](./docs/guides/jobs.md) · [Plane Capability & Sync](./docs/guides/plane-capability.md) · [BFF Session Proxy](./docs/guides/bff.md) · [Verified Capability Status](./docs/status.md) |

---

## Roadmap

- [x] **Org Self-Evolution v2.0 – v2.5** (zero-preseed hiring, Hermes 3-tier memory, Tier-Sublevel ranks, autonomous Worker merge handover, two-layer Team Dream, 3D guardrails, upgraded `deep_read` / `academic_search`, multi-replica race fixes — verified by 77 files / 673 tests).
- [ ] **Ongoing v2.5 100-task benchmark updates**: continue running full 100-task unsupervised evaluations on the v2.5 stack and refreshing published scores.
- [ ] **Adaptive fan-out routing**: dynamically route lightweight narrative queries to smaller teams or single sessions.
- [ ] **FACT live citation verification & stronger base models**: run the DeepResearch Bench FACT pipeline (`JINA_API_KEY`) and evaluate stronger reasoning base models beyond `deepseek-v4.1-flash`.
- [ ] **Pluggable web-search adapters & one-key quickstart**: add Tavily, Brave, and Exa adapters alongside `anysearch`, plus single-env-var live LLM setup.

---

## Contributing & Citation

Contributions are welcome—see [`CONTRIBUTING.md`](./CONTRIBUTING.md).

```bibtex
@software{evocrew2026,
  title  = {EvoCrew: A Long-Lived, Self-Evolving AI Agent Team Harness},
  author = {Zuckli},
  year   = {2026},
  url    = {https://github.com/Zuckli/evocrew}
}
```

## License

Released under the **[MIT License](./LICENSE)**. Copyright © 2026 Zuckli.
