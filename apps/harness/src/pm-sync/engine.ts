import type { PlaneNativeClient, PlaneNativeResult, PlaneObject } from '@harness/adapters';
import { reconcileObservation } from './reconcile.js';
import type { PlaneDisposition, PlaneObservation, PlaneReconcileOutcome, PlaneSyncTarget, PlaneSyncTrigger } from './types.js';
import { targetObject } from './types.js';
import type { PlaneSyncStore } from './store.js';

/** The read surface pm-sync needs; `PlaneNativeClient` satisfies it structurally. */
export type PlaneSyncSource = Pick<PlaneNativeClient, 'getProject' | 'getIssue' | 'listComments'>;

export interface PlaneAppliedChange extends PlaneReconcileOutcome { inserted: boolean; delivered: boolean }

export interface PlanePreWriteInput { target: PlaneSyncTarget; fields: Record<string, unknown>; request_key: string }
export interface PlanePreWriteResult {
 allowed: boolean;
 change_id: string | null;
 disposition: PlaneDisposition | null;
 reason: string;
 fields: string[];
 http_status: number | null;
}

const iso = (): string => new Date().toISOString();

/** Native result → neutral observation. 403/401 is treated as revoked access, 404 as deletion. */
export function observationOf(result: PlaneNativeResult<PlaneObject>, object: 'project' | 'issue', observedAt = iso()): PlaneObservation {
 if (result.status === 'confirmed') return { status: 'present', object, observed_at: observedAt, remote: result.value, remote_revision: typeof result.value.updated_at === 'string' ? result.value.updated_at : null, reason: null, http_status: result.http_status };
 if (result.status === 'capability_unavailable') return { status: 'deleted', object, observed_at: observedAt, remote: null, remote_revision: null, reason: 'plane_object_deleted', http_status: result.http_status };
 if (result.reason === 'permission_denied' || result.reason === 'authentication_failed') return { status: 'permission_revoked', object, observed_at: observedAt, remote: null, remote_revision: null, reason: result.reason, http_status: result.http_status };
 return { status: 'unavailable', object, observed_at: observedAt, remote: null, remote_revision: null, reason: result.reason, http_status: result.http_status };
}

export class PlaneSyncEngine {
 constructor(readonly source: PlaneSyncSource, readonly store: PlaneSyncStore, readonly clock: () => string = iso) {}

 /** Reads every object a target maps to; comments are only read outside the pre-write hot path. */
 async observations(target: PlaneSyncTarget, trigger: PlaneSyncTrigger): Promise<PlaneObservation[]> {
  const object = targetObject(target), observedAt = this.clock();
  const read = object === 'project' ? await this.source.getProject(target.planeProjectId) : await this.source.getIssue(target.planeProjectId, target.planeIssueId ?? '');
  const head = observationOf(read, object, observedAt);
  if (object !== 'issue' || head.status !== 'present' || trigger === 'pre_write' || !target.planeIssueId) return [head];
  const comments = await this.source.listComments(target.planeProjectId, target.planeIssueId);
  if (comments.status !== 'confirmed') return [head, { status: 'unavailable', object: 'issue', observed_at: observedAt, remote: null, remote_revision: null, reason: comments.reason, http_status: comments.http_status }];
  const mirror = await this.store.snapshot(target), seen = new Set(mirror?.seen_comments ?? []);
  const commentObservations = comments.value.filter(comment => !seen.has(comment.id)).map(comment => ({
   status: 'comment' as const, object: 'issue' as const, observed_at: observedAt, remote: comment, remote_revision: null, reason: null, http_status: comments.http_status,
  }));
  return [head, ...commentObservations];
 }

 async apply(target: PlaneSyncTarget, observation: PlaneObservation, trigger: PlaneSyncTrigger, options: { writeFields?: readonly string[] } = {}): Promise<PlaneAppliedChange> {
  const mirror = await this.store.snapshot(target);
  const outcome = reconcileObservation({ target, trigger, observation, mirror, ...(options.writeFields ? { writeFields: options.writeFields } : {}) });
  const written = await this.store.ingest(outcome);
  return { ...outcome, ...written };
 }

 async reconcileTarget(target: PlaneSyncTarget, trigger: PlaneSyncTrigger): Promise<PlaneAppliedChange[]> {
  const applied: PlaneAppliedChange[] = [];
  const observations = await this.observations(target, trigger);
  for (const observation of observations) applied.push(await this.apply(target, observation, trigger));
  return applied;
 }

 /**
   * Pre-write reconciliation (WBS-5.6 trigger 4): read the remote object first, classify it, and
   * refuse the write when a human edit, deletion, revocation or unreadable state makes the local
   * baseline unsafe. A refusal is recorded as a durable `plane_write_blocked` event.
   */
 async preWrite(input: PlanePreWriteInput): Promise<PlanePreWriteResult> {
  const writeFields = Object.keys(input.fields);
  const observations = await this.observations(input.target, 'pre_write');
  let primary: PlaneAppliedChange | null = null, blocked = false, reason = 'plane_external_change_none';
  for (const observation of observations) {
   const applied = await this.apply(input.target, observation, 'pre_write', { writeFields });
   primary ??= applied;
   const unsafe = applied.disposition === 'escalate_to_leader' || applied.disposition === 'mark_unavailable' || observation.status === 'unavailable' || applied.reason === 'plane_stale_observation_rejected';
   if (!unsafe) continue;
   blocked = true;
   reason = observation.status === 'unavailable' ? 'plane_pre_write_unverified' : applied.reason;
   await this.store.recordWriteConflict(applied, writeFields);
  }
  return {
   allowed: !blocked,
   change_id: primary?.record.id ?? null,
   disposition: primary?.disposition ?? null,
   reason,
   fields: primary?.record.fields ?? [],
   http_status: primary?.record.http_status ?? null,
  };
 }
}