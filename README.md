<p align="center">
  <img src="./docs/assets/hero-banner.svg" alt="EvoCrew — Tasks end. Teams stay." width="100%" />
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-4F46E5.svg" alt="MIT License" /></a>
  <a href="https://github.com/Zuckli/evocrew/actions/workflows/ci.yml"><img src="https://github.com/Zuckli/evocrew/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D24-059669.svg" alt="Node >= 24" />
  <img src="https://img.shields.io/badge/PostgreSQL-17-336791.svg" alt="PostgreSQL 17" />
  <a href="./benchmarks/deepresearch-bench/README.md"><img src="https://img.shields.io/badge/DeepResearch%20Bench-55.68%25%20(100%2F100)-6366F1.svg" alt="DeepResearch Bench 55.68%" /></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#why-evocrew">Why EvoCrew</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#benchmarks--ablation">Benchmarks &amp; Ablation</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="#roadmap--limitations">Roadmap</a>
</p>

---

**EvoCrew** is an open-source, production-oriented harness for **long-lived, self-evolving AI agent teams**.

Most multi-agent frameworks spin up disposable swarms that forget everything once a task finishes. EvoCrew treats an agent team as a **durable organization**: projects finish, while team identities, distilled `SKILL.md` expertise, bounded team playbooks, and audit trails persist in PostgreSQL—and compound across tasks via nightly sleep consolidation (`__team_dream__`).

https://github.com/user-attachments/assets/0978e766-390a-4412-b63b-e972a407f221

