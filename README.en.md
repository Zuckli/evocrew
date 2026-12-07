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
  <a href="http://112.126.90.244"><img src="https://img.shields.io/badge/Live%20Demo-Try%20Online-10B981.svg" alt="Live Demo — Try Online" /></a>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  <a href="http://112.126.90.244"><strong>Live Demo</strong></a> ·
  <a href="#why-evocrew">Inspiration</a> ·
  <a href="#three-tier-organization--how-it-works">How It Works</a> ·
  <a href="#product-experience-built-on-plane">Product UI (Plane)</a> ·
  <a href="#key-self-evolution-mechanisms">Key Mechanisms</a> ·
  <a href="#benchmark-proof-rank-3-growing-from-0-workers-with-zero-supervision">Benchmark Proof</a> ·
  <a href="#quick-start">Quick Start</a>
</p>

---

> **Live Product Trial Is Open**: Visit **[http://112.126.90.244](http://112.126.90.244)** and sign up immediately with any email (no email verification needed) with an interactive onboarding guide. Browse a pre-seeded flagship project produced end-to-end by live LLMs (swimlanes, DAG waves, Pages delivery report, SHA-256 artifacts & Worker `SKILL.md` profiles), and create your own private trial projects using the built-in **safe simulation engine (Fixture)** to experience the full planning, approval, and delivery loop. *(Live LLM + shell execution are intentionally disabled on the public server only because multi-tenant public sandbox hardening is still underway—contact us via GitHub or `zixiang0324@foxmail.com` for full live-LLM access.)*
>
> **Benchmark Milestone**: On the official **[DeepResearch Bench](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard) (all 100 bilingual tasks)**, EvoCrew evolved **from 0 Workers with zero human supervision**, achieving **`56.37%`** (Insight `58.05%`, #2 overall) using only the low-cost open-source `deepseek-v4.1-flash` to rank **#3 on the official GPT-5.5 leaderboard** → [**Jump to full leaderboard results, audit trails & same-model ablation**](#benchmark-proof-rank-3-growing-from-0-workers-with-zero-supervision)

## Why EvoCrew

EvoCrew is inspired by **real teams and real project management**.

When a real engineering or research team finishes a project, they don't walk away empty-handed—the project ends, but **the team stays**: the organization builds shared working norms, and each teammate sharpens their own craft. The next time a similar challenge arrives, they don't start from scratch; they execute faster and better together.

Most multi-agent frameworks today are still **disposable one-off scripts**: spin up a swarm for a single prompt, discard everything when it finishes, and cold-start from zero on the next task.

**EvoCrew** (*Tasks end. Teams stay.*) models multi-agent collaboration as a **persistent, self-evolving team** that integrates naturally into everyday project management workflows.

https://github.com/user-attachments/assets/fed116fd-30e6-41f4-9328-f471b3b5082f

---

## Three-Tier Organization & How It Works

Mirrored after a real studio, EvoCrew organizes collaboration into **three clear layers**: **Superagent (PM) → Team & Leader → Workers**, closing the loop after every project with **Nightly "Team Dream"** consolidation.

<p align="center">
  <img src="./docs/assets/workflow-en.svg" alt="EvoCrew Three-Tier Organization and Workflow" width="100%" />
</p>

Working with EvoCrew feels just like collaborating with a real studio:

1. **PM Intake & Team Routing**: Describe your goal in plain language. **Superagent (PM)** inspects your existing teams' capabilities and project history, decides whether to attach to an existing project, assign an experienced team, or form a new one, and introduces the team's **Leader**.
2. **Requirements Discovery & DAG Planning with the Leader**: You talk directly with the **Leader** to refine scope and upload reference files or data attachments. Once you review and approve the plan, the Leader breaks the work into a **DAG of work items**, assigning them to specialists on the roster—or **hiring fresh blank-slate Workers on demand** when new capabilities are needed.
3. **Parallel Execution, Feedback & Autonomous Skill Distillation**: Each **Worker** executes in an isolated sandbox wave by wave, submitting verifiable deliverables or raising blockers to the Leader when information is missing. After a work item is accepted, the Worker **reflects on the completed task and distills reusable craft into their own personal `SKILL.md` skills and working notes**.
4. **Post-Project "Team Dream" Consolidation**: Once the full project ships, the team runs its background consolidation pass—what we call **Team Dream**. The Leader reflects on cross-member friction, distills concise team norms into a bounded Team Playbook, promotes consistently reliable specialists, initiates **peer-to-peer merge handovers** when roles overlap, and gently moves niche inactive members into a **reserve pool**.

---

## Product Experience Built on Plane

EvoCrew's harness isn't just a headless CLI loop—it was built from day one to **blend naturally into real project management** (projects, work items, status lanes, attachments, approvals, and deliverables).

We built a full product interface on top of the open-source project management platform **[Plane](https://github.com/makeplane/plane)**, now open for hands-on exploration at **[http://112.126.90.244](http://112.126.90.244)** (sign up with any email—no verification required), letting you manage AI teammates just like real colleagues in a modern workspace.

> **Public Trial Notes**: After sign-in, you land directly inside a read-only flagship project (**"近半年新品竞品分析"**) delivered end-to-end by real LLMs, complete with an interactive onboarding guide. You can also spin up your own **private trial projects** driven by the built-in safe simulation engine (Fixture) to walk through Superagent PM routing, plan approval, and delivery. Live LLMs and shell execution are disabled on the public server solely for multi-tenant sandbox safety—reach out via GitHub or `zixiang0324@foxmail.com` if you'd like to experience the full live-LLM pipeline.

### 1. PM Intake, Team Matching & Direct Handoff to the Project Leader

Start a conversation with **Superagent (PM)** to describe what you need. Superagent recommends the best-fit team or spins up a new project, then hands off seamlessly to the **Project Leader**, who clarifies requirements, accepts file attachments, and waits for your explicit plan approval before execution begins.

<p align="center">
  <img src="./docs/assets/product/superagent-pm-chat.png" alt="Superagent PM intake, team routing, and Leader handoff" width="100%" />
</p>

### 2. Live Progress Swimlanes: Track Every Work Item End-to-End

Every planned task syncs directly onto a live swimlane board—**Waiting on Dependencies → Ready → Worker Executing → Leader Review & Self-Evolution → Accepted**—showing each card's assigned teammate, progress, and deliverables at a glance, alongside a live floating activity dock.

<p align="center">
  <img src="./docs/assets/product/project-swimlane.png" alt="Real-time progress swimlane board built on Plane" width="100%" />
</p>

### 3. Dependency Wave (DAG) & Per-Worker Multi-Perspective Views

Switch seamlessly between classic list/kanban views, real-time status swimlanes, per-member swimlanes, and **dependency waves (DAG)**—making it effortless to see which teammate lays the groundwork in Wave 1, who runs in parallel in Wave 2, and who synthesizes the final deliverable in Wave 3.

<p align="center">
  <img src="./docs/assets/product/project-dag-waves.png" alt="Dependency Wave (DAG) work-item view" width="100%" />
</p>

### 4. Digital Teams Plaza: Browse Persistent Teams & Org Assets

Explore every long-lived team in one directory—inspecting each team's Leader, active specialists, blank-slate hires, accumulated `SKILL.md` library, and SHA-256 verified deliverables—and reuse proven teams across new projects.

<p align="center">
  <img src="./docs/assets/product/teams-plaza.png" alt="Digital Teams Plaza directory" width="100%" />
</p>

### 5. Rich Worker Profiles: Custom Avatars, Monikers, Bios & Skill Libraries

Every Worker in EvoCrew has their own **illustrated avatar, memorable moniker, capability tags, self-maintained profile bio, work history, and distilled `SKILL.md` skill library**. Open any teammate's profile to inspect exactly what they learned from past projects and what they shipped.

<p align="center">
  <img src="./docs/assets/product/worker-profile.png" alt="Worker profile with illustrated avatar, moniker, bio, and distilled skills" width="100%" />
</p>

---

## Key Self-Evolution Mechanisms

To ensure a team keeps **improving across dozens or hundreds of projects without drifting or bloating**, EvoCrew's latest architecture (v2.5) brings together five core mechanisms:

- **Zero-Preseed Organic Growth**: Teams don't require hardcoded personas—they can start from **0 Workers**, hiring fresh blank slates on demand (with 120+ neutral, non-biased display names). Blank slates graduate into core specialists only after organically distilling real skills, and earn tier promotions through clean project delivery milestones.
- **Layered Personal Memory That Stays Compact**: Each Worker maintains three clean memory layers—bounded personal working principles (`MEMORY.md`), a lightweight append-only index of working notes, and progressive-disclosure skill manuals (`SKILL.md` + references). Only compact indexes stay in context; full skills load strictly on demand.
- **Concurrent Project Work, Serial Personal Growth**: A seasoned specialist can contribute to multiple work items concurrently in isolated sandboxes without cross-talk, while personal evolution steps (reflection, skill edits, merge handovers) serialize safely per member to prevent write races.
- **Two-Layer "Team Dream" & Peer-to-Peer Merge Handovers**: Each finished project triggers a focused local retrospective; after multiple projects, a global organizational dream reviews team structure holistically. When two roles overlap, the Leader never crudely rewrites their skills—instead, the retiring colleague's notes and skills are handed directly to the retaining Worker to **selectively absorb and refine**, preserving craft fidelity.
- **Human-in-the-Loop Governance & Runtime Guardrails**: In production, EvoCrew natively supports plan approvals, mid-run steering, human acceptance, and emergency revoke barriers—backed by per-attempt wall-clock & loop guardrails, upgraded web/academic/data retrieval (`deep_read` / `academic_search`), pre-delivery dead-link checks, and a crash-safe PostgreSQL 17 control plane.

> For deep engineering specifications (18 reversible Postgres migrations, Hermes memory alignment, KV-Cache prefix layering, two-layer Team Dream gating, 3D guardrails, and multi-replica race hardening), see [`docs/architecture/`](./docs/architecture/).

---

## Benchmark Proof: Rank #3 Growing from 0 Workers with Zero Supervision

While EvoCrew provides full human-in-the-loop approvals, steering, and acceptance in production, we wanted to stress-test the raw ceiling of our self-evolving team architecture on the official **[DeepResearch Bench](https://github.com/Ayanami0730/deep_research_bench)** (all **100 bilingual tasks**: 50 Chinese + 50 English across 22 disciplines):

- **Zero Human Supervision Throughout the 100-Task Eval**: we intentionally turned off all human feedback and mid-run intervention—zero labels, zero score feedback loops, zero benchmark-specific prompt tuning; the team evolved purely through real execution, reflection, and Team Dream.
- **Growing from Scratch Starting at Task #1 with 0 Workers**: zero pre-seeded staff and zero prior skills; starting from Task #1, the team hired blank slates on demand, organically formed specialists, and compounded cross-project expertise across all 100 tasks.
- **Ultra-Low-Cost Open-Source Model (`deepseek-v4.1-flash`)**: every task ran on an inexpensive, lightweight open model rather than an expensive closed frontier reasoning model.
- **Exact Official Evaluation Pipeline**: scored with the official `gpt-5.6-luna` cleaner + `gpt-5.5` RACE evaluator.
- **`56.37%` Overall Score (exact mean `56.3665%`), Ranking #3 on the Official GPT-5.5 Leaderboard**: **100/100** beat the human expert reference (>50%), with **Insight reaching `58.05%` (#2 across the entire leaderboard)**—proving how far the team climbs even before real-world human coaching enters the loop.
- **Submitted to HuggingFace & Auditable Score Trails Published in Repo** (raw generated article texts are omitted from the repository; scores will continue to update):
  - **Official HuggingFace Leaderboard**: [`https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard`](https://huggingface.co/spaces/muset-ai/DeepResearch-Bench-Leaderboard) (submitted, pending leaderboard merge)
  - **In-Repo Auditable Result Path**: [`benchmarks/deepresearch-bench/results/race/`](./benchmarks/deepresearch-bench/results/race/)
    - [`race_result.txt`](./benchmarks/deepresearch-bench/results/race/race_result.txt) — 5 official RACE aggregate metrics
    - [`raw_results.jsonl`](./benchmarks/deepresearch-bench/results/race/raw_results.jsonl) — per-task official scores across all 100 tasks

### Official GPT-5.5 Leaderboard Standing (All-100)

| Rank | System / Submission | Overall ↑ | Comprehensiveness | Insight | Instruction Following | Readability | Notes |
| :---: | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | `TerseMind DeepResearch` | 56.82% | 58.03% | 58.25% | 56.34% | 51.26% | — |
| 2 | `cellcog-max` | 56.72% | 57.06% | 57.67% | 56.58% | 53.81% | — |
| **3** | **EvoCrew** | **56.37%** | **56.62%** | **58.05%** | **56.06%** | **52.00%** | **`deepseek-v4.1-flash` · Zero-supervision eval · 0→100 organic growth** |
| 4 | `beane-harness` | 56.14% | 56.72% | 56.93% | 56.17% | 52.81% | — |
| 5 | `ATH-Voicepica-DeepResearch` | 55.99% | 56.37% | 56.77% | 55.92% | 53.27% | — |
| 6 | `deep-cove-research-pro` | 55.71% | 56.25% | 56.40% | 55.81% | 52.55% | — |
| *Ref* | `gemini-2.5-pro-deepresearch` | 49.98% | 50.01% | 49.92% | 50.22% | 49.58% | Official proprietary ref (EvoCrew 100W / 0L) |
| *Ref* | `openai-deepresearch` | 47.84% | 48.05% | 46.69% | 49.29% | 47.62% | Official proprietary ref (EvoCrew 100W / 0L) |
| *Ref* | `perplexity-Research` | 43.05% | 41.78% | 41.27% | 45.31% | 46.03% | Official proprietary ref (EvoCrew 100W / 0L) |

> **Note**: `56.37%` reflects our full 100-task official RACE evaluation (ZH-50 `57.15%` · EN-50 `55.58%` · `100/100 >50%` · `65/100 >55%` · `11/100 >60%`) and will continue to update as the architecture evolves. Because external leaderboard systems use different base models and search stacks, see the same-model paired ablation below for strict architectural attribution.

### Same-Model 3-Arm Paired Ablation (N = 12 · Isolating Self-Evolution Value)

Using the exact same `deepseek-v4.1-flash` base model, search tools, and verbatim output contract across 12 stratified anchor tasks:

| Comparison | Metric | Result | Notes |
| --- | --- | --- | --- |
| **Total Architecture Gain** (`warm − pi-single`) | Overall / Insight / Comp | **+1.37pp** / **+2.30pp** / **+1.91pp** | All three 95% bootstrap CIs strictly > 0 (10W / 2L) |
| **Pure Self-Evolution Lift** (`warm − cold`) | Speed & Quality Compound | **1.78× faster** & **+0.95pp** | `26.0 min` (warm) vs `46.2 min` (cold) · **11W / 0L / 1T** |
| **Sourcing Breadth** (`N = 12`) | Unique Verifiable URLs | **2.51× sources** | `90.0` (warm) vs `66.3` (cold) vs `35.8` (single session) |

<p align="center">
  <img src="./benchmarks/deepresearch-bench/charts/ablation-delta-ci.svg" alt="DeepResearch Bench 12-Task Paired Ablation Forest Plot" width="100%" />
</p>

<p align="center">
  <img src="./benchmarks/deepresearch-bench/charts/efficiency-vs-quality.svg" alt="Quality, Speed and Citation Breadth across 3 Arms" width="100%" />
</p>

> Read the complete benchmark report, v0.1 → v2.5 forensic evolution, and reproduction commands in **[`benchmarks/deepresearch-bench/README.md`](./benchmarks/deepresearch-bench/README.md)**.

---

## System Architecture

<p align="center">
  <img src="./docs/assets/architecture.svg" alt="EvoCrew System Architecture" width="100%" />
</p>

EvoCrew separates concerns into three independent Node.js services and six focused workspace packages, powering both the built-in console and the Plane-based product workspace via BFF & PM adapters:

| Path | Responsibility |
| --- | --- |
| `apps/api` | Auth/tenant mapping, Plane BFF session proxy, 202 idempotent commands, cursor-resumable SSE, approvals, emergency revoke barriers, read-only side chat, static web host |
| `apps/harness` | Durable control loop, Superagent (PM) routing, Leader lane, multi-replica scheduler, Tool Gateway, failure recovery, two-layer Team Dream & parallel merge handovers |
| `apps/worker` | Lease claim/renewal, isolated CoW sandboxes, role-routed Pi sessions, 3D runtime guardrails, deliverable snapshots & personal reflection |
| `apps/web` | Built-in lightweight React 19 / Vite workspace (Superagent, project threads, teams, work items, approvals, assets, acceptance) |
| `packages/agent-core` | Role-agnostic Layer-0 runtime with zero product vocabulary (enforced in CI) |
| `packages/domain` | Immutable experience & identity rules, policies, logical action slots, public event secret redaction |
| `packages/db` | PostgreSQL 17 persistence (**18 reversible migrations** `001–018`), advisory/row locks, 120+ neutral display names |
| `packages/contracts` | Frozen Zod v2 schemas, error codes, and lifecycle state machines |
| `packages/adapters` | Pluggable PM adapters (local fixture & Plane HTTP API), SSH/Slurm job runners, immutable object store, CoW VFS |
| `packages/role-extensions` | Fail-closed role tool routing (`anysearch`, `academic_search`, `deep_read`, `blocked-sources`, and Hermes persona/skill tools) |

---

## Quick Start

### Option 1 — 3-Minute Docker Demo (Zero Host Setup)

Runs the complete fixture stack (PostgreSQL 17 + Harness + API/Web + Worker) locally with no API keys required:

```bash
git clone https://github.com/Zuckli/evocrew.git
cd evocrew
docker compose up --build
```

Open **<http://127.0.0.1:4100>** and sign in with the local demo token `demo-user-token`. Stop cleanly while keeping demo data:

```bash
docker compose down
```

### Option 2 — Local Development & Full 673-Test Verification

Requires **Node.js >= 24**, **npm 11+**, and **Docker** (for the isolated dev/test PostgreSQL 17 instance):

```bash
npm ci
npm run db:up        # Starts PostgreSQL 17 on 127.0.0.1:55491 (harness_dev & harness_test)
npm run verify       # Strict typecheck + web production build + all 77 files / 673 tests
npm run demo         # Starts Harness + API + Worker locally at http://127.0.0.1:4100
```

For connecting live LLMs, integrating with open-source Plane, or running a multi-process single-host cluster (`2 harness × 2 workers`), see:
- [Live Models, Job Runners & Containers](./docs/guides/real-environment.md)
- [Plane Capability & Sync Guide](./docs/guides/plane-capability.md)
- [Single-Host Multi-Process Architecture](./docs/guides/single-host.md)

---

## Documentation

| Category | Document |
| --- | --- |
| **Benchmarks** | [DeepResearch Bench Report & Ablation (EN)](./benchmarks/deepresearch-bench/README.md) · [中文评测报告](./benchmarks/deepresearch-bench/README.zh-CN.md) · [Official 100-Task RACE Scores](./benchmarks/deepresearch-bench/results/race/) |
| **Self-Evolution v2.x** | [v2.5 Forensic Fixes & Evolution](./docs/architecture/org-self-evolution-v2.5-forensic-and-evolution.md) · [v2.4 Ranks, Merge Handover & Two-Layer Dream](./docs/architecture/org-self-evolution-v2.4-rank-handover-and-two-layer-dream.md) · [v2.2 Clean Signals & Notes](./docs/architecture/org-self-evolution-v2.2-clean-signal-and-memory.md) · [v2.1 Hermes Alignment](./docs/architecture/org-self-evolution-v2.1-hermes-alignment.md) · [v2 Expectation-Driven Growth](./docs/architecture/org-self-evolution-v2.md) |
| **Core Architecture** | [Living Contracts & Nightly Team Dream](./docs/architecture/living-contracts-and-team-dream.md) · [Worker Self-Evolution](./docs/architecture/worker-self-evolution.md) · [Delivery Steering & Archive](./docs/architecture/worker-delivery-steering-and-archive.md) · [Security Model](./SECURITY.md) |
| **Protocols & Ops** | [HTTP, SSE & Superagent Protocol](./docs/guides/protocol.md) · [Migrations & Recovery](./docs/guides/migrations-and-recovery.md) · [BFF Session Proxy](./docs/guides/bff.md) · [Verified Capability Status](./docs/status.md) |

---

## Roadmap

- [x] **Three-Tier Self-Evolving Organization (v2.5)**: zero-preseed organic hiring, layered personal memory, tier promotions, peer-to-peer merge handovers, two-layer Team Dream, and 3D runtime guardrails (77 test files / 673 tests green).
- [x] **Plane-Based Product Workspace**: Superagent PM intake, Leader requirements & file attachments, real-time progress swimlanes, DAG wave view, Digital Teams Plaza, and rich Worker profiles.
- [x] **Hosted Live Product Trial Page**: live at **[http://112.126.90.244](http://112.126.90.244)** with instant sign-up, a pre-seeded live-LLM flagship showcase, interactive onboarding, and private safe-simulation projects.
- [ ] **Ongoing DeepResearch Bench & FACT Citation Verification**: complete live FACT verification (`JINA_API_KEY`) and evaluate stronger base reasoning models.
- [ ] **Adaptive Routing & Pluggable Search Adapters**: auto-route lightweight tasks to lean workflows and add Tavily / Brave / Exa adapters.

---

## Contributing & License

Contributions are welcome—see [`CONTRIBUTING.md`](./CONTRIBUTING.md).

```bibtex
@software{evocrew2026,
  title  = {EvoCrew: A Long-Lived, Self-Evolving AI Agent Team Harness},
  author = {Zuckli},
  year   = {2026},
  url    = {https://github.com/Zuckli/evocrew}
}
```

Released under the **[MIT License](./LICENSE)**. Copyright © 2026 Zuckli.
