export interface JobRecoveryInput {
  state: 'queued' | 'running' | 'succeeded' | 'stopped' | 'failed' | 'unknown';
  lease: 'valid' | 'invalid' | 'unknown'; operationsResolved: boolean; leaderContinue: boolean; authorized: boolean;
  checkpoint: { registered: boolean; verified: boolean; compatible: boolean; accessible: boolean } | null;
  explicitFromScratch: boolean; oldLeaseDispositionKnown: boolean; targetLeaseValid: boolean;
}
export type JobRecovery = { path: 'reattach' | 'finalize' | 'restart' | 'quarantine'; reason: string };
export function recoverJob(i: JobRecoveryInput): JobRecovery {
  if (!i.operationsResolved || i.state === 'unknown') return { path: 'quarantine', reason: 'external_outcome_unknown' };
  if (i.state === 'queued' || i.state === 'running') return i.lease === 'valid' ? { path: 'reattach', reason: 'reuse_original_job_and_lease' } : { path: 'quarantine', reason: 'running_job_lease_anomaly' };
  if (i.state === 'succeeded') return { path: 'finalize', reason: 'collect_existing_evidence_only' };
  const cp = i.checkpoint;
  if (!i.leaderContinue || !i.authorized || !i.oldLeaseDispositionKnown || !i.targetLeaseValid) return { path: 'quarantine', reason: 'restart_preconditions_missing' };
  if (cp && cp.registered && cp.verified && cp.compatible && cp.accessible || !cp && i.explicitFromScratch) return { path: 'restart', reason: cp ? 'use_fixed_verified_checkpoint' : 'explicit_authorized_rerun' };
  return { path: 'quarantine', reason: 'checkpoint_or_explicit_decision_required' };
}
