import { digest } from '@harness/domain';
import { compareFieldDigests, planeFieldDigests, planeObservedFields } from '@harness/adapters';
import type { PlaneObjectKind, PlaneFieldChange, PlaneMirrorSnapshot, PlaneObservation, PlaneReconcileOutcome, PlaneSyncTarget, PlaneSyncTrigger } from './types.js';
import { changeId, isPlanAffecting, staleObservation, targetObject } from './types.js';

export interface ReconcileInput {
 target: PlaneSyncTarget;
 trigger: PlaneSyncTrigger;
 observation: PlaneObservation;
 mirror: PlaneMirrorSnapshot | null;
 /** Fields the caller is about to write (pre-write trigger only). */
 writeFields?: readonly string[];
}

const valuesOf = (object: PlaneObjectKind, remote: Record<string, unknown>): Record<string, unknown> =>
 Object.fromEntries(planeObservedFields(object).map(field => [field, remote[field] ?? null]));

const expected = (object: PlaneObjectKind, fields: Record<string, string>) => ({ kind: object, fields, digest: digest(fields) });

function record(input: ReconcileInput, fields: string[], changes: PlaneFieldChange[], kind: PlaneReconcileOutcome['record']['kind'], reason: string | null): PlaneReconcileOutcome['record'] {
 const { target, observation, trigger } = input;
 const object = targetObject(target);
 return {
  id: changeId({ target, object, object_id: observation.remote?.id ?? null, kind, fields, changes, remote_revision: observation.remote_revision, http_status: observation.http_status }),
  tenant: target.tenant,
  projectId: target.projectId,
  workitemId: target.workitemId,
  plane_project_id: target.planeProjectId,
  plane_issue_id: target.planeIssueId,
  object,
  kind,
  fields,
  changes,
  observed_at: observation.observed_at,
  remote_revision: observation.remote_revision,
  trigger,
  reason,
  http_status: observation.http_status,
 };
}

const outcome = (entry: PlaneReconcileOutcome['record'], disposition: PlaneReconcileOutcome['disposition'], reason: string, wake_leader: boolean, recordable: boolean, patch: PlaneReconcileOutcome['patch'] = {}): PlaneReconcileOutcome =>
 ({ record: entry, disposition, reason, wake_leader, recordable, patch });

/** Availability loss is terminal for this mirror until a later read proves recovery. Never throws. */
function unavailable(input: ReconcileInput, kind: 'deleted' | 'permission_revoked' | 'unavailable', reason: string): PlaneReconcileOutcome {
 const { target, observation } = input;
 const entry = record(input, [], [], kind, reason);
 if (kind === 'unavailable') return outcome(entry, 'repair_mirror', reason, false, true);
 const patch: PlaneReconcileOutcome['patch'] = { available: false };
 if (observation.remote_revision) patch.remote_revision = observation.remote_revision;
 return outcome(entry, 'mark_unavailable', reason, true, true, patch);
}

/**
 * Pure classification of one remote observation against the local mirror.
 *
 * The harness plan is the authority. A plan-affecting external edit is therefore never copied over
 * the local mirror baseline as if it were the harness's own write: it is escalated to the Leader,
 * while the mirror records only the observed revision so the same fact is not re-delivered.
 */
