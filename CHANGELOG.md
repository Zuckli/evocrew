# Changelog

All notable changes to **EvoCrew** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-11-16

Major organizational self-evolution upgrade (**Org Self-Evolution v2.0 → v2.5**), runtime guardrails, research tooling last-mile upgrades, multi-replica race hardening, and DeepResearch Bench Rank #3 milestone (`56.37%`).

### Added

- **Zero-Preseed On-Demand Talent Lifecycle (`packages/db`, `apps/harness`)**:
  - Removed fixed 8-member roster caps and `probationary` friction; teams start from **0 Workers**, hire fresh blank slates on demand (`zero_preseed` + `always_fresh_hire`), graduate to `core` solely upon organically distilling an active `SKILL.md`, and auto-retire 0-skill blanks.
  - Added 120+ neutral Chinese display names (`packages/db/src/member-names.ts`) with collision-free fallback generation to eliminate role-title bias and duplicate suffixes.
  - Activated the `reserve` pool (`move_to_reserve` + automatic promotion back to `core` on accepted reuse).
- **Concurrent Specialist Execution & Serial Personal Evolution (Migration `017`)**:
  - Abolished routine `ephemeral_fork` cloning; specialists can now execute multiple business workitems concurrently with isolated bindings/CoW write layers, while personal evolution tasks (`__reflect__:*`, `__fail_reflect__:*`, `__merge__:*`) serialize cleanly per member via `one_member_evolution_occupancy`.
- **Hermes-Aligned 3-Tier Personal Memory & KV-Cache Prefix Layout (Migration `016`)**:
  - Added `member_notes` (up to 80 active notes, stable `created_at ASC` Level-0 directory, `note_id` short-prefix direct read), atomic batch `skill_manage`, and `10K / 14K` char watermark receipts guiding topic offloading to `references/`.
  - Layered worker/leader system prompts strictly as **Static → Slow-Changing → Dynamic** to preserve KV-Cache prefixes across reworks and tasks.
  - Enforced clean signal boundaries: planning sees pure capability cards and Tier only, with all artificial wall-clock warnings and word-count ceilings removed.
- **Tier-Sublevel Rank System & Autonomous Worker Merge Handover (Migrations `017–018`, `apps/harness/src/leader/team-merge.ts`)**:
  - Added `member_profiles.rank_level` (3 sublevels per tier) with strict visibility isolation (Leader sees Tier only; cross-tier merges enforce lower→higher).
  - Added deterministic clean-project milestone promotions (`clean_project_tiers_awarded`: every `K = 3` distinct clean projects awards `+1` full tier / `rank_level += 3`).
  - Built parallel `worker_merge_absorption` (`__merge__:<group_id>`): retaining Workers mount a read-only `handover/` VFS, selectively absorb high-value peer craft without fabrication, and atomically retire source members while archiving all source skills and notes.
- **Two-Layer Nightly Team Dream (`apps/harness/src/leader/team-dream.ts`, Migration `018`)**:
  - Split nightly consolidation into Layer 1 (`project_dream`) and Layer 2 (`global_org_dream`, gated by `(projects_since_last_global_dream >= 4 && net_new_core >= 5) || projects_since_last_global_dream >= 8`) with non-coercive org-design methodology.
- **3D Runtime Guardrails & Upgraded Research Tooling (`apps/worker/src/runtime-guardrail.ts`, `packages/role-extensions`)**:
  - Added per-attempt hard wall-clock caps (40m / 15m / 10m), one-shot 75% soft steer, and composite stagnation loop detection; anchored bash `TMPDIR` inside `.work_tmp/`.
  - Added `academic_search`, `blocked-sources`, and upgraded `deep_read` (45s timeout, HTML data/PDF link discovery, `action="download"` raw file storage, URL check ledger), plus shift-left static lint on `submit_deliverable` (empty files, `[TBD]`, verified `403/404` dead URLs) and conditional `bash` 403/404 soft friction.
- **DeepResearch Bench Rank #3 Milestone (`benchmarks/deepresearch-bench/results/race/`)**:
  - Published auditable score trails for our **`56.37%`** (`56.3665%` exact mean; Insight **`58.05%`**) 100-task GPT-5.5 RACE result on `deepseek-v4.1-flash` (`race_result.txt`, `raw_results.jsonl`; raw articles excluded), ranking **#3** on the official HuggingFace leaderboard.

### Fixed

- **Multi-Replica Dispatch & Binding Race Hardening**: Fixed cross-member `bindings` ordering by `generation` bouncing rework back to prior members, stabilized multi-replica dispatch idempotency keys using released binding count, protected live running leases from duplicate-replica fencing, gated re-dispatch behind failure-recovery closure, and injected `leader_retry_guidance` + `updated_acceptance_criteria` into `ModelLeaderReviewer`.
- **Clean Retry Session Isolation & Failure Telemetry**: Restricted `SessionTree` inheritance to `prior.phase === 'succeeded'` attempts, fixed `hasUnpairedToolCalls` on `stopReason='error'|'aborted'`, separated empty/thinking-only retries from deliverable continuation budget, and classified `infra_lease_expired` deterministically so host-sleep disconnects never pollute `Team Playbook`.

### Verified

- `npm run verify`: **77 test files / 673 automated tests passed** (PostgreSQL 17, HTTP/SSE, Worker guardrails, multi-replica races, Tier-Sublevel ranks, merge handover, Layer-0 redline), plus `node scripts/check-manifests.mjs`.

## [0.1.0] - 2026-09-03

Initial public open-source release of **EvoCrew**.

### Added

- **Durable Control Plane (`apps/harness`, `packages/db`)**: PostgreSQL 17 authority with 15 reversible migrations, 202 idempotent commands, CAS revisions, `SKIP LOCKED` execution leases, epoch-fenced Leader lanes, emergency revoke barriers, and persistent SSE resumption.
- **Layer-0 Agent Core (`packages/agent-core`)**: Role-agnostic Pi runtime with zero product vocabulary (enforced by `redline.test.ts`), declarative profiles, host-issued Action Slots, and receipt-only evidence.
- **Persistent Team Self-Evolution**: Blank-slate specialist graduation, per-member `SKILL.md` distillation with content security scanning, Living Contracts (`verify_command` shift-left sandbox verification), and NREM/REM nightly Team Dream consolidation (`__team_dream__`) with a strict ≤2,000-char `Team Playbook` ceiling.
- **Isolated Execution & Verified Delivery**: Single-host project VFS with CoW attempt write layers, Leader-only immutable revision commits, and delivery format/hygiene validation.
- **Public API, BFF & Built-in Workspace (`apps/api`, `apps/web`)**: React 19 / Vite workspace, secret-redacted public event streams, read-only side chat, BFF session proxy, optional Plane HTTP adapter, and pluggable command/SSH/Slurm job runners.
- **Auditable DeepResearch Bench Baseline (`benchmarks/deepresearch-bench/`)**: Zero-start, untuned 100-task longitudinal run (`56.08%` official GPT-5.5 RACE, 100/100 beating expert references), 12-task 3-arm paired ablation with Bootstrap 95% CIs (`+2.30pp` Insight, `1.78×` warm speedup, `2.51×` unique URLs, `−1.62pp` Readability trade-off), deterministic SVG chart generator, and raw artifacts in Release assets.
- **Container & CI Tooling**: Turnkey `docker compose up --build` fixture demo, `compose.dev.yaml` PostgreSQL 17 setup, Kubernetes Kustomize manifests (`deploy/k8s`), and GitHub Actions CI workflow.
