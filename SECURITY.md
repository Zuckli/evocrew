# Security Policy

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Use GitHub's private vulnerability reporting feature (**Security → Advisories → Report a vulnerability**) on [`Zuckli/evocrew`](https://github.com/Zuckli/evocrew/security/advisories). Include:

- A clear description of the vulnerability and affected files or endpoints
- Minimal reproduction steps or proof-of-concept
- Potential impact (credential exposure, cross-tenant bypass, sandbox escape, command injection, etc.)

Reports are acknowledged within 72 hours, with fixes coordinated before public disclosure.

---

## Security Model & Boundaries

EvoCrew orchestrates autonomous LLM agents with tool access. Understanding what EvoCrew enforces—and what remains the operator's responsibility—is critical before deploying beyond localhost.

### What EvoCrew Enforces in Code

1. **No implicit execution authority**: Global default permission policy is `permission_unconfigured`. Emergency revoke barriers persist in PostgreSQL before returning `frozen` and cannot be bypassed by stale grants.
2. **Host-issued logical Action Slots**: Models cannot synthesize arbitrary executable side effects. `propose_operation` targets host-issued slots deduplicated by `(tenant, execution_intent, step, action_generation)`.
3. **Process & credential separation**: `apps/worker` never receives `DATABASE_URL`; model credentials (`PI_MODELS_PATH` / `PI_AUTH_PATH`) are resolved by Pi `ModelRuntime` and are never embedded in manifests, prompts, or snapshots.
4. **Public stream redaction (`packages/domain/src/public.ts`)**: Public SSE events strip API keys (`sk-*`, `ghp_*`, `AKIA*`), full prompts, reasoning traces, and local usernames in file paths.
5. **Skill & memory content scanning (`scanHermesContent`)**: Blocks zero-width Unicode injection, literal credential patterns, SSH backdoors, and prompt-jailbreak payloads from entering persisted `SKILL.md` records.
6. **Command template guards**: External job runners reject newlines, backticks, `$()`, and heredocs; only unquoted allowlisted placeholders are permitted.

### What EvoCrew Does NOT Provide Out of the Box

- **Not an OS / kernel sandbox**: Pi SDK extensions and CoW VFS directories are **not** a hostile multi-tenant security boundary. For untrusted workloads or production clusters, isolate worker execution in dedicated containers, microVMs, or hardened Kubernetes pods (non-root, read-only rootfs, dropped capabilities, strict egress `NetworkPolicy`).
- **Demo tokens are NOT production auth**: `demo-user-token` and `.env.example` values are strictly for loopback development. Production deployments must inject a real identity/OAuth/BFF authenticator and terminate TLS at a gateway.
- **Loopback default**: Services bind to `127.0.0.1` by default. Setting `HOST=0.0.0.0` inside containers should still be fronted by authenticated TLS ingress.
