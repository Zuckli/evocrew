/**
 * Self-healing reclamation of expired execution leases (BUG-STALE-LEASE).
 *
 * Lease expiry used to be enforced only inside `claimExecution`. That is a closed loop: the ready
 * set counts *writable* attempts, so two leaked leases push the dispatch budget to zero, dispatch
 * stops creating work, and no new claim ever runs the recovery branch that would have reclaimed
 * them. Worse, the recovery branch sits behind admission (policy/approval/plan-digest/projection
 * freshness), so an expired lease on a workitem that no longer passes admission is never reclaimed
 * even when a claim does run.
 *
 * The control loop therefore sweeps expired leases on its own, independent of any new claim:
 * `execution_leases.state='active' AND deadline <= now()` becomes `expired`, the zombie attempt
 * becomes `failed` + `writable=false`, the binding is released so the member and the capacity come
 * back, and a leader lane held by the dead attempt is handed back. Reclamation is idempotent: the
 * conditional `UPDATE ... WHERE state='active'` is the guard, so a second tick is a no-op and never
 * creates a replacement attempt (dispatch/leader activation own that decision).
 *
 * BUG-LEADER-BINDING added three related cases to the same path. (1) A leader attempt that was
 * opened but never claimed (`attempts.phase='created'` + `execution_leases.state='queued'`) has no
 * `deadline` to expire, so it used to sit there writable forever and pin `active_attempts>=1` (and
 * `delivery_ready=false`) even though no worker would ever pick it up; it is reclaimed once the lane
 * lease that opened it has lapsed, and only for `role='leader'` — an unclaimed member lease is normal
 * dispatch latency, and its own expiry path covers it once a claim activates the lease. (2) Any
 * unclaimed attempt whose frozen context can no longer execute (the plan was revised, the workitem
 * left `ready`/`in_progress`, or its revision moved on) is unclaimable forever, so the same sweep
 * closes it — this is the same predicate `claimExecution` refuses candidates with, not a guess.
 * (3) A leader binding left `active` by an attempt that settled before the settle path learned to
 * release it is repaired from the same proof (terminal attempt + settled/expired lease + no writable
 * attempt on the binding). None of these loosen `delivery_ready`: they only stop occupancy that
 * should already be gone from being counted as real.
 */
import { appendEvent, id, lockScope, type Audit, type Database, type DbRow } from '@harness/db';

/** Bounds one sweep; the next tick continues where this one stopped. */
export const EXPIRED_LEASE_SCAN_LIMIT = 50;
/**
 * How long an unclaimed leader lease may sit in `queued` before it is treated as an orphan. This is
 * the maximum claim TTL a worker may hold, so no live claim can still be racing the sweep, and it is
 * an upper bound on the leader lane lease that authorised the attempt.
 */
export const ORPHANED_LEADER_ATTEMPT_MS = 120_000;
/** Phases that still look alive to an observer, and therefore must be closed as `failed`. */
const LIVE_PHASES = ['created', 'running', 'waiting_external', 'recovering'];
/** Why a lease was swept; each turns a phantom occupancy into a closed, evidence-backed release. */
export type ReclaimReason = 'lease_expired' | 'leader_attempt_unclaimed' | 'attempt_unclaimable' | 'leader_attempt_settled';

export interface ReclaimedLease {
 tenant_id: string; lease_id: string; attempt_id: string; binding_id: string;
 project_id: string; workitem_id: string; role: string;
 attempt_epoch: number; deadline: string;
 /** Whether this sweep closed a writable attempt and freed its binding occupancy. */
 released_binding: boolean;
 reason: ReclaimReason;
}

export interface ReclaimOptions {
 /** Grace before an unclaimed leader lease counts as an orphan; defaults to the max claim TTL. */
 orphanedLeaderMs?: number;
}

const CANDIDATE_COLUMNS = `l.tenant_id, l.id AS lease_id, l.attempt_id, l.deadline,
   a.binding_id, a.binding_generation, a.epoch, a.assigned_by_leader_epoch, a.phase, a.writable,
   b.project_id, b.workitem_id, b.role`;
const CANDIDATE_JOINS = `FROM execution_leases l
  JOIN attempts a ON a.tenant_id=l.tenant_id AND a.id=l.attempt_id
  JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation`;

/**
 * Reclaims every expired active lease and every orphaned unclaimed leader attempt (optionally scoped
 * to one tenant). Returns the leases this call actually reclaimed; an empty array means nothing was
 * leaked or another loop got there first.
 */
