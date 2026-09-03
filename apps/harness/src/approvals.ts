import { appendEvent, id, lockScope, type Audit, type DbRow, type PoolClient } from '@harness/db';
import { DomainError, requireRule, type Approval } from '@harness/domain';
import type { Actor } from '@harness/contracts';
import { audit } from './core.js';
import { ExecutionHarness } from './execution.js';

/**
 * WBS-2.9 · C-UI approval requests as a real state machine.
 *
 * A `RequestApproval` command never ends in a no-op: the PM records the ask (fixture PM included),
 * the harness persists `requested` in `approval_requests` and emits `approval.requested`, the UI
 * presents it (`presented`), and only an approver decision (`approved`/`rejected`) closes it.
 * `expires_at` is authoritative: past it the request transitions to `expired` and an approval is
 * refused with `approval_expired`, even if the user had it on screen.
 *
 * An approved request is converted into a row in `approvals` — the same authority table that
 * `authorize()` and the dispatch ready-set read — so approving a request genuinely wakes the
 * dispatch that was blocked on `approval_required`.
 */
export interface RequestApprovalInput {
  workitem_id: string;
  actions: string[];
  targets: string[];
  ttl_seconds: number;
  reason?: string;
}

export interface ApprovalDecisionOutcome { request: DbRow; approval_id: string | null }

export class ApprovalHarness extends ExecutionHarness {
  /** Submits the `RequestApproval` command; the PM write and the `requested` row land when it confirms. */
  async requestApproval(actor: Actor, projectId: string, input: RequestApprovalInput, key: string): Promise<DbRow> {
    requireRule(actor.role !== 'worker', 'actor_cannot_command');
    return this.submit(actor, projectId, { kind: 'RequestApproval', payload: { ...input } }, key);
  }

  /** Read model for the UI and for tests: the requests of one project, oldest first. */
  async approvalRequests(tenant: string, projectId: string, states?: readonly string[]): Promise<DbRow[]> {
    return (await this.db.query('SELECT * FROM approval_requests WHERE tenant_id=$1 AND project_id=$2 AND ($3::text[] IS NULL OR state=ANY($3)) ORDER BY created_at,id', [tenant, projectId, states ?? null])).rows;
  }

  /**
   * Applies a confirmed `RequestApproval` command inside the command transaction. Idempotent on
   * `(project, workitem, plan_digest)`: re-asking the same scope never forks a second open request,
   * and a different scope under the same identity is a conflict rather than a silent overwrite.
   */
  override async recordApprovalRequestEffect(c: PoolClient, a: Audit, row: DbRow): Promise<DbRow | null> {
    const payload = row.payload as unknown as RequestApprovalInput;
    const projectId = String(row.project_id);
    const project = await this.project(c, a.tenant, projectId);
    const planDigest = String(project.data.plan_digest);
    await lockScope(c, a.tenant, `approval-request:${projectId}:${payload.workitem_id}:${planDigest}`);
    const prior = (await c.query("SELECT * FROM approval_requests WHERE tenant_id=$1 AND project_id=$2 AND workitem_id=$3 AND plan_digest=$4 AND state IN ('requested','presented') ORDER BY created_at DESC LIMIT 1", [a.tenant, projectId, payload.workitem_id, planDigest])).rows[0];
    if (prior) {
      requireRule(JSON.stringify(prior.actions) === JSON.stringify(payload.actions) && JSON.stringify(prior.targets) === JSON.stringify(payload.targets), 'approval_request_conflict');
      return prior;
    }
    requireRule(project.data.workitems.some(item => item.id === payload.workitem_id), 'workitem_not_found');
    const requestId = id(), expiresAt = new Date(Date.now() + payload.ttl_seconds * 1000);
    const inserted = (await c.query("INSERT INTO approval_requests(tenant_id,id,project_id,workitem_id,plan_digest,actions,targets,expires_at,requested_by,presentation,state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,'requested') RETURNING *", [a.tenant, requestId, projectId, payload.workitem_id, planDigest, JSON.stringify(payload.actions), JSON.stringify(payload.targets), expiresAt, a.actor])).rows[0]!;
    await appendEvent(c, a, projectId, 'approval.requested', { request_id: requestId, workitem_id: payload.workitem_id, plan_digest: planDigest, actions: payload.actions, targets: payload.targets, expires_at: expiresAt.toISOString(), reason: payload.reason ?? null, command_id: String(row.id) });
    await this.mailbox(c, a, projectId, 'ApprovalRequested', { request_id: requestId, workitem_id: payload.workitem_id, expires_at: expiresAt.toISOString() }, 'approval', requestId);
    return inserted;
  }

