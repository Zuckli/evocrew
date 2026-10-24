# Changelog

All notable changes to **EvoCrew** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-09-03

Initial public open-source release of **EvoCrew**.

### Added

- **Durable Control Plane (`apps/harness`, `packages/db`)**: PostgreSQL 17 authority with 15 reversible migrations, 202 idempotent commands, CAS revisions, `SKIP LOCKED` execution leases, epoch-fenced Leader lanes, emergency revoke barriers, and persistent SSE resumption.
- **Layer-0 Agent Core (`packages/agent-core`)**: Role-agnostic Pi runtime with zero product vocabulary (enforced by `redline.test.ts`), declarative profiles, host-issued Action Slots, and receipt-only evidence.
- **Persistent Team Self-Evolution**: Blank-slate specialist graduation, per-member `SKILL.md` distillation with content security scanning, Living Contracts (`verify_command` shift-left sandbox verification), and NREM/REM nightly Team Dream consolidation (`__team_dream__`) with a strict ≤2,000-char `Team Playbook` ceiling.
- **Isolated Execution & Verified Delivery**: Single-host project VFS with CoW attempt write layers, Leader-only immutable revision commits, and delivery format/hygiene validation.
- **Public API, BFF & Built-in Workspace (`apps/api`, `apps/web`)**: React 19 / Vite workspace, secret-redacted public event streams, read-only side chat, BFF session proxy, optional Plane HTTP adapter, and pluggable command/SSH/Slurm job runners.
- **Auditable DeepResearch Bench Baseline (`benchmarks/deepresearch-bench/`)**: Zero-start, untuned 100-task longitudinal run (`56.08%` official GPT-5.5 RACE, 100/100 beating expert references), 12-task 3-arm paired ablation with Bootstrap 95% CIs (`+2.30pp` Insight, `1.78×` warm speedup, `2.51×` unique URLs, `−1.62pp` Readability trade-off), transparent audit of open v0.1 governance gaps (`3 → 584` unpruned skills, `#76+` REM cleanup flatline), deterministic SVG chart generator, and raw artifacts in Release assets.
- **Container & CI Tooling**: Turnkey `docker compose up --build` fixture demo, `compose.dev.yaml` PostgreSQL 17 setup, Kubernetes Kustomize manifests (`deploy/k8s`), and GitHub Actions CI workflow.