export function reconcileObservation(input: ReconcileInput): PlaneReconcileOutcome {
 const { target, observation, mirror } = input;
 const object = targetObject(target);

 if (observation.status === 'comment') {
  const html = typeof observation.remote?.comment_html === 'string' ? observation.remote.comment_html : '';
  const changes: PlaneFieldChange[] = [{ field: 'comment_html', before_digest: digest(null), after_digest: digest(html), before: null, after: html }];
  const entry = record(input, ['comment_html'], changes, 'comment', 'plane_comment_observed');
  const seen = new Set(mirror?.seen_comments ?? []);
  if (observation.remote) seen.add(observation.remote.id);
  return outcome(entry, 'accept_external', 'plane_comment_observed', false, true, { seen_comments: [...seen].sort() });
 }

 if (observation.status === 'deleted') return unavailable(input, 'deleted', 'plane_object_deleted');
 if (observation.status === 'permission_revoked') return unavailable(input, 'permission_revoked', 'plane_permission_revoked');
 if (observation.status === 'unavailable') return unavailable(input, 'unavailable', observation.reason ?? 'plane_observation_unavailable');
 if (!observation.remote) return unavailable(input, 'unavailable', 'plane_object_missing');

 const remote = observation.remote;
 const observed = planeFieldDigests(object, remote);
 const observedValues = valuesOf(object, remote);
 const baselineMissing = !mirror || (mirror.observed_at === null && Object.keys(mirror.fields).length === 0);

 if (baselineMissing) {
  // Establishing the first baseline is not a change fact: no inbox row and no Leader wake.
  const entry = record(input, [], [], 'external_edit', 'plane_baseline_established');
  return outcome(entry, 'repair_mirror', 'plane_baseline_established', false, false, { available: true, observed_at: observation.observed_at, remote_revision: observation.remote_revision, fields: observed.fields, values: observedValues });
 }

 if (!mirror.available) {
  const differences = compareFieldDigests(expected(object, {}), observed);
  const changes = differences.map(difference => ({ field: difference.field, before_digest: difference.expected_digest, after_digest: difference.observed_digest ?? digest(null), before: null, after: observedValues[difference.field] ?? null }));
  const entry = record(input, changes.map(change => change.field), changes, 'external_edit', 'plane_object_restored');
  return outcome(entry, 'repair_mirror', 'plane_object_restored', true, true, { available: true, observed_at: observation.observed_at, remote_revision: observation.remote_revision, fields: observed.fields, values: observedValues });
 }

 if (staleObservation(observation.remote_revision, mirror.remote_revision)) {
  // Anti-rollback: keep the newer mirrored revision and never adopt the older field values.
  const entry = record(input, [], [], 'external_edit', 'plane_stale_observation_rejected');
  return outcome(entry, 'repair_mirror', 'plane_stale_observation_rejected', false, true);
 }

 const differences = compareFieldDigests(expected(object, mirror.fields), observed);
 const fields = differences.map(difference => difference.field);
 const changes: PlaneFieldChange[] = differences.map(difference => ({
  field: difference.field,
  before_digest: difference.expected_digest,
  after_digest: difference.observed_digest ?? digest(null),
  before: mirror.values[difference.field] ?? null,
  after: observedValues[difference.field] ?? null,
 }));

 if (!fields.length) {
  // Nothing changed; refresh only the observation timestamp and revision, and do not write an inbox fact.
  const entry = record(input, [], [], 'external_edit', 'plane_no_change');
  return outcome(entry, 'accept_external', 'plane_no_change', false, false, { available: true, observed_at: observation.observed_at, remote_revision: observation.remote_revision });
 }

 if (!isPlanAffecting(object, fields)) {
  const entry = record(input, fields, changes, 'external_edit', 'plane_external_edit_non_plan');
  return outcome(entry, 'accept_external', 'plane_external_edit_non_plan', false, true, { available: true, observed_at: observation.observed_at, remote_revision: observation.remote_revision, fields: observed.fields, values: observedValues });
 }

 const writeFields = input.writeFields ?? [];
 const overlapsWrite = fields.some(field => writeFields.includes(field));
 const reason = overlapsWrite ? 'plane_external_edit_conflicts_with_pre_write' : 'plane_external_edit_requires_leader';
 const entry = record(input, fields, changes, 'external_edit', reason);
 // Deliberately do not adopt `fields`/`values`: a human edit must not become the harness write baseline.
 return outcome(entry, 'escalate_to_leader', reason, true, true, { available: true, observed_at: observation.observed_at, remote_revision: observation.remote_revision });
}

/** Baseline snapshot for a target, useful when registering a mirror from an already-read object. */
export function mirrorBaseline(target: PlaneSyncTarget, remote: Record<string, unknown>, observedAt: string): Pick<PlaneMirrorSnapshot, 'available' | 'observed_at' | 'remote_revision' | 'fields' | 'values'> {
 const object = targetObject(target);
 const read = planeFieldDigests(object, remote);
 return { available: true, observed_at: observedAt, remote_revision: typeof remote.updated_at === 'string' ? remote.updated_at : null, fields: read.fields, values: valuesOf(object, remote) };
}