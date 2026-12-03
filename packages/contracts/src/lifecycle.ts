import { z } from 'zod';

/**
 * C-BASE · 生命周期状态机（CONTRACTS.md §8）。
 *
 * 本模块只冻结状态枚举与允许转换表；守卫条件由 domain（WBS-1.4）与各 owner 实现。
 * 终态与失败理由保留审计；外部观测不得用"期望状态"覆盖。
 */
export const projectStateSchema = z.enum([
  'draft',
  'active',
  'paused',
  'awaiting_user_review',
  'accepted',
  'rejected',
  'archived',
  'cancelled',
]);
export type ProjectState = z.infer<typeof projectStateSchema>;

export const workItemStateSchema = z.enum([
  'proposed',
  'ready',
  'in_progress',
  'awaiting_leader_review',
  'done',
  'blocked',
  'paused',
  'failed',
  'cancelled',
  /** Dropped by a newer plan revision: kept for audit, never dispatched, never counted as open. */
  'superseded',
]);
export type WorkItemState = z.infer<typeof workItemStateSchema>;

export const attemptPhaseSchema = z.enum([
  'created',
  'recovering',
  'running',
  'waiting_external',
  'succeeded',
  'failed',
  'cancelled',
  'unknown',
]);
export type AttemptPhase = z.infer<typeof attemptPhaseSchema>;

export const bindingStateSchema = z.enum(['reserved', 'active', 'quiescing', 'released']);
export type BindingState = z.infer<typeof bindingStateSchema>;

export const leaderLaneSlotSchema = z.enum(['decision', 'direct_execution']);
export type LeaderLaneSlot = z.infer<typeof leaderLaneSlotSchema>;

export const decisionStateSchema = z.enum([
  'proposed',
  'awaiting_user_confirm',
  'applying',
  'applied',
  'rejected',
  'overridden',
  'superseded',
  'outcome_unknown',
]);
export type DecisionState = z.infer<typeof decisionStateSchema>;

export const commandStatusSchema = z.enum([
  'accepted',
  'awaiting_pm',
  'awaiting_approval',
  'running',
  'confirmed',
  'rejected',
  'conflict',
  'outcome_unknown',
]);
export type CommandStatus = z.infer<typeof commandStatusSchema>;

export const approvalRequestStateSchema = z.enum(['pending', 'approved', 'rejected', 'expired', 'superseded', 'revoked']);
export type ApprovalRequestState = z.infer<typeof approvalRequestStateSchema>;

export const approvalStateSchema = z.enum(['approved', 'rejected', 'revoked', 'expired', 'superseded']);
export type ApprovalState = z.infer<typeof approvalStateSchema>;

export const effectStateSchema = z.enum([
  'planned',
  'admitted',
  'possibly_dispatched',
  'confirmed',
  'rejected',
  'cancelled',
  'quarantined',
]);
export type EffectState = z.infer<typeof effectStateSchema>;

export const operationStateSchema = z.enum(['dispatch_committed', 'confirmed', 'rejected', 'outcome_unknown']);
export type OperationState = z.infer<typeof operationStateSchema>;

export const jobDesiredStateSchema = z.enum(['running', 'stopped']);
export type JobDesiredState = z.infer<typeof jobDesiredStateSchema>;

export const jobObservedStateSchema = z.enum([
  'not_submitted',
  'queued',
  'running',
  'succeeded',
  'failed',
  'stopped',
  'unknown',
]);
export type JobObservedState = z.infer<typeof jobObservedStateSchema>;

export const resourceLeaseStateSchema = z.enum([
  'requested',
  'active',
  'release_pending',
  'released',
  'expired',
  'revoked',
  'unknown',
]);
export type ResourceLeaseState = z.infer<typeof resourceLeaseStateSchema>;

export const recoveryStateSchema = z.enum([
  'planned',
  'authorized',
  'reconciling',
  'reattached',
  'finalized',
  'restarted',
  'quarantined',
]);
export type RecoveryState = z.infer<typeof recoveryStateSchema>;

export const recoveryModeSchema = z.enum(['reattach', 'finalize', 'restart', 'quarantine']);
export type RecoveryMode = z.infer<typeof recoveryModeSchema>;

export const reclaimPhaseSchema = z.enum([
  'notified',
  'plan_proposed',
  'awaiting_approval',
  'approved',
  'saving',
  'verifying',
  'registering',
  'stopping',
  'confirming_stopped',
  'releasing',
  'reclaimed',
]);
export type ReclaimPhase = z.infer<typeof reclaimPhaseSchema>;

export const assetTransferStateSchema = z.enum([
  'uploading',
  'uploaded_unverified',
  'verified',
  'registration_pending',
  'registered',
  'quarantined',
  'archived',
  'tombstoned',
]);
export type AssetTransferState = z.infer<typeof assetTransferStateSchema>;

export const memoryValidationSchema = z.enum(['observed', 'candidate', 'validated', 'deprecated', 'retracted']);
export type MemoryValidation = z.infer<typeof memoryValidationSchema>;

export const memberLifecycleSchema = z.enum(['active', 'suspended', 'retired']);
export type MemberLifecycle = z.infer<typeof memberLifecycleSchema>;

