import type { PlaneAppliedChange, PlanePreWriteInput, PlanePreWriteResult, PlaneSyncEngine } from './engine.js';
import type { PlaneDisposition, PlaneSyncTarget } from './types.js';
import type { PlaneSyncStore } from './store.js';

/**
 * Plane webhook payloads are NOT verified against a real deployment (Plane CE 1.4.3 exposes no
 * webhook endpoint; see docs/operations/plane-capability.md §6). This parser only accepts the
 * generic shape the fixture HTTP tests use and returns `capability_unavailable` otherwise.
 */
export interface PlaneWebhookEvent { event?: string; action?: string; data?: Record<string, unknown>; [key: string]: unknown }

export interface PlaneIngestSummary {
 targets: number;
 observations: number;
 recorded: number;
 delivered: number;
 dispositions: Record<PlaneDisposition, number>;
}

const emptySummary = (): PlaneIngestSummary => ({ targets: 0, observations: 0, recorded: 0, delivered: 0, dispositions: { accept_external: 0, repair_mirror: 0, escalate_to_leader: 0, mark_unavailable: 0 } });

function tally(summary: PlaneIngestSummary, applied: PlaneAppliedChange[]): void {
 for (const entry of applied) {
  summary.observations += 1;
  summary.dispositions[entry.disposition] += 1;
  if (entry.inserted) summary.recorded += 1;
  if (entry.delivered) summary.delivered += 1;
 }
}

function strings(value: unknown): string[] {
 if (typeof value === 'string') return [value];
 if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
 return [];
}

/** Resolves a webhook payload to a registered target without inventing an unverified schema. */
export function webhookTarget(event: PlaneWebhookEvent, targets: readonly PlaneSyncTarget[]): PlaneSyncTarget | null {
 const data = event.data ?? {};
 const issue = typeof data.issue === 'object' && data.issue !== null ? data.issue as Record<string, unknown> : {};
 const project = typeof data.project === 'object' && data.project !== null ? data.project as Record<string, unknown> : {};
 const issueIds = new Set([...strings(data.issue_id), ...strings(data.id), ...strings(issue.id)]);
 const projectIds = new Set([...strings(data.project_id), ...strings(data.project), ...strings(project.id), ...strings(issue.project), ...strings(issue.project_id)]);
 return targets.find(target => target.planeIssueId !== null && issueIds.has(target.planeIssueId))
  ?? targets.find(target => projectIds.has(target.planeProjectId))
  ?? null;
}

export interface PlaneWebhookResult extends PlaneIngestSummary { status: 'processed' | 'capability_unavailable'; reason: string | null }

/** Four entry points; each funnels into the same inbox dedupe and mailbox delivery. */
export class PlaneSyncTriggers {
 constructor(readonly engine: PlaneSyncEngine, readonly store: PlaneSyncStore) {}

 /** Full reconciliation of every registered target at process start. */
 async startupReconcile(): Promise<PlaneIngestSummary> {
  const summary = emptySummary();
  for (const target of await this.store.targets()) { summary.targets += 1; tally(summary, await this.engine.reconcileTarget(target, 'startup')); }
  return summary;
 }

 /** Periodic polling over the same targets; shares change ids with startup/webhook/pre-write. */
 async periodicPoll(): Promise<PlaneIngestSummary> {
  const summary = emptySummary();
  for (const target of await this.store.targets()) { summary.targets += 1; tally(summary, await this.engine.reconcileTarget(target, 'poll')); }
  return summary;
 }

 async webhook(event: PlaneWebhookEvent): Promise<PlaneWebhookResult> {
  const summary = emptySummary();
  const target = webhookTarget(event, await this.store.targets());
  if (!target) return { ...summary, status: 'capability_unavailable', reason: 'plane_webhook_target_unmapped' };
  summary.targets = 1;
  tally(summary, await this.engine.reconcileTarget(target, 'webhook'));
  return { ...summary, status: 'processed', reason: null };
 }

 /** Writes must call this before a POST/PATCH; a refusal is durable and never throws. */
 async preWrite(input: PlanePreWriteInput): Promise<PlanePreWriteResult> {
  return this.engine.preWrite(input);
 }
}