import { immutable, requireRule } from './common.js';
export type PermissionMode = 'request_approval' | 'full_access';
export interface Policy { mode: PermissionMode | null; version: number; epoch: number; barrier: boolean; confirmed: boolean; fresh: boolean }
export interface Approval { id: string; decision: 'approved' | 'rejected' | 'revoked'; actorType: 'user' | 'member'; authorizedApprover: boolean; planDigest: string; policyVersion: number; expiresAt: number; actions: readonly string[]; targets: readonly string[] }
export interface AdmissionRequest { planDigest: string; policyVersion: number; globalEpoch: number; projectEpoch: number; action: string; target: string; inScope: boolean; withinBudget: boolean; platformAllowed: boolean; resourceLeaseValid: boolean; now: number }
export function effectiveMode(global: Policy, project: Policy): PermissionMode | 'permission_unconfigured' {
  return project.mode ?? global.mode ?? 'permission_unconfigured';
}
export function authorize(global: Policy, project: Policy, approval: Approval | null, r: AdmissionRequest): void {
  requireRule(!global.barrier && !project.barrier, 'revocation_barrier');
  requireRule(global.confirmed && project.confirmed && global.fresh && project.fresh, 'policy_unproven');
  requireRule(r.globalEpoch === global.epoch && r.projectEpoch === project.epoch, 'policy_epoch_stale');
  const mode = effectiveMode(global, project);
  requireRule(mode !== 'permission_unconfigured', 'permission_unconfigured');
  const version = project.mode === null ? global.version : project.version;
  requireRule(r.policyVersion === version, 'policy_version_stale');
  requireRule(r.inScope && r.withinBudget && r.platformAllowed && r.resourceLeaseValid, 'outside_authorized_scope');
  if (mode === 'request_approval') {
    requireRule(approval?.decision === 'approved' && approval.actorType === 'user' && approval.authorizedApprover, 'approval_required');
    requireRule(approval.planDigest === r.planDigest && approval.policyVersion === version && approval.expiresAt > r.now && approval.actions.includes(r.action) && approval.targets.includes(r.target), 'approval_scope_mismatch');
  }
}
export function revoke(policy: Policy): { policy: Policy; outbox: { kind: 'RevokePolicy'; epoch: number }; confirmedFrozen: true } {
  const next = immutable({ ...policy, epoch: policy.epoch + 1, barrier: true });
  return immutable({ policy: next, outbox: { kind: 'RevokePolicy', epoch: next.epoch }, confirmedFrozen: true });
}
export type ReclaimPhase = 'notified' | 'plan_proposed' | 'awaiting_approval' | 'approved' | 'saving' | 'verifying' | 'registering' | 'stopping' | 'confirming_stopped' | 'releasing' | 'reclaimed';
const phases: readonly ReclaimPhase[] = ['notified','plan_proposed','awaiting_approval','approved','saving','verifying','registering','stopping','confirming_stopped','releasing','reclaimed'];
export function advanceReclaim(phase: ReclaimPhase, evidence: { approved: boolean; saved: boolean; verified: boolean; registered: boolean; stopped: boolean; released: boolean }): ReclaimPhase {
  const index = phases.indexOf(phase), next = phases[index + 1];
  requireRule(next, 'reclaim_terminal');
  if (index >= 2) requireRule(evidence.approved, 'reclaim_approval_required');
  if (index >= 4) requireRule(evidence.saved, 'save_unconfirmed');
  if (index >= 5) requireRule(evidence.verified, 'checkpoint_unverified');
  if (index >= 6) requireRule(evidence.registered, 'registration_pending');
  if (index >= 8) requireRule(evidence.stopped, 'stop_unconfirmed');
  if (index >= 9) requireRule(evidence.released, 'release_unconfirmed');
  return next;
}
