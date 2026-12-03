import { agentIdentity, type AgentIdentity } from '@harness/role-extensions';
import type { ContextManifest } from '@harness/contracts';
import type { RoleKind } from './role-host.js';

/**
 * ContextManifest → routing identity.
 *
 * Pure on purpose: the router must never read process-wide state, because one
 * worker process may host several agents at once.
 */
export function workerIdentity(manifest: ContextManifest, role: RoleKind): AgentIdentity {
  return agentIdentity({
    role,
    tenant: manifest.tenant_id,
    instance_id: manifest.member_id,
    project_id: manifest.project_id,
    attempt_id: manifest.attempt_id,
    fence: {
      binding_id: manifest.binding_id,
      binding_generation: manifest.binding_generation,
      leader_epoch: String(manifest.leader_epoch),
      attempt_epoch: String(manifest.attempt_epoch),
    },
  });
}