> *90-second concept launch film (`evocrew-launch.mp4`, also in the [`v0.1.0` Release](https://github.com/Zuckli/evocrew/releases/tag/v0.1.0)). The film illustrates the envisioned UI concept; this repository ships the complete API/Harness/Worker runtime, PostgreSQL control plane, built-in React/Vite workspace in `apps/web`, and optional HTTP integration for Plane CE.*

---

## Why EvoCrew

| Capability | Typical Multi-Agent Script | **EvoCrew** |
| --- | --- | --- |
| **Team Lifespan** | Ephemeral per run; cold-starts every task | **Persistent roster** — blanks graduate into specialists, reuse skills, and fork/merge on demand |
| **Memory Growth** | Unbounded prompt/RAG logs that drift or bloat | **Nightly Team Dream (`__team_dream__`)** — NREM skips clean runs, REM strips dialect drift and bounds the `Team Playbook` to ≤2,000 chars |
| **Execution Safety** | Unstructured tool loops & shared scratchpads | **Isolated CoW VFS sandboxes + Living Contracts** — shift-left `verify_command` checks, host-issued Action Slots, Leader-only commit authority |
| **Control Plane** | In-memory loops lost on crash | **PostgreSQL authority** — 202 idempotent commands, CAS revisions, `SKIP LOCKED` leases, epoch fencing, persistent SSE resumption |
| **Testability** | Prompt demos with few assertions | **614 automated tests** across real PostgreSQL, HTTP/SSE, Worker leases, React DOM flows & multi-process invariants |

---

## Architecture

<p align="center">
  <img src="./docs/assets/architecture.svg" alt="EvoCrew System Architecture" width="100%" />
</p>

EvoCrew separates concerns into three independent Node.js services and six focused workspace packages:

| Path | Responsibility |
| --- | --- |
| `apps/api` | Auth/tenant mapping, BFF session proxy, 202 idempotent commands, cursor-resumable SSE, approvals, emergency revoke barriers, read-only side chat, static web host |
| `apps/harness` | Durable command/outbox/inbox/timer loop, Superagent routing (`rules` or isolated `pi` lane), epoch-fenced Leader lane, lease scheduler, Tool Gateway, Team Dream consolidation, PM/job reconciliation |
| `apps/worker` | Lease claim/renewal, explicit context manifests, isolated CoW VFS sandboxes, role-routed Pi sessions, stall-based liveness detection, `agent_settled` snapshots |
| `apps/web` | Built-in React 19 / Vite workspace (Superagent, project threads, team branches, work items, approvals, assets, read-only side chat, acceptance) |
| `packages/agent-core` | **Layer-0 role-agnostic runtime** — zero product vocabulary (enforced by `redline.test.ts`), profile-driven Pi agent loop, receipt-only evidence |
| `packages/domain` | Immutable experience & fork rules, fencing, policies, logical action slots, unknown-outcome guards, public event secret redaction |
| `packages/db` | PostgreSQL 17 DDL (15 reversible migrations), unique constraints, immutability triggers, short transactions, CAS revisions, `SKIP LOCKED` |
| `packages/contracts` | Strict Zod v2 schemas, error codes, lifecycle state machines, and allowlisted public event contracts |
| `packages/adapters` | Pluggable PM (local fixture & Plane HTTP API), command/SSH/Slurm job runners, immutable object store, project CoW VFS |
| `packages/role-extensions` | Fail-closed per-instance Pi `ResourceLoader` routing (`pm` / `leader` / `worker`) and `anysearch` web search extension |

---

## Benchmarks & Ablation

EvoCrew was evaluated on the full **[DeepResearch Bench](https://github.com/Ayanami0730/deep_research_bench)** (all 100 bilingual tasks: 50 Chinese + 50 English across 22 domains) using the official `gpt-5.6-luna` + `gpt-5.5` RACE evaluator. To separate model strength from harness value, a **same-model, same-search, verbatim-contract 3-arm paired ablation** was also run (`N = 12` stratified anchors across 9 domains, anchor mean `55.69%` vs full-100 mean `55.68%`).

> **Important Context — Zero-Start, Untuned v0.1 Lower Bound (Clear Upside Ahead)**
>
> These numbers come from a **completely blank team starting at zero prior skills, with zero manual tuning, zero prompt coaching, and zero human intervention across all 100 consecutive tasks**, running on a fast, lightweight base model (`deepseek-v4.1-flash`).
>
> More importantly, **several core governance loops are visibly incomplete in v0.1**—which directly holds back the current score:
> - **Personal skill governance is not working yet**: active `SKILL.md` entries grew unboundedly from `3 → 584` (~65 per specialist) with no pruning, semantic merging, decay, or relevance retrieval, and nightly REM dialect cleanup flatlined at `0` from task `#76` through `#100`.
> - **Shared team templates & fork consolidation are under-exercised**: `shared_assets` stayed near `0`, and ephemeral fork-merge never completed a full merge/promotion cycle in this run.
> - **No readability tightening or adaptive routing yet**: multi-specialist synthesis emits dense ~78k-char drafts (`Readability −1.98pp`) and fans out uniformly even on lightweight narrative queries (`DRB-32`, `DRB-100`).
>
> Treat **`55.68%` (All-100)** and **`+0.92pp` (Ablation Overall)** as an **early, rough v0.1 baseline**. Closing these concrete engineering gaps—before even upgrading the base model—gives clear headroom for higher scores.

### Headline Numbers

| Evaluation | Metric | Result | Notes |
| --- | --- | --- | --- |
| **Full 100-Task Warm Run** (`fanout-warm`) | Official RACE Overall | **55.68%** | ZH-50 `56.12%` · EN-50 `55.24%` · **100/100** beat expert reference (>50%) |
| **Paired Ablation (`warm − pi-single`, N=12)** | Insight / Comprehensiveness | **+1.79pp** / **+1.45pp** | Both 95% bootstrap CIs strictly > 0 (`[+0.72, +2.86]` / `[+0.13, +2.59]`) |
| **Paired Ablation (`warm − cold`, N=12)** | Wall-Clock Speedup | **1.78× faster** | `26.0 min` (warm) vs `46.2 min` (cold) · Overall `+0.50pp` (9W/2L/1T) |
| **Sourcing Breadth (N=12)** | Unique Verifiable URLs | **2.51× sources** | `90.0` (warm) vs `66.3` (cold) vs `35.8` (single session) |
| **Known Trade-off (`warm − pi-single`, N=12)** | Readability | **−1.98pp** | 0W/12L (`[-2.58, -1.42]`) — denser ~78k-char reports vs ~38k single-session prose |

### Paired Ablation Decomposition (Bootstrap 95% CI)

<p align="center">
  <img src="./benchmarks/deepresearch-bench/charts/ablation-delta-ci.svg" alt="DeepResearch Bench 12-Task Paired Ablation Forest Plot" width="100%" />
</p>

### Quality × Execution Speed × Evidence Breadth

<p align="center">
  <img src="./benchmarks/deepresearch-bench/charts/efficiency-vs-quality.svg" alt="Quality, Speed and Citation Breadth across 3 Arms" width="100%" />
</p>

### 100-Task Longitudinal Evolution: What Worked vs. What Still Needs Governance

Running 100 consecutive bilingual tasks from zero exposed both a proven mechanism and the #1 open engineering gap side by side: nightly Team Dream consolidation successfully kept the shared `Team Playbook` stably bounded at **595–979 chars** (strictly under its 2,000-char ceiling), whereas **personal `SKILL.md` governance failed to bound growth (`3 → 584` linearly)** and REM dialect cleanup flatlined after task `#76`:

<p align="center">
  <img src="./benchmarks/deepresearch-bench/charts/longitudinal-evolution-100.svg" alt="100-Task Evolution: Bounded Team Playbook vs Unpruned Personal Skills" width="100%" />
</p>

> **Read the full benchmark report, observed v0.1 governance gaps, per-task tables, failure analyses (`DRB-32`, `DRB-100`), public reference context, and reproduction commands in [`benchmarks/deepresearch-bench/README.md`](./benchmarks/deepresearch-bench/README.md).** All raw generated articles and official judge JSONL logs are published in the `v0.1.0` Release for independent auditing.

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

Walk through the full control loop:
1. Open the seeded project → **Approvals** to review and approve the plan scope.
2. **Work Items** → click **Request Execution** → watch the Worker claim a lease, run, and publish a snapshot.
3. Accept the work item → **Acceptance** to accept project delivery (team & member identities persist afterward).

Stop cleanly while keeping demo data:

```bash
docker compose down
```

### Option 2 — Local Development & Full 614-Test Verification

Requires **Node.js >= 24**, **npm 11+**, and **Docker** (for the isolated dev/test PostgreSQL 17 instance):

```bash
npm ci
npm run db:up        # Starts PostgreSQL 17 on 127.0.0.1:55491 with harness_dev & harness_test
npm run verify       # Runs strict typecheck, web production build, and all 614 tests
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

EvoCrew enforces strict boundaries in code and automated tests—not just prompts:

- **Layer-0 purity**: `packages/agent-core/test/redline.test.ts` fails CI if product terms (`project`, `workitem`, `lease`, `team`, etc.) leak into the core runtime.
- **No silent authority**: Global default permission is `permission_unconfigured`; emergency revoke barriers persist in PostgreSQL before acknowledging and cannot be overridden by stale grants.
- **Host-issued Action Slots**: Models cannot invent executable side effects; `propose_operation` can only target host-issued logical slots deduplicated by `(tenant, execution_intent, step, action_generation)`.
- **Unknown-outcome safety**: Lost responses from external job/PM systems enter `outcome_unknown` and reconcile before acting—never blindly re-submitting side effects.
- **Credential & stream isolation**: Worker processes receive no database credentials; public SSE streams pass through `packages/domain/src/public.ts` to redact API keys, tokens, prompts, and local paths.

See **[`SECURITY.md`](./SECURITY.md)** for the full threat model and sandbox boundary caveats.

---

## Documentation

| Category | Document |
| --- | --- |
| **Benchmarks** | [DeepResearch Bench Full Report & Ablation (EN)](./benchmarks/deepresearch-bench/README.md) · [中文评测报告](./benchmarks/deepresearch-bench/README.zh-CN.md) |
| **Architecture** | [Living Contracts & Nightly Team Dream](./docs/architecture/living-contracts-and-team-dream.md) · [Worker Self-Evolution](./docs/architecture/worker-self-evolution.md) · [Delivery Steering & Archive](./docs/architecture/worker-delivery-steering-and-archive.md) · [Layer-0 Agent Core](./packages/agent-core/README.md) |
| **Protocols & Ops** | [HTTP, SSE & Superagent Protocol](./docs/guides/protocol.md) · [Live Models, Job Runners & Containers](./docs/guides/real-environment.md) · [Single-Host Multi-Process Stack](./docs/guides/single-host.md) · [Migrations & Recovery](./docs/guides/migrations-and-recovery.md) |
| **Integrations** | [Job Runner State Machine & Slurm](./docs/guides/jobs.md) · [Plane Capability & Sync](./docs/guides/plane-capability.md) · [BFF Session Proxy](./docs/guides/bff.md) · [Verified Capability Status](./docs/status.md) |

---

## Roadmap & Limitations

Known v0.1 gaps are tracked openly—fixing them is the primary lever for pushing both benchmark scores and day-to-day reliability well beyond the untuned baseline:

- [ ] **Personal skill lifecycle governance (P0)**: Add per-member skill caps, semantic deduplication/merging, utility-based decay/pruning, relevance-ranked skill retrieval, and fix late-stage REM dialect-cleanup degradation (`3 → 584` unbounded growth & `#76–#100` flatline).
- [ ] **Shared team templates & fork-merge hardening**: Stabilize nightly `team_dream` completion under high skill counts, activate `shared_assets` cross-member template distillation, and verify end-to-end fork merge/promotion loops.
- [ ] **Readability compression gate**: Address the `−1.98pp` RACE Readability trade-off via a dedicated post-synthesis structural tightening pass without sacrificing unique verifiable citations.
- [ ] **Adaptive fan-out routing**: Route lightweight or narrative queries (`DRB-32`, `DRB-100`) to single-session or small-team execution instead of uniform 4–6 worker fan-out.
- [ ] **FACT live citation verification & stronger base models**: Run the full DeepResearch Bench FACT scrape-and-verify pipeline (`JINA_API_KEY`) and evaluate EvoCrew on stronger reasoning models beyond `deepseek-v4.1-flash`.
- [ ] **Pluggable web-search adapters & one-key quickstart**: Add Tavily, Brave, and Exa adapters alongside `anysearch`, plus single-env-var live LLM setup (`OPENAI_API_KEY` / `DEEPSEEK_API_KEY`).

---

## Contributing

Contributions are welcome—especially around search adapters, FACT evaluation runs, readability tightening gates, and UI improvements. Please read [`CONTRIBUTING.md`](./CONTRIBUTING.md) before opening a pull request.

## Citation

If EvoCrew or the controlled DeepResearch Bench ablation helps your research or engineering work, please cite:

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