export async function reclaimExpiredLeases(db: Database, tenant?: string, options: ReclaimOptions = {}): Promise<ReclaimedLease[]> {
 const orphanedLeaderMs = options.orphanedLeaderMs ?? ORPHANED_LEADER_ATTEMPT_MS;
 if (!Number.isSafeInteger(orphanedLeaderMs) || orphanedLeaderMs < 1) throw new Error('orphaned_leader_ms_invalid');
 const expired = (await db.query(`SELECT ${CANDIDATE_COLUMNS}, 'lease_expired'::text AS reclaim_reason
  ${CANDIDATE_JOINS}
  WHERE l.state='active' AND l.deadline<=clock_timestamp() AND ($1::text IS NULL OR l.tenant_id=$1)
  ORDER BY l.deadline,l.id LIMIT $2`, [tenant ?? null, EXPIRED_LEASE_SCAN_LIMIT])).rows;
 // The lane must no longer be held for the epoch that opened this attempt: a live lane can still
 // claim it, and the successor attempt would then be fenced against a binding we just released.
 const orphaned = (await db.query(`SELECT ${CANDIDATE_COLUMNS}, 'leader_attempt_unclaimed'::text AS reclaim_reason
  ${CANDIDATE_JOINS}
  WHERE l.state='queued' AND l.claim_generation=0 AND l.worker_id IS NULL AND l.deadline IS NULL
   AND a.writable AND a.phase='created' AND b.role='leader'
   AND l.created_at<=clock_timestamp()-$2*interval '1 millisecond'
   AND ($1::text IS NULL OR l.tenant_id=$1)
   AND NOT EXISTS (SELECT 1 FROM leader_sessions ls
    WHERE ls.tenant_id=a.tenant_id AND ls.project_id=b.project_id AND ls.epoch=a.assigned_by_leader_epoch
     AND ls.slot='direct_execution' AND ls.lease_deadline>clock_timestamp())
  ORDER BY l.created_at,l.id LIMIT $3`, [tenant ?? null, orphanedLeaderMs, EXPIRED_LEASE_SCAN_LIMIT])).rows;
 // An attempt nobody claimed whose own context can no longer be executed: claim refuses a candidate
 // whose workitem moved on (state, revision) or whose project plan was revised after the manifest was
 // frozen. Such a lease is unclaimable forever, so it stays writable and pins occupancy until swept.
 const unclaimable = (await db.query(`SELECT ${CANDIDATE_COLUMNS}, 'attempt_unclaimable'::text AS reclaim_reason
  FROM execution_leases l
  JOIN attempts a ON a.tenant_id=l.tenant_id AND a.id=l.attempt_id
  JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
  JOIN context_manifests m ON m.tenant_id=a.tenant_id AND m.id=a.context_manifest_ref
  WHERE l.state='queued' AND l.claim_generation=0 AND l.worker_id IS NULL AND l.deadline IS NULL
   AND a.writable AND a.phase='created'
   AND l.created_at<=clock_timestamp()-$2*interval '1 millisecond'
   AND ($1::text IS NULL OR l.tenant_id=$1)
   AND EXISTS (SELECT 1 FROM project_projections p
    WHERE p.tenant_id=a.tenant_id AND p.id=b.project_id
     AND (p.data->>'lifecycle' IS DISTINCT FROM 'active'
      OR (p.data->>'workspace_mode' IS DISTINCT FROM 'sandbox_v1' AND p.data->>'plan_digest' IS DISTINCT FROM m.data->>'plan_digest')
      OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p.data->'workitems') w
       WHERE w->>'id'=b.workitem_id AND w->>'state' IN ('ready','in_progress')
        AND (w->>'revision')::int=b.work_revision)))
  ORDER BY l.created_at,l.id LIMIT $3`, [tenant ?? null, orphanedLeaderMs, EXPIRED_LEASE_SCAN_LIMIT])).rows;
 // A leader attempt that settled *before* `settle` released its own binding left the occupancy
 // behind (BUG-LEADER-BINDING data evidence). Repair it from the same proof the settle path uses:
 // terminal attempt + settled/expired lease, and no writable attempt left on the binding.
 const settledLeader = (await db.query(`SELECT ${CANDIDATE_COLUMNS}, 'leader_attempt_settled'::text AS reclaim_reason
  ${CANDIDATE_JOINS}
  WHERE b.role='leader' AND b.state<>'released' AND a.writable=false
   AND a.phase IN ('succeeded','failed','cancelled') AND l.state IN ('settled','expired')
   AND ($1::text IS NULL OR l.tenant_id=$1)
   AND NOT EXISTS (SELECT 1 FROM attempts w WHERE w.tenant_id=a.tenant_id AND w.binding_id=a.binding_id AND w.writable)
  ORDER BY a.created_at,a.id LIMIT $2`, [tenant ?? null, EXPIRED_LEASE_SCAN_LIMIT])).rows;
 const reclaimed: ReclaimedLease[] = [];
 for (const row of [...expired, ...orphaned, ...unclaimable, ...settledLeader]) {
  const entry = await reclaimOne(db, row);
  if (entry) reclaimed.push(entry);
 }
 return reclaimed;
}

