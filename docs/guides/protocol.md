# EvoCrew HTTP, SSE & Superagent Protocol Reference

This guide documents the public HTTP API, idempotent command model, persistent SSE event streams, Superagent Pi lane, and security boundaries implemented in `apps/api` and `apps/harness`.

---

## 1. Command & Idempotency Protocol

All state-mutating project operations enter through a durable command log:

```http
POST /v1/projects/{project_id}/commands
Authorization: Bearer <environment-token>
Idempotency-Key: <stable-client-key>
Content-Type: application/json

{"kind":"Message","payload":{"text":"Add verification checklist"},"expected_revision":2}
```

- Returns `202 Accepted` with `{command_id, status, status_url, events_url}` only after durable PostgreSQL persistence.
- Replaying the same `Idempotency-Key` with an identical payload returns the original command; reusing a key with a different payload digest returns `409 Conflict`.
- Command lifecycle statuses: `accepted`, `awaiting_pm`, `awaiting_approval`, `running`, `confirmed`, `rejected`, `conflict`, `outcome_unknown`.

---

## 2. Core Endpoints

### Projects & Run Projections

- `GET /v1/projects`, `GET /v1/projects/{id}` — Authorized read models with `source_revision`, `snapshot_at`, `source_observed_at`, `stale_reason`, and optional `plane_view`.
- `GET /v1/projects/{id}/run-summary` — Server-computed run projection (`lifecycle`, `phase`, `progress{done,accepted,total,percent,plan_revision}`, `active_attempts`, `pending_approvals`, `blocked`, `last_event_at`, `recent_events`, `leader`, `stale`, `delivery_ready`).
- `GET /v1/projects/{id}/workitems/{workitem_id}/run` — Per-workitem execution window grouped by attempt (`phase`, evidence, snapshot generation, `tool_calls`, `artifacts`, `blocked_reason`, `side_chat_enabled: true`).
- `GET /v1/projects/{id}/commands/{command_id}` — Command status lookup.
- `GET /v1/projects/{id}/events` — Durable project SSE stream supporting `Last-Event-ID` resumption (`409 cursor_expired` + `reload_snapshot` when cursor predates retention; `?once=1` for single-batch polling).
- `POST /v1/projects/{id}/side-chat` — Strictly read-only Q&A against the latest project snapshot; creates no commands, leases, mailbox items, or attempts.

### Conversations & Superagent Routing

- `POST /v1/conversations` — Create a personal conversation (`Idempotency-Key` required).
- `GET /v1/conversations?cursor=&limit=` — Paginated list of conversations owned by the caller (`limit` default 50, max 100).
- `GET /v1/conversations/{id}?limit=&before=` — Conversation metadata and ascending messages. Unauthorized/cross-actor lookups uniformly return `404 conversation_not_found`.
- `POST /v1/conversations/{id}/messages` — Idempotent message intake (`202` with `{command_id, status_url, message_id, seq}`); triggers asynchronous Superagent routing via persistent outbox.
- `GET /v1/conversations/{id}/messages?after=&limit=` — Incremental cursor pull by message `seq`.
- `GET /v1/conversations/{id}/events` — Durable conversation SSE stream backed by `conversation_events(tenant_id, conversation_id, seq, kind, data, created_at)` with `Last-Event-ID` resumption and 15s `:hb` heartbeats.
- `GET /v1/conversations/{id}/decisions?limit=`, `GET /v1/decisions/{id}`, `POST /v1/decisions/{id}/override` — Inspect and explicitly override Superagent routing decisions (`new_project`, `attach_to_existing`, `ask_user`).

#### Conversation Event Kinds

| `kind` | Payload (`data`) | Meaning |
| --- | --- | --- |
| `message.created` | `{message}` | User message, Superagent streaming placeholder (`status=streaming`), or fallback full reply |
| `message.delta` | `{message_id, delta}` | Throttled incremental text chunk (`>=120ms` or `>=24 chars`) |
| `decision.recorded` | `{decision_id, decision, intent, status, project_id, team_id, rationale, requires_user_confirm, engine, fallback_reason}` | Persisted routing decision |
| `message.completed` | `{message, decision_id, fallback_reason}` | Terminal stream signal (`status=complete`) |

### Governance, Approvals & PM Links

- `POST /v1/projects/{id}/approvals` — Submit structured approval against current plan digest, policy version, actions, targets, and expiry.
- `POST /v1/projects/{id}/revoke` — Persists an emergency revoke barrier in a short transaction before returning `frozen + barrier_id/epoch`.
- `POST /v1/policies/{scope}` — Configure permission mode or inheritance; lifting an emergency barrier requires `lift_barrier: true` and matching `expected_epoch`.
- `GET /v1/pm/links?plane_project_id=<id>` & `GET /v1/pm/links/{project_id}` — Tenant-isolated PM project resolution.
- `POST /v1/webhooks/pm/{source}` — Raw-body HMAC-SHA256 verification (`timestamp + '.' + rawBody`, 5-minute window) with durable inbox persistence before ACK.

---

## 3. Superagent Pi Lane

By default `SUPERAGENT_ENGINE=rules` performs deterministic local routing with zero LLM calls. Setting `SUPERAGENT_ENGINE=pi` launches an isolated Pi session per message with host-validated structured tools (`list_projects`, `list_teams`, `propose_decision`, `ask_user`):

| Variable | Default / Fallback | Notes |
| --- | --- | --- |
| `SUPERAGENT_ENGINE` | `rules` | `rules` or `pi` (invalid values fail fast on boot) |
| `SUPERAGENT_MODEL_PROVIDER` / `SUPERAGENT_MODEL_ID` | Falls back to `PI_MODEL_PROVIDER` / `PI_MODEL_ID` | Falls back to `rules` with `fallback_reason=superagent_model_unconfigured` if unset |
| `SUPERAGENT_TIMEOUT_MS` | `60000` | Per-session timeout (`1..600000`); falls back to `rules` on timeout |
| `PI_MODELS_PATH` / `PI_AUTH_PATH` | `$HOME/.pi/agent/models.json` / `auth.json` | Passed directly to Pi `ModelRuntime`; personal skills/extensions/prompts are disabled |
| `SUPERAGENT_WORKSPACE_ROOT` | `.data/superagent-workspaces` | Per-conversation isolated workspace directory |

Host invariants:
1. Memory-only `SessionManager`, memory settings, empty resource loader, and strict tool allowlist (no filesystem/shell tools).
2. Cross-tenant or missing `project_id` / `team_id` proposals are downgraded to `ask_user` with `decisions.application_error`.
3. At most one decision tool call takes effect per turn; duplicates are ignored.

---

## 4. Progress Projection & Redacted Public Events

- **Progress calculation**: Denominator is the active `plan_revision` deliverable work items (excluding cancelled and reserved leader items); numerator is `done && accepted`. Percentage is floored (`percent=null` when no plan exists; never estimated from runtime or tokens).
- **`delivery_ready`**: `true` only when every planned deliverable is accepted, required artifacts/evidence are verified, no writable attempts remain, no external resources are unreleased, and no unverified side effects exist.
- **Public event redaction (`packages/domain/src/public.ts`)**: Public SSE streams emit only allowlisted metadata (`run.phase_changed`, `tool.started`, `tool.finished`, `operation.observed`, `run.blocked`, `artifact.registered`, `decision.recorded`). Full prompts, model reasoning traces, secrets (`sk-*`, `ghp_*`, `AKIA*`), and local usernames in paths are stripped before broadcast.
