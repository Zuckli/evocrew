import { immutable, requireRule } from './common.js';
export type EffectState = 'planned' | 'admitted' | 'possibly_dispatched' | 'confirmed' | 'rejected' | 'cancelled' | 'quarantined';
export interface LogicalEffect { readonly id: string; readonly tenantId: string; readonly executionIntentId: string; readonly stepId: string; readonly actionGeneration: number; readonly payloadDigest: string; readonly target: string; readonly state: EffectState; readonly receipt: unknown; readonly predecessor: string | null }
export function effectSlot(e: Pick<LogicalEffect, 'tenantId' | 'executionIntentId' | 'stepId' | 'actionGeneration'>): string { return JSON.stringify([e.tenantId,e.executionIntentId,e.stepId,e.actionGeneration]); }
export function proposeEffect(effect: LogicalEffect, digest: string): { disposition: 'admit' | 'existing' | 'reconcile' | 'denied'; receipt: unknown } {
  requireRule(effect.payloadDigest === digest, 'effect_payload_conflict');
  return { disposition: effect.state === 'planned' ? 'admit' : effect.state === 'confirmed' ? 'existing' : ['admitted','possibly_dispatched','quarantined'].includes(effect.state) ? 'reconcile' : 'denied', receipt: effect.receipt };
}
export function nextEffect(previous: LogicalEffect, next: LogicalEffect, evidence: { explicitNewAction: boolean; pmConfirmed: boolean; authorized: boolean }): LogicalEffect {
  requireRule(evidence.explicitNewAction && evidence.pmConfirmed && evidence.authorized, 'new_generation_not_approved');
  requireRule(['confirmed','rejected','cancelled'].includes(previous.state), 'predecessor_unresolved');
  requireRule(previous.tenantId === next.tenantId && previous.executionIntentId === next.executionIntentId && previous.stepId === next.stepId && next.actionGeneration === previous.actionGeneration + 1 && next.predecessor === previous.id, 'effect_generation_invalid');
  return immutable({ ...next });
}
export type UnknownEvidence =
 | { kind: 'not_found' | 'sender_dead' | 'credential_revoked' | 'lease_expired' }
 | { kind: 'atomic_idempotency'; verified: boolean; sameKey: boolean; samePayload: boolean; scopeMatches: boolean; retainedUntil: number }
 | { kind: 'terminal_rejection' | 'tombstone'; authoritative: boolean; rejectsLateRequests: boolean; reference: string }
 | { kind: 'external_fence'; authoritativeNotAccepted: boolean; allOldRequestsRejected: boolean; reference: string };
export function resolveUnknown(e: UnknownEvidence, now: number, currentlyAuthorized: boolean): 'retry_same_key' | 'terminal_not_accepted' | 'quarantine' {
  if (e.kind === 'atomic_idempotency' && e.verified && e.sameKey && e.samePayload && e.scopeMatches && e.retainedUntil > now && currentlyAuthorized) return 'retry_same_key';
  if ((e.kind === 'terminal_rejection' || e.kind === 'tombstone') && e.authoritative && e.rejectsLateRequests && !!e.reference) return 'terminal_not_accepted';
  if (e.kind === 'external_fence' && e.authoritativeNotAccepted && e.allOldRequestsRejected && !!e.reference) return 'terminal_not_accepted';
  return 'quarantine';
}
