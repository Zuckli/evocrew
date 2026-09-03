# Contributing to EvoCrew

Thank you for your interest in contributing to **EvoCrew**! Bug fixes, search adapters, FACT evaluations, and documentation improvements are all welcome.

## Development Setup

### Prerequisites

- **Node.js >= 24** and **npm 11+**
- **Docker** (for the isolated PostgreSQL 17 dev/test database)

### Quick Workflow

```bash
git clone https://github.com/Zuckli/evocrew.git
cd evocrew
npm ci
npm run db:up       # Starts PostgreSQL 17 with harness_dev & harness_test
npm run verify      # Runs typecheck + web build + all 614 tests
```

> **Database safety guard**: Integration tests (`packages/db/src/testing.ts`) strictly refuse to run against any database whose name is not `/harness_test`. Each test suite creates an isolated `test_<uuid>` schema and drops it on teardown.

## Architectural Redlines

Before modifying core packages, please keep these invariants intact (all enforced by automated tests):

1. **Layer-0 purity (`packages/agent-core`)**: `packages/agent-core/src/` must never import or mention product concepts (`project`, `workitem`, `lane`, `lease`, `approval`, `team`, `member`). Run `npm run agent-core:test` to verify `redline.test.ts`.
2. **Append-only database migrations (`packages/db/migrations/`)**: Never edit an already-merged migration. Add the next sequential pair `NNN_up.sql` and `NNN_down.sql` and ensure both directions are tested.
3. **Never silently retry unknown side effects**: External PM or job mutations whose response is lost must enter `outcome_unknown` and reconcile via read-before-write.
4. **Honest benchmark reporting**: Any changes to `benchmarks/deepresearch-bench/` must keep evaluation parameters, negative trade-offs, and raw data links transparent and reproducible.

## Pull Request Checklist

- [ ] `npm run typecheck` passes with zero errors
- [ ] `npm run build` succeeds
- [ ] `npm test` passes against real PostgreSQL (`harness_test`)
- [ ] `node scripts/check-manifests.mjs` passes (if container/k8s manifests were touched)
- [ ] New behavior includes regression tests covering both happy and failure/fencing paths
- [ ] No personal paths, secrets, internal IPs, or `.data/` artifacts are committed

## Good First Areas to Contribute

- **Search adapters**: Add Tavily, Brave, or Exa providers alongside `anysearch` in `packages/role-extensions/`.
- **Readability tightening gate**: Improve final delivery structure without sacrificing citation density (`apps/worker/src/sdk.ts`).
- **FACT evaluation**: Run and document DeepResearch Bench FACT verification with `JINA_API_KEY`.
- **Web Console UX**: Enhance `apps/web` with live Team Dream ledger & skill evolution views.

## Code of Conduct

Participation in this repository is governed by the [Code of Conduct](./CODE_OF_CONDUCT.md).