/** 允许转换表；空数组表示终态（审计仍保留）。 */
export const projectTransitions: Readonly<Record<ProjectState, readonly ProjectState[]>> = {
  draft: ['active', 'cancelled'],
  active: ['paused', 'awaiting_user_review', 'cancelled'],
  paused: ['active', 'cancelled'],
  awaiting_user_review: ['accepted', 'active', 'cancelled'],
  accepted: ['archived', 'active'],
  rejected: ['active'],
  archived: ['active'],
  cancelled: [],
};

export const workItemTransitions: Readonly<Record<WorkItemState, readonly WorkItemState[]>> = {
  proposed: ['ready', 'blocked', 'paused', 'cancelled'],
  ready: ['in_progress', 'blocked', 'paused', 'cancelled'],
  in_progress: ['awaiting_leader_review', 'blocked', 'paused', 'failed', 'cancelled'],
  awaiting_leader_review: ['done', 'in_progress', 'blocked', 'paused', 'failed', 'cancelled'],
  done: ['in_progress'],
  blocked: ['ready', 'paused', 'failed', 'cancelled'],
  paused: ['ready', 'in_progress', 'cancelled'],
  failed: ['ready', 'cancelled'],
  cancelled: [],
  superseded: [],
};

export const attemptTransitions: Readonly<Record<AttemptPhase, readonly AttemptPhase[]>> = {
  created: ['recovering', 'running', 'cancelled'],
  recovering: ['running', 'failed', 'cancelled', 'unknown'],
  running: ['waiting_external', 'succeeded', 'failed', 'cancelled', 'unknown'],
  waiting_external: ['running', 'succeeded', 'failed', 'cancelled', 'unknown'],
  succeeded: [],
  failed: [],
  cancelled: [],
  unknown: ['succeeded', 'failed', 'cancelled'],
};

export const bindingTransitions: Readonly<Record<BindingState, readonly BindingState[]>> = {
  reserved: ['active', 'released'],
  active: ['quiescing', 'released'],
  quiescing: ['active', 'released'],
  released: [],
};

export const decisionTransitions: Readonly<Record<DecisionState, readonly DecisionState[]>> = {
  proposed: ['awaiting_user_confirm', 'applying', 'rejected', 'superseded'],
  awaiting_user_confirm: ['applying', 'rejected', 'overridden', 'superseded'],
  applying: ['applied', 'outcome_unknown', 'rejected', 'overridden', 'superseded'],
  applied: ['overridden'],
  rejected: [],
  overridden: [],
  superseded: [],
  outcome_unknown: ['applied', 'rejected', 'overridden', 'superseded'],
};

export const commandTransitions: Readonly<Record<CommandStatus, readonly CommandStatus[]>> = {
  accepted: ['awaiting_pm', 'awaiting_approval', 'running', 'rejected', 'conflict'],
  awaiting_pm: ['awaiting_approval', 'running', 'confirmed', 'rejected', 'conflict', 'outcome_unknown'],
  awaiting_approval: ['running', 'rejected', 'conflict'],
  running: ['confirmed', 'rejected', 'conflict', 'outcome_unknown', 'awaiting_pm', 'awaiting_approval'],
  confirmed: [],
  rejected: [],
  conflict: [],
  outcome_unknown: ['confirmed', 'rejected', 'conflict'],
};

export const approvalRequestTransitions: Readonly<Record<ApprovalRequestState, readonly ApprovalRequestState[]>> = {
  pending: ['approved', 'rejected', 'expired', 'superseded', 'revoked'],
  approved: ['revoked', 'superseded'],
  rejected: [],
  expired: [],
  superseded: [],
  revoked: [],
};

export const effectTransitions: Readonly<Record<EffectState, readonly EffectState[]>> = {
  planned: ['admitted', 'rejected', 'cancelled'],
  admitted: ['possibly_dispatched', 'confirmed', 'rejected', 'cancelled', 'quarantined'],
  possibly_dispatched: ['confirmed', 'rejected', 'quarantined'],
  confirmed: [],
  rejected: [],
  cancelled: [],
  quarantined: ['confirmed', 'rejected'],
};

export const operationTransitions: Readonly<Record<OperationState, readonly OperationState[]>> = {
  dispatch_committed: ['confirmed', 'rejected', 'outcome_unknown'],
  confirmed: [],
  rejected: [],
  outcome_unknown: ['confirmed', 'rejected'],
};

export const resourceLeaseTransitions: Readonly<Record<ResourceLeaseState, readonly ResourceLeaseState[]>> = {
  requested: ['active', 'expired', 'revoked', 'unknown'],
  active: ['release_pending', 'expired', 'revoked', 'unknown'],
  release_pending: ['released', 'expired', 'revoked', 'unknown'],
  released: [],
  expired: [],
  revoked: [],
  unknown: ['released', 'active', 'revoked', 'expired'],
};

export const recoveryTransitions: Readonly<Record<RecoveryState, readonly RecoveryState[]>> = {
  planned: ['authorized', 'quarantined'],
  authorized: ['reconciling', 'quarantined'],
  reconciling: ['reattached', 'finalized', 'restarted', 'quarantined'],
  reattached: [],
  finalized: [],
  restarted: [],
  quarantined: [],
};

/** 只做表驱动校验；不代替各 owner 的守卫（授权/证据/epoch）。 */
export function canTransition<S extends string>(
  transitions: Readonly<Record<S, readonly S[]>>,
  from: S,
  to: S,
): boolean {
  return from === to || (transitions[from] ?? []).includes(to);
}