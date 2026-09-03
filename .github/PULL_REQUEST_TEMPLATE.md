## Summary

<!-- Explain what this PR changes and why. Link any relevant issues. -->

## Type of Change

- [ ] Bug fix
- [ ] New feature / adapter
- [ ] Benchmark / evaluation update
- [ ] Documentation / DX improvement

## Verification Checklist

- [ ] `npm run typecheck` passes
- [ ] `npm run build` passes
- [ ] `npm test` passes against real PostgreSQL (`harness_test`)
- [ ] Layer-0 purity verified (`npm run agent-core:test`) if `packages/agent-core` was touched
- [ ] Added or updated tests covering new behavior and edge cases
- [ ] No secrets, local paths, or `.data/` artifacts included
