import { Database, appendEvent, id, lockScope } from '@harness/db';
import { digest } from '@harness/domain';
import { FileState } from '../../../../packages/adapters/src/file-state.js';
import type { PlaneMirrorSnapshot, PlaneReconcileOutcome, PlaneSyncTarget } from './types.js';
import { changePayload, PLANE_INBOX_SOURCE, PLANE_MAILBOX_KIND, PLANE_MAILBOX_SOURCE, targetKey } from './types.js';

interface MirrorFile { version: 1; mirrors: Record<string, PlaneMirrorSnapshot> }

export interface PlaneIngestResult { inserted: boolean; delivered: boolean }

export interface RegisterBaseline {
 fields?: Record<string, string>;
 values?: Record<string, unknown>;
 remote_revision?: string | null;
 observed_at?: string | null;
 available?: boolean;
 seen_comments?: string[];
}

const clone = <T>(value: T): T => structuredClone(value);
const targetFrom = (outcome: PlaneReconcileOutcome): PlaneSyncTarget => ({
 tenant: outcome.record.tenant,
 projectId: outcome.record.projectId,
 planeProjectId: outcome.record.plane_project_id,
 workitemId: outcome.record.workitemId,
 planeIssueId: outcome.record.plane_issue_id,
});

/**
 * Durable side of pm-sync: `inbox` is the cross-trigger dedupe authority, `mailbox` is the only
 * Leader wake channel, and a file-backed mirror holds observed digests/bookkeeping only. No harness
 * plan, approval or command table is ever written here.
 */
export class PlaneSyncStore {
 readonly state: FileState<MirrorFile>;
 constructor(readonly db: Database, statePath: string) {
  this.state = new FileState<MirrorFile>(statePath, () => ({ version: 1, mirrors: {} }));
 }
 async registerTarget(target: PlaneSyncTarget, baseline: RegisterBaseline = {}): Promise<PlaneMirrorSnapshot> {
  return this.state.update(async state => {
   const key = targetKey(target);
   const existing = state.mirrors[key];
   const next: PlaneMirrorSnapshot = existing ?? { target, available: true, observed_at: null, remote_revision: null, fields: {}, values: {}, seen_comments: [] };
   next.target = target;
   if (baseline.fields !== undefined) next.fields = { ...baseline.fields };
   if (baseline.values !== undefined) next.values = { ...baseline.values };
   if (baseline.remote_revision !== undefined) next.remote_revision = baseline.remote_revision;
   if (baseline.observed_at !== undefined) next.observed_at = baseline.observed_at;
   if (baseline.available !== undefined) next.available = baseline.available;
   if (baseline.seen_comments !== undefined) next.seen_comments = [...baseline.seen_comments];
   state.mirrors[key] = next;
   return clone(next);
  });
 }
 async targets(): Promise<PlaneSyncTarget[]> {
  return Object.values((await this.state.read()).mirrors).map(mirror => clone(mirror.target));
 }
 async snapshot(target: PlaneSyncTarget): Promise<PlaneMirrorSnapshot | null> {
  const found = (await this.state.read()).mirrors[targetKey(target)];
  return found ? clone(found) : null;
 }
 async ingest(outcome: PlaneReconcileOutcome): Promise<PlaneIngestResult> {
  let result: PlaneIngestResult = { inserted: false, delivered: false };
  if (outcome.recordable) {
   const payload = changePayload(outcome);
   // `id` already embeds the semantic content; trigger/observed_at/reason differ when the same
   // fact is observed again, so they must not turn a dedupe hit into a false payload conflict.
   const payloadDigest = digest({ ...payload, trigger: null, observed_at: null, reason: null });
   const audit = { tenant: outcome.record.tenant, actor: 'plane-sync', correlation: outcome.record.id };
   result = await this.db.transaction(async c => {
    await lockScope(c, audit.tenant, `plane-sync:${outcome.record.id}`);
    const previous = (await c.query('SELECT payload_digest FROM inbox WHERE tenant_id=$1 AND source=$2 AND message_id=$3', [audit.tenant, PLANE_INBOX_SOURCE, outcome.record.id])).rows[0];
    if (previous) {
     if (previous.payload_digest !== payloadDigest) throw new Error('plane_external_event_conflict');
     return { inserted: false, delivered: false };
    }
    const inserted = await c.query('INSERT INTO inbox(tenant_id,source,message_id,project_id,source_revision,payload_digest,payload,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(tenant_id,source,message_id) DO NOTHING RETURNING message_id', [audit.tenant, PLANE_INBOX_SOURCE, outcome.record.id, outcome.record.projectId, null, payloadDigest, payload, audit.actor, audit.correlation]);
    if (!inserted.rowCount) return { inserted: false, delivered: false };
    await appendEvent(c, audit, outcome.record.projectId, 'external_change_detected', payload);
    if (outcome.disposition === 'mark_unavailable') await appendEvent(c, audit, outcome.record.projectId, 'plane_source_unavailable', payload);
    let delivered = false;
    if (outcome.wake_leader) {
     // Kind is an existing Leader wake kind: `classifyMailbox` maps it to `external_pm_change`.
     const mailbox = await c.query('INSERT INTO mailbox(tenant_id,id,project_id,kind,payload,source,source_message_id,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(tenant_id,source,source_message_id) DO NOTHING RETURNING id', [audit.tenant, id(), outcome.record.projectId, PLANE_MAILBOX_KIND, payload, PLANE_MAILBOX_SOURCE, outcome.record.id, audit.actor, audit.correlation]);
     delivered = Boolean(mailbox.rowCount);
    }
    return { inserted: true, delivered };
   });
  }
  await this.apply(outcome);
  return result;
 }
 private async apply(outcome: PlaneReconcileOutcome): Promise<void> {
  await this.state.update(async state => {
   const key = targetKey(targetFrom(outcome));
   const current = state.mirrors[key] ?? { target: targetFrom(outcome), available: true, observed_at: null, remote_revision: null, fields: {}, values: {}, seen_comments: [] };
   if (outcome.patch.available !== undefined) current.available = outcome.patch.available;
   if (outcome.patch.observed_at !== undefined) current.observed_at = outcome.patch.observed_at;
   if (outcome.patch.remote_revision !== undefined) current.remote_revision = outcome.patch.remote_revision;
   if (outcome.patch.fields !== undefined) current.fields = { ...outcome.patch.fields };
   if (outcome.patch.values !== undefined) current.values = { ...outcome.patch.values };
   if (outcome.patch.seen_comments !== undefined) current.seen_comments = [...outcome.patch.seen_comments];
   state.mirrors[key] = current;
  });
 }
 /** A refused pre-write is a durable audit fact; the observation itself is already deduped in `inbox`. */
 async recordWriteConflict(outcome: PlaneReconcileOutcome, writeFields: readonly string[]): Promise<void> {
  const audit = { tenant: outcome.record.tenant, actor: 'plane-sync', correlation: outcome.record.id };
  await this.db.transaction(async c => {
   await lockScope(c, audit.tenant, `plane-write-blocked:${outcome.record.id}:${writeFields.join(',')}`);
   await appendEvent(c, audit, outcome.record.projectId, 'plane_write_blocked', {
    change_id: outcome.record.id,
    workitem_id: outcome.record.workitemId,
    fields: outcome.record.fields,
    write_fields: [...writeFields],
    disposition: outcome.disposition,
    reason: outcome.reason,
    observed_at: outcome.record.observed_at,
   });
  });
 }
}