  /** UI/API display step: only a presented request can be decided. */
  async presentApprovalRequest(actor: Actor, requestId: string, presentation: unknown): Promise<DbRow> {
    requireRule(actor.role !== 'worker', 'actor_cannot_command');
    const a = audit(actor);
    let row: DbRow;
    try { row = await this.repo.presentApprovalRequest(a, requestId, presentation); }
    catch (error) { if (error instanceof DomainError && error.code === 'approval_request_expired') await this.recordApprovalExpired(a, requestId); throw error; }
    const projectId = String(row.project_id);
    await this.db.transaction(c => appendEvent(c, a, projectId, 'approval.presented', { request_id: requestId, workitem_id: row.workitem_id ?? null, plan_digest: String(row.plan_digest), expires_at: new Date(String(row.expires_at)).toISOString() }));
    return row;
  }

  /**
   * A user decision. `approved` converts the request into an `approvals` row through the existing
   * approval write path (PM record + dispatch wake); `rejected` needs a reason. An expired request
   * is recorded as `expired` and rejected with `approval_expired`.
   */
  async decideApprovalRequest(actor: Actor, requestId: string, decision: 'approved' | 'rejected', options: { reason?: string | null } = {}): Promise<ApprovalDecisionOutcome> {
    requireRule(actor.canApprove && actor.role !== 'worker', 'approver_required');
    const reason = options.reason ?? null;
    if (decision === 'rejected') requireRule(reason, 'approval_reason_required');
    const a = audit(actor);
    // Expiry and staleness are settled before the request is approved, so an expired request can
    // never produce an `approvals` row that would authorize a dispatch afterwards.
    const snapshot = await this.db.transaction(async c => {
      const row = (await c.query('SELECT * FROM approval_requests WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [a.tenant, requestId])).rows[0];
      requireRule(row, 'approval_request_not_found');
      const projectId = String(row.project_id);
      const open = ['requested', 'presented'].includes(String(row.state));
      if (open && new Date(String(row.expires_at)).getTime() <= Date.now()) {
        await c.query("UPDATE approval_requests SET state='expired',updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2 AND state IN ('requested','presented')", [a.tenant, requestId]);
        await appendEvent(c, a, projectId, 'approval_expired', { request_id: requestId, workitem_id: row.workitem_id ?? null, plan_digest: String(row.plan_digest), expires_at: new Date(String(row.expires_at)).toISOString() });
        return { expired: true as const };
      }
      requireRule(String(row.state) === 'presented', String(row.state) === 'requested' ? 'approval_request_not_presented' : 'approval_request_state_invalid');
      const project = await this.project(c, a.tenant, projectId);
      requireRule(String(row.plan_digest) === String(project.data.plan_digest), 'approval_plan_stale');
      return { expired: false as const, row, projectId, policyVersion: await this.policyVersion(c, a.tenant, projectId) };
    });
    if (snapshot.expired) throw new DomainError('approval_request_expired');
    const row = snapshot.row;
    let approvalId: string | null = null;
    if (decision === 'approved') {
      const approval: Approval = { id: String(row.id), decision: 'approved', actorType: 'user', authorizedApprover: true, planDigest: String(row.plan_digest), policyVersion: snapshot.policyVersion, expiresAt: new Date(String(row.expires_at)).getTime(), actions: (row.actions as string[]).map(String), targets: (row.targets as string[]).map(String) };
      await this.approve(actor, snapshot.projectId, approval, `approval-request:${requestId}`);
      approvalId = approval.id;
    }
    const decided = await this.repo.decideApprovalRequest(a, requestId, decision, { reason });
    await this.db.transaction(async c => {
      await appendEvent(c, a, snapshot.projectId, decision === 'approved' ? 'approval.approved' : 'approval.rejected', { request_id: requestId, approval_id: approvalId, workitem_id: row.workitem_id ?? null, plan_digest: String(row.plan_digest), actions: row.actions, targets: row.targets, reason, decided_by: a.actor });
      await this.mailbox(c, a, snapshot.projectId, 'ApprovalDecided', { request_id: requestId, approval_id: approvalId, decision }, 'approval', `${requestId}:${decision}`);
    });
    return { request: decided, approval_id: approvalId };
  }

  /** Expiry is a terminal state change and an audit event, not only a failed read. */
  private async recordApprovalExpired(a: Audit, requestId: string): Promise<void> {
    const row = (await this.db.query('SELECT * FROM approval_requests WHERE tenant_id=$1 AND id=$2', [a.tenant, requestId])).rows[0];
    if (!row) return;
    await this.db.transaction(c => appendEvent(c, a, String(row.project_id), 'approval_expired', { request_id: requestId, workitem_id: row.workitem_id ?? null, plan_digest: String(row.plan_digest), expires_at: new Date(String(row.expires_at)).toISOString() }));
  }

  /** The version a new approval must quote: the project policy when it is set, otherwise the global one. */
  private async policyVersion(c: PoolClient, tenant: string, projectId: string): Promise<number> {
    const rows = (await c.query("SELECT scope,mode,version FROM policy_projections WHERE tenant_id=$1 AND scope IN ($2,'*')", [tenant, projectId])).rows;
    const project = rows.find(row => String(row.scope) === projectId), global = rows.find(row => String(row.scope) === '*');
    requireRule(project || global, 'policy_not_found');
    return project && project.mode !== null ? Number(project.version) : Number(global?.version ?? 0);
  }
}