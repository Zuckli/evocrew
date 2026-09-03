# Live Models, Command Job Runners & Deployment Guide

This guide covers running EvoCrew with live LLM providers, configuring custom command/SSH job runners (Slurm, Docker, bare SSH), integrating Plane CE, and deploying with Docker or Kubernetes.

---

## 1. Live Model Testing (`demo:real`)

`npm run demo:real` runs a single-host live-model environment against your configured Pi provider while keeping project tracking in local fixture mode:

1. Start local PostgreSQL 17 (`npm run db:up`) and ensure Node `>= 24`.
2. Configure your model provider & credentials in `~/.pi/agent/models.json` and `~/.pi/agent/auth.json` (or override via `PI_MODELS_PATH` / `PI_AUTH_PATH`). Secrets stay outside the repository, command templates, and snapshots.
3. Optional: provide a JSON-protocol wrapper script for external job submission, or set `JOB_DRY_RUN=1` to preview redacted commands without spawning job subprocesses.

```bash
npm ci
npm run build
npm run db:up

export DATABASE_URL='postgres://postgres@127.0.0.1:55491/harness_dev'
export PI_MODEL_PROVIDER='litellm'
export PI_MODEL_ID='deepseek-v4.1-flash'
export JOB_RUNNER='local'
export JOB_DRY_RUN=1
export JOB_SUBMIT_CMD='/path/to/harness-job submit {payload_json}'
export JOB_STATUS_CMD='/path/to/harness-job status {payload_json} {job_id}'
export JOB_STOP_CMD='/path/to/harness-job stop {payload_json} {job_id}'
export JOB_CHECKPOINT_CMD='/path/to/harness-job checkpoints {payload_json} {job_id}'
export JOB_ALLOWED_PROJECT_IDS='demo-project'
export JOB_ALLOWED_TARGETS='platform-a'
export JOB_ALLOWED_LEASE_IDS='test-lease-1'
export JOB_TRUST_LOCAL_LEASE_ATTESTATION=1
export JOB_MAX_ACTIVE=1

npm run demo:real
```

Default URL: `http://127.0.0.1:4110` (demo token `demo-user-token`). Isolated schema defaults to `harness_real_demo` and data to `.data/real-demo`.

For a quick live-model smoke check without external job scripts:

```bash
PI_MODEL_PROVIDER=litellm PI_MODEL_ID=deepseek-v4.1-flash npm run smoke:real-model
PI_ENGINE=pi PI_MODEL_PROVIDER=litellm PI_MODEL_ID=deepseek-v4.1-flash npm run smoke:self-evolution
PI_ENGINE=pi PI_MODEL_PROVIDER=litellm PI_MODEL_ID=deepseek-v4.1-flash npm run smoke:team-dream
```

---

## 2. Command Job Wrapper Protocol

Operators supply four allowlisted command templates (`JOB_SUBMIT_CMD`, `JOB_STATUS_CMD`, `JOB_STOP_CMD`, `JOB_CHECKPOINT_CMD`) using only unquoted placeholders: `{payload_json}`, `{job_id}`, `{request_key}`, `{spec_digest}`, `{lease_id}`, `{tenant}`. Newlines, backticks, `$()`, and heredocs are rejected.

- **Output contract**: Single JSON object on stdout, max 64 KiB total output (`JOB_MAX_OUTPUT_BYTES`), default timeout 30s (max 120s via `JOB_TIMEOUT_MS`).
- **`submit` / `status` response**:
  ```json
  {"job_id":"job-123","request_key":"<orig>","lease_id":"test-lease-1","state":"running","lease_state":"valid"}
  ```
  Valid `state`: `queued | running | succeeded | failed | stopped | unknown`. Valid `lease_state`: `valid | invalid | unknown`.
- **`stop` response**: `{"ok":true}` (acknowledgment only; EvoCrew always re-verifies terminal state via `status`).
- **`checkpoints` response**: `{"checkpoints":[{"id":"ckpt-1","path":"/path/to/ckpt","step":100}]}`.
- **SSH mode (`JOB_RUNNER=ssh`)**: Requires `JOB_SSH_HOST`, `JOB_SSH_USER`, `JOB_SSH_KEY_PATH` (absolute path), optional `JOB_SSH_PORT` (default 22). Runs with `BatchMode=yes`, strict host-key verification, and `/dev/null` user SSH config.
- **Unknown-outcome safety**: Lost responses or timeouts transition to `unknown` and **never blindly re-submit**; reconciliation queries by `request_key` first.

See [`jobs.md`](./jobs.md) for the complete job state machine and Slurm adapter contract.

---

## 3. Optional Plane CE Integration

EvoCrew can mirror projects, work items, execution evidence, and delivery records into a self-hosted Plane instance over its public HTTP API while keeping authoritative plan digests, approvals, policies, and leases in PostgreSQL.

> **Licensing boundary**: EvoCrew contains **zero Plane source code**. All integration occurs strictly over documented HTTP/REST boundaries.

```bash
export PLANE_BASE_URL='http://127.0.0.1:8000'
export PLANE_WORKSPACE_SLUG='my-workspace'
export PLANE_API_KEY='<your-plane-pat>'

npm run plane:probe
npm run plane:e2e
```

For capability probing, write-through semantics, and BFF session exchange details, see [`plane-capability.md`](./plane-capability.md), [`plane-sync.md`](./plane-sync.md), and [`bff.md`](./bff.md).

---

## 4. Single-Host Multi-Process Stack & Containers

### Single-Host Stack (Verified 2×2 Invariants)

```bash
# 1 API + 2 Harness + 2 Workers sharing PostgreSQL
npm run stack -- --harness 2 --workers 2

# Automated 2×2 multi-process invariant verification (~40s)
npm run check:stack
```

See [`single-host.md`](./single-host.md) and [`multipod.md`](./multipod.md) for concurrency budgets and recovery guarantees.

### Docker Compose & Kubernetes

```bash
# Fixture demo stack (PostgreSQL 17 + Harness + API/Web + Worker)
docker compose up --build

# Validate Kubernetes Kustomize manifests (read-only local render)
node scripts/check-manifests.mjs
kubectl kustomize deploy/k8s
```

> **Production caveat**: The included `deploy/k8s` manifests demonstrate fixture-mode single-replica Harness with non-root containers, read-only root filesystems, and NetworkPolicies. Multi-pod production deployments require shared external PM/object/job adapters, TLS termination, external secrets management, and workload identity.