async function reclaimOne(db: Database, row: DbRow): Promise<ReclaimedLease | null> {
 const tenantId = String(row.tenant_id), leaseId = String(row.lease_id), attemptId = String(row.attempt_id);
 const bindingId = String(row.binding_id), projectId = String(row.project_id), workitemId = String(row.workitem_id), role = String(row.role);
 const reason: ReclaimReason = row.reclaim_reason === 'leader_attempt_unclaimed' ? 'leader_attempt_unclaimed'
  : row.reclaim_reason === 'attempt_unclaimable' ? 'attempt_unclaimable'
  : row.reclaim_reason === 'leader_attempt_settled' ? 'leader_attempt_settled'
  : 'lease_expired';
 return db.transaction(async c => {
  // Lock order matches claim/settle: the binding scope first, then the execution rows it fences.
  await lockScope(c, tenantId, `binding:${bindingId}`);
  // Already-settled leader occupancy needs no attempt/lease transition: the proof is the terminal
  // attempt and its settled lease, and the only missing fact is the release itself.
  if (reason === 'leader_attempt_settled') {
   const release = await c.query("UPDATE bindings SET state='released',revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND generation=$3 AND state<>'released'", [tenantId, bindingId, Number(row.binding_generation)]);
   if (release.rowCount !== 1) return null;
   const settledLease = (await c.query('SELECT * FROM execution_leases WHERE tenant_id=$1 AND id=$2', [tenantId, leaseId])).rows[0]!;
   const settledAttempt = (await c.query('SELECT epoch,phase FROM attempts WHERE tenant_id=$1 AND id=$2', [tenantId, attemptId])).rows[0]!;
   const closedAt = settledLease.deadline === null || settledLease.deadline === undefined ? new Date(String(settledLease.created_at)).toISOString() : new Date(String(settledLease.deadline)).toISOString();
   await appendEvent(c, { tenant: tenantId, actor: 'lease-reaper', correlation: id() }, projectId, 'execution_lease_reclaimed', {
    lease_id: leaseId, attempt_id: attemptId, workitem_id: workitemId, role, reason, deadline: closedAt,
    worker_id: settledLease.worker_id ?? null, released_binding: true, attempt_phase: String(settledAttempt.phase), lease_state: String(settledLease.state),
   });
   return { tenant_id: tenantId, lease_id: leaseId, attempt_id: attemptId, binding_id: bindingId, project_id: projectId, workitem_id: workitemId, role, attempt_epoch: Number(row.epoch), deadline: closedAt, released_binding: true, reason };
  }
  // The state predicate is the idempotency guard for both sweeps: whoever gets here first wins.
  const lease = (reason === 'leader_attempt_unclaimed' || reason === 'attempt_unclaimable'
   ? await c.query("UPDATE execution_leases SET state='expired' WHERE tenant_id=$1 AND id=$2 AND state='queued' AND claim_generation=0 RETURNING *", [tenantId, leaseId])
   : await c.query("UPDATE execution_leases SET state='expired' WHERE tenant_id=$1 AND id=$2 AND state='active' AND deadline<=clock_timestamp() RETURNING *", [tenantId, leaseId])).rows[0];
  // Another loop, or a worker claim that got here first, already recovered this lease.
  if (!lease) return null;
  const a: Audit = { tenant: tenantId, actor: 'lease-reaper', correlation: id() };
  const attempt = (await c.query("UPDATE attempts SET writable=false,phase=CASE WHEN phase=ANY($3::text[]) THEN 'failed' ELSE phase END,revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND writable RETURNING *", [tenantId, attemptId, LIVE_PHASES])).rows[0];
  // Occupancy is only released for an attempt that was actually writable; a settled-but-unreleased
  // binding is the review path's business, not the reaper's.
  const released = attempt
   ? (await c.query("UPDATE bindings SET state='released',revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND generation=$3 AND state<>'released'", [tenantId, bindingId, Number(row.binding_generation)])).rowCount === 1
   : false;
  if (role === 'leader') {
   // Hand the lane back only for the epoch that owned this attempt; a newer lane is never clobbered.
   await c.query("UPDATE leader_sessions SET holder=NULL,slot=NULL,lease_deadline=NULL,revision=revision+1 WHERE tenant_id=$1 AND project_id=$2 AND epoch=$3 AND slot='direct_execution'", [tenantId, projectId, Number(row.assigned_by_leader_epoch)]);
  }
  const deadline = lease.deadline === null || lease.deadline === undefined ? new Date(String(lease.created_at)).toISOString() : new Date(String(lease.deadline)).toISOString();
  await appendEvent(c, a, projectId, 'execution_lease_reclaimed', { lease_id: leaseId, attempt_id: attemptId, workitem_id: workitemId, role, reason, deadline, worker_id: lease.worker_id ?? null, released_binding: released });
  if (attempt) await appendEvent(c, a, projectId, 'run.phase_changed', { attempt_id: attemptId, epoch: Number(attempt.epoch), workitem_id: workitemId, phase: 'failed', reason_code: reason === 'lease_expired' ? 'execution_lease_expired' : reason });
  return { tenant_id: tenantId, lease_id: leaseId, attempt_id: attemptId, binding_id: bindingId, project_id: projectId, workitem_id: workitemId, role, attempt_epoch: Number(row.epoch), deadline, released_binding: released, reason };
 });
}