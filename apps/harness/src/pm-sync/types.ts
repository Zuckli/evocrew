import { digest } from '@harness/domain';
import type { PlaneObject } from '@harness/adapters';

/** The four external-change triggers required by WBS-5.6. */
export type PlaneSyncTrigger = 'startup' | 'webhook' | 'poll' | 'pre_write';
export type PlaneObjectKind = 'project' | 'issue';
export type PlaneObservationStatus = 'present' | 'deleted' | 'permission_revoked' | 'unavailable' | 'comment';
export type PlaneChangeKind = 'external_edit' | 'comment' | 'deleted' | 'permission_revoked' | 'unavailable';
export type PlaneDisposition = 'accept_external' | 'repair_mirror' | 'escalate_to_leader' | 'mark_unavailable';

/** One harness project (or work item) mirrored into Plane. */
export interface PlaneSyncTarget {
 tenant: string;
 projectId: string;
 planeProjectId: string;
 workitemId: string | null;
 planeIssueId: string | null;
}

export function planeTarget(input: { tenant: string; projectId: string; planeProjectId: string; workitemId?: string | null; planeIssueId?: string | null }): PlaneSyncTarget {
 return { tenant: input.tenant, projectId: input.projectId, planeProjectId: input.planeProjectId, workitemId: input.workitemId ?? null, planeIssueId: input.planeIssueId ?? null };
}

export const targetKey = (target: PlaneSyncTarget): string => JSON.stringify([target.tenant, target.projectId, target.workitemId]);
export const targetObject = (target: PlaneSyncTarget): PlaneObjectKind => (target.workitemId ? 'issue' : 'project');

/** Local mirror bookkeeping only; the harness plan stays authoritative and is never rewritten here. */
export interface PlaneMirrorSnapshot {
 target: PlaneSyncTarget;
 available: boolean;
 observed_at: string | null;
 remote_revision: string | null;
 fields: Record<string, string>;
 /** Raw values for the fields whose digests are in `fields`; used for field-level diffs. */
 values: Record<string, unknown>;
 seen_comments: string[];
}

/** A single read of the remote object, already mapped out of HTTP/native result semantics. */
export interface PlaneObservation {
 status: PlaneObservationStatus;
 object: PlaneObjectKind;
 observed_at: string;
 remote: PlaneObject | null;
 remote_revision: string | null;
 reason: string | null;
 http_status: number | null;
}

export interface PlaneFieldChange { field: string; before_digest: string; after_digest: string; before: unknown; after: unknown }

/** Stable fact; `id` is the inbox/mailbox dedupe key shared by every trigger. */
export interface PlaneChangeRecord {
 id: string;
 tenant: string;
 projectId: string;
 workitemId: string | null;
 plane_project_id: string;
 plane_issue_id: string | null;
 object: PlaneObjectKind;
 kind: PlaneChangeKind;
 fields: string[];
 changes: PlaneFieldChange[];
 observed_at: string;
 remote_revision: string | null;
 trigger: PlaneSyncTrigger;
 reason: string | null;
 http_status: number | null;
}

/** Fields whose external change can affect the harness plan and therefore may wake the Leader. */
export const PLAN_FIELDS: Record<PlaneObjectKind, ReadonlySet<string>> = {
 project: new Set(['name', 'description', 'identifier']),
 issue: new Set(['name', 'description_html', 'state', 'priority', 'parent', 'archived_at', 'start_date', 'target_date', 'assignees', 'labels']),
};

export const isPlanAffecting = (object: PlaneObjectKind, fields: readonly string[]): boolean => fields.some(field => PLAN_FIELDS[object].has(field));

export interface PlaneMirrorPatch {
 available?: boolean;
 observed_at?: string;
 remote_revision?: string | null;
 fields?: Record<string, string>;
 values?: Record<string, unknown>;
 seen_comments?: string[];
}

export interface PlaneReconcileOutcome {
 record: PlaneChangeRecord;
 disposition: PlaneDisposition;
 reason: string;
 /** Only plan-affecting, deduped changes are delivered to the Leader mailbox. */
 wake_leader: boolean;
 /** No-op observations (nothing changed) are not written to the inbox. */
 recordable: boolean;
 patch: PlaneMirrorPatch;
}

export interface PlaneChangePayload {
 source: 'plane';
 change_id: string;
 trigger: PlaneSyncTrigger;
 object: PlaneObjectKind;
 kind: PlaneChangeKind;
 workitem_id: string | null;
 plane_project_id: string;
 plane_issue_id: string | null;
 observed_at: string;
 remote_revision: string | null;
 http_status: number | null;
 fields: string[];
 changes: PlaneFieldChange[];
 disposition: PlaneDisposition;
 reason: string;
}

export function changePayload(outcome: PlaneReconcileOutcome): PlaneChangePayload {
 const { record } = outcome;
 return {
  source: 'plane',
  change_id: record.id,
  trigger: record.trigger,
  object: record.object,
  kind: record.kind,
  workitem_id: record.workitemId,
  plane_project_id: record.plane_project_id,
  plane_issue_id: record.plane_issue_id,
  observed_at: record.observed_at,
  remote_revision: record.remote_revision,
  http_status: record.http_status,
  fields: record.fields,
  changes: record.changes,
  disposition: outcome.disposition,
  reason: outcome.reason,
 };
}

/**
 * Dedupe key: tenant + harness target + object kind + semantic change content + remote revision +
 * HTTP status. `observed_at`, `trigger` and the trigger-specific `reason` are deliberately excluded
 * so startup/webhook/poll/pre-write all collapse onto the same inbox row.
 */
export function changeId(input: { target: PlaneSyncTarget; object: PlaneObjectKind; object_id: string | null; kind: PlaneChangeKind; fields: readonly string[]; changes: readonly PlaneFieldChange[]; remote_revision: string | null; http_status: number | null }): string {
 const content = [...input.changes]
  .map(change => [change.field, change.before_digest, change.after_digest])
  .sort((left, right) => (left[0]! < right[0]! ? -1 : left[0]! > right[0]! ? 1 : 0));
 return digest({
  tenant: input.target.tenant,
  project_id: input.target.projectId,
  workitem_id: input.target.workitemId,
  plane_project_id: input.target.planeProjectId,
  plane_issue_id: input.target.planeIssueId,
  object: input.object,
  object_id: input.object_id,
  kind: input.kind,
  fields: [...input.fields].sort(),
  content,
  remote_revision: input.remote_revision,
  http_status: input.http_status,
 });
}

/** Timestamp comparison only; Plane has no CAS, so this is a best-effort anti-rollback guard. */
export function staleObservation(remote: string | null, mirrored: string | null): boolean {
 if (!remote || !mirrored) return false;
 const left = Date.parse(remote), right = Date.parse(mirrored);
 if (Number.isFinite(left) && Number.isFinite(right)) return left < right;
 return remote < mirrored;
}

export const PLANE_MAILBOX_KIND = 'PmWebhookObserved';
export const PLANE_INBOX_SOURCE = 'plane';
export const PLANE_MAILBOX_SOURCE = 'plane';