import { requireRule } from '@harness/domain';
import type { Audit, Database } from '@harness/db';
import type { Repository } from '../../../packages/db/src/repository.js';

/**
 * WBS-1.2 composition: persist how a decision was applied.
 *
 * Three persisted states (see migration 008):
 * - applied      → `applied_at` set, no error, `unknown_state=false`
 * - not_applied  → `applied_at` null, `application_error` set, `unknown_state=false`
 * - unknown      → `applied_at` null, `unknown_state=true`, optional error text
 *
 * The same transaction appends a `public_stream_events` row. The SSE projection is
 * **not** switched over here (WF6); this path only writes.
 */
export type DecisionApplicationState = 'applied' | 'not_applied' | 'unknown';
export interface DecisionApplicationOutcome { state: DecisionApplicationState; error: string | null }
export interface DecisionApplicationSource {
  id: string; tenant_id: string; conversation_id: string; project_id: string | null; team_id: string | null;
  decision: string; status: string; command_id: string | null; application_error: string | null;
}

/** `null` means "nothing was applied yet" (a proposal still waiting for the user). */
export function decisionApplicationOutcome(record: Pick<DecisionApplicationSource,'status'|'project_id'|'application_error'>): DecisionApplicationOutcome | null {
  if (record.status === 'accepted' || record.status === 'overridden') {
    // attach_to_existing applies by binding an existing project and never issues a command.
    return record.project_id
      ? { state: 'applied', error: null }
      : { state: 'unknown', error: record.application_error ?? 'application_outcome_unrecorded' };
  }
  // A degraded or failed application keeps the proposal status and records why it never ran.
  return record.application_error ? { state: 'not_applied', error: record.application_error } : null;
}

const wireStatus = (outcome: DecisionApplicationOutcome, record: Pick<DecisionApplicationSource,'status'>): string => outcome.state === 'applied' ? (record.status === 'overridden' ? 'overridden' : 'applied') : outcome.state === 'unknown' ? 'outcome_unknown' : 'proposed';
const streamId = (record: Pick<DecisionApplicationSource,'project_id'|'conversation_id'>): string => record.project_id ?? `conversation:${record.conversation_id}`;
const applicationStep = (record: Pick<DecisionApplicationSource,'status'|'decision'>): string => record.status === 'overridden' ? 'overridden' : record.decision === 'new_project' ? 'create_project' : 'attach_project';

/** Idempotent: replays and sweeps never append a second public event for the same outcome. */
export async function recordDecisionApplication(db: Database, repo: Repository, audit: Audit, record: DecisionApplicationSource, outcome?: DecisionApplicationOutcome | null): Promise<boolean> {
  const resolved = outcome ?? decisionApplicationOutcome(record);
  if (!resolved) return false;
  return db.transaction(async c => {
    const prior = (await c.query('SELECT attempts,applied_at,application_error,unknown_state FROM decisions WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[record.tenant_id,record.id])).rows[0];
    requireRule(prior,'decision_not_found');
    if (prior.applied_at !== null && prior.unknown_state === false && !prior.application_error) return false;
    if (resolved.state !== 'applied' && prior.applied_at === null && (prior.application_error ?? null) === resolved.error && prior.unknown_state === (resolved.state === 'unknown')) return false;
    const attempts = prior.applied_at === null && prior.application_error !== null ? Number(prior.attempts) + 1 : Number(prior.attempts);
    const row = await repo.setDecisionApplication(audit, record.id, resolved.state === 'applied'
      ? { attempts, applied_at: new Date(), application_error: null, unknown_state: false }
      : { attempts, applied_at: null, application_error: resolved.error, unknown_state: resolved.state === 'unknown' }, c);
    await repo.appendPublicEvent(audit, streamId(record), record.status === 'overridden' ? 'decision.overridden' : 'decision.applied', {
      decision_id: record.id, decision_revision: Number(row.revision), application_step: applicationStep(record),
      status: wireStatus(resolved, record), project_id: record.project_id, team_id: record.team_id ?? null, supersedes: null,
    }, c);
    return true;
  });
}

/**
 * Backfill for decisions applied through the outbox path (WF2 owns that call site).
 * Runs bounded per sweep; failures on one row never block the others.
 */
export async function settleDecisionApplications(db: Database, repo: Repository, limit = 50): Promise<{ settled: number; failed: number }> {
  const rows = (await db.query(`SELECT id,tenant_id,conversation_id,project_id,team_id,decision,status,command_id,application_error FROM decisions
   WHERE applied_at IS NULL AND (status IN ('accepted','overridden') OR application_error IS NOT NULL) ORDER BY updated_at,id LIMIT $1`,[Math.min(Math.max(limit,1),200)])).rows;
  let settled = 0, failed = 0;
  for (const row of rows) {
    const record: DecisionApplicationSource = {
      id: String(row.id), tenant_id: String(row.tenant_id), conversation_id: String(row.conversation_id),
      project_id: row.project_id === null ? null : String(row.project_id), team_id: row.team_id === null ? null : String(row.team_id),
      decision: String(row.decision), status: String(row.status), command_id: row.command_id === null ? null : String(row.command_id),
      application_error: row.application_error === null ? null : String(row.application_error),
    };
    try { if (await recordDecisionApplication(db, repo, { tenant: record.tenant_id, actor: 'scheduler', correlation: `decision:${record.id}` }, record)) settled++; }
    catch (error) { failed++; console.error('decision application settle failed:', error instanceof Error ? error.message : 'unknown'); }
  }
  return { settled, failed };
}
