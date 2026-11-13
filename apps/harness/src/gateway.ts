import { appendEvent, finishOutbox, id, lockScope, type Audit, type Database, type DbRow } from '@harness/db';
import { digest } from '../../../packages/db/src/repository.js';
import { proposeEffect, redactPublicString, requireRule, resolveUnknown, DomainError, type Fence, type UnknownEvidence } from '@harness/domain';
import type { AdapterResult } from '../../../packages/adapters/src/ports.js';
import type { Actor, ProjectProjection } from '@harness/contracts';
import { processConversationDecision, type PlaneSyncSummary } from './decisions.js';
import { ApprovalHarness } from './approvals.js';
import { ExecutionHarness } from './execution.js';
import { ModelQueueError } from './model-queue.js';
import { abandonLeaderActivation, activatableProjectsQuery, activateLeader, consumeLeaderActivation, fenceLeaderActivation, pendingMailboxText, userCommandKinds, type LeaderActivation } from './leader/activation.js';
import { applyLeaderPlan } from './leader/apply-plan.js';
import type { LeaderPlanInput } from './leader/planner.js';
import { buildLeaderPlanInput, settleLeaderAttempts as settleLeaderAttemptsPort, tickLeaderAttempts as tickLeaderAttemptsPort, type LeaderAttemptTick, type LeaderPlanSettlementOutcome } from './leader/activation-attempt.js';
import { reapplyLostAcceptances, reviewSettledResult, type ReviewOutcome } from './leader/review.js';
import { settlePostDeliveryReflections as settleReflectionsPort, tickPostDeliveryReflections as tickReflectionsPort } from './leader/self-evolution.js';
import { settleWorkerFailureReflections as settleFailureReflectionsPort, tickWorkerFailureReflections as tickFailureReflectionsPort } from './leader/failure-recovery.js';
import { settleLeaderDeliveries as settleDeliveriesPort, tickLeaderDeliveries as tickDeliveriesPort } from './leader/delivery.js';
import { settleTeamDreams as settleDreamsPort, tickTeamDreams as tickDreamsPort } from './leader/team-dream.js';
import { settleTeamMerges as settleMergesPort, tickTeamMerges as tickMergesPort } from './leader/team-merge.js';
import { isReservedSystemWorkitem } from './leader/activation.js';
import { dispatchReadySet, type DispatchOutcome } from './dispatch/ready-set.js';
import { reclaimExpiredLeases, type ReclaimedLease } from './dispatch/lease-reclaim.js';
import {
 confirmDecision as confirmDecisionPort,
 forwardUserMessageToLeader,
 onLeaderAttemptSettled as settleHandoffAttempt,
 onProjectOrTeamClosed as closeHandoffsForProjects,
 onProjectPlanConfirmed as closeHandoffOnPlanConfirmed,
 sweepExpiredHandoffs as sweepHandoffs,
 type ConfirmDecisionResult,
} from './handoff.js';
import {
 expireStaleConversationAttachments as expireStaleAttachments,
 listPendingConversationAttachments,
 type ConversationAttachmentRecord,
} from './conversation-attachments.js';
import { registerPlanConfirmedHook } from './plane-intake.js';
import { registerTeamArchivedHook } from './members/lifecycle.js';
import type { HarnessOptions } from './core.js';

/** Command kinds that settle a project out of `active`; their confirmation closes any live handoff. */
const PROJECT_CLOSING_COMMANDS = new Set(['AcceptProject', 'RequestCancellation', 'ArchiveProject']);

/** Keeps the outbox claim alive while a model runs, so a slow model is not claimed by a second loop tick. */
async function extendOutboxClaim(db: Database, job: DbRow, owner: string, ttlMs: number): Promise<void> {
 await db.query("UPDATE outbox SET claim_until=clock_timestamp()+$5*interval '1 millisecond' WHERE tenant_id=$1 AND id=$2 AND claimed_by=$3 AND claim_generation=$4 AND state='claimed'", [job.tenant_id, job.id, owner, job.claim_generation, ttlMs]);
}

/** The lane writes plans as a plain project-scoped actor that can never approve. */
const leaderPlanActor = (tenant: string, projectId: string): Actor => ({ tenant, id: 'leader-planner', role: 'user', projects: [projectId], canApprove: false });
/** Auto-dispatch and review act as the leader lane: project-scoped and never able to approve. */
const leaderLaneActor = (tenant: string, projectId: string): Actor => ({ tenant, id: 'leader-lane', role: 'user', projects: [projectId], canApprove: false });
/** Acceptance repair spans projects in one tick, so its lane actor holds the tenant scope. */
const tenantLaneActor = (tenant: string): Actor => ({ tenant, id: 'leader-lane', role: 'user', projects: ['*'], canApprove: false });

export class HarnessService extends ApprovalHarness {
 /** Guards the module-level hook registries: one registration per service instance, never per call. */
 private handoffHooksRegistered = false;
 /** Conversation decisions admitted to the model queue, keyed by tenant+message so redelivery cannot duplicate one. */
 private readonly decisionsInFlight = new Map<string, Promise<void>>();
 /** Leader planning tasks admitted to the model queue, keyed by tenant+project so one lane runs one plan. */
 private readonly leaderPlansInFlight = new Map<string, Promise<void>>();

 constructor(options: HarnessOptions) {
  super(options);
  this.registerHandoffHooks();
 }

 /**
  * Bridges the handoff coordinator into the modules that must notify it (plan confirmation, team archive).
  * The `plane-intake` registry is shared by every service in the process, so the hook re-checks identity;
  * the team-archive hook is inherently idempotent (`onProjectOrTeamClosed` only matches `state='active'`).
  */
 private registerHandoffHooks(): void {
  if (this.handoffHooksRegistered) return;
  this.handoffHooksRegistered = true;
  const svc: HarnessService = this;
  registerPlanConfirmedHook(async (target, tenant, projectId, result) => {
   if (target !== svc) return;
   await closeHandoffOnPlanConfirmed(svc, tenant, projectId, result);
  });
  registerTeamArchivedHook(async (tenant, _teamId, projectIds) => {
   await closeHandoffsForProjects(svc, tenant, projectIds, 'team_archived');
  });
 }

 /** `DecisionRuntime` hook (decisions.ts): confirm a proposal, provision/attach the project and wake the Leader. */
 async confirmDecision(
  actor: Actor, decisionId: string, idempotencyKey: string, options: { projectName?: string | null } = {},
 ): Promise<ConfirmDecisionResult> {
  return confirmDecisionPort(this, actor, decisionId, idempotencyKey, options);
 }

 /** `DecisionRuntime` hook: staged attachments the Superagent prompt and the decision card surface. */
 async listPendingAttachments(
  actor: { tenant: string; id: string }, conversationId: string,
 ): Promise<ConversationAttachmentRecord[]> {
  return listPendingConversationAttachments(this.db, actor, conversationId);
 }

 /** `DecisionRuntime` hook: live Plane projection sync status so Superagent & cards report honest sync state. */
 async planeViewStatus(
  tenant: string, projectId: string,
 ): Promise<(PlaneSyncSummary & { plane_project_id?: string | null }) | null> {
  if (!('viewStatus' in this.pm) || typeof this.pm.viewStatus !== 'function') return null;
  const view = await this.pm.viewStatus(tenant, projectId).catch(() => null);
  if (!view) return null;
  return {
   status: view.status,
   reason: view.reason,
   pending: view.pending,
   plane_project_id: view.plane_project_id,
  };
 }

 /** `LeaderAttemptRuntime` hook: a settled Leader turn flows back into the conversation that woke it. */
 async onLeaderAttemptSettled(
  tenant: string, projectId: string, attemptId: string, mailboxInputIds: readonly string[],
  outcome: { status: 'applied' | 'failed'; errorCode?: string | null; errorReason?: string | null },
 ): Promise<void> {
  await settleHandoffAttempt(this, tenant, projectId, attemptId, mailboxInputIds, outcome);
 }

 /** Control-loop convenience: settles due `in_progress_followup` idle timeouts (§6.4.5). */
 async sweepExpiredHandoffs(now?: Date): Promise<number> {
  return sweepHandoffs(this.db, now);
 }

 /** Control-loop convenience: retires abandoned upload intents and stale staging rows. */
 async expireStaleConversationAttachments(): Promise<number> {
  return expireStaleAttachments(this.db);
 }

 /** A project leaving `active` (accepted/cancelled/archived) can no longer be answered by its Leader. */
 override async recordCommandResult(row: DbRow, result: AdapterResult): Promise<void> {
  await super.recordCommandResult(row, result);
  if (result.status !== 'confirmed') return;
  const kind = String(row.kind);
  if (!PROJECT_CLOSING_COMMANDS.has(kind)) return;
  const projectId = String(row.project_id);
  await closeHandoffsForProjects(this, String(row.tenant_id), [projectId], kind)
   .catch(error => this.logger.warn('handoff_close_failed', { project_id: projectId, code: error instanceof Error ? error.message : 'handoff_close_failed' }));
 }

 /** Number of decisions still queued or running. The control loop never waits on these. */
 get decisionsPending(): number { return this.decisionsInFlight.size; }

 /** Waits for every admitted decision to settle; used by tests and graceful shutdown. */
 async drainDecisions(): Promise<void> {
  while (this.decisionsInFlight.size > 0) await Promise.allSettled([...this.decisionsInFlight.values()]);
  await this.modelQueue.idle();
 }

 /** Number of leader lanes with a planner still queued or running. The control loop never waits on these. */
 get leaderPlansPending(): number { return this.leaderPlansInFlight.size; }

 /**
  * One control-loop pass over leader lanes: a project with unexamined mailbox entries and a free lane
  * admits exactly one planning task to the model queue. Nothing here awaits a planner.
  */
 async tickLeaderPlanning(owner: string, tenant?: string): Promise<number> {
  if (!this.leaderPlanner) return 0;
  const projects = (await this.db.query(activatableProjectsQuery(), [tenant ?? null, userCommandKinds()])).rows;
  let admitted = 0;
  for (const row of projects) {
   const projectTenant = String(row.tenant_id), projectId = String(row.project_id), key = `${projectTenant}:${projectId}`;
   if (this.leaderPlansInFlight.has(key)) continue;
   admitted += await this.admitLeaderPlan(key, owner, projectTenant, projectId);
  }
  return admitted;
 }

 /** Waits for every admitted leader plan to settle; used by tests and graceful shutdown. */
 async settleLeaderPlans(): Promise<void> {
  while (this.leaderPlansInFlight.size > 0) await Promise.allSettled([...this.leaderPlansInFlight.values()]);
  await this.modelQueue.idle();
 }

 /** Ticks the lane, settles what it admitted, and repeats until no lane has pending wake entries. */
 async drainLeaderPlans(owner = 'leader-planner', tenant?: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
   const admitted = await this.tickLeaderPlanning(owner, tenant);
   await this.settleLeaderPlans();
   if (!admitted) break;
  }
 }

 private async admitLeaderPlan(key: string, owner: string, tenant: string, projectId: string): Promise<number> {
  const planner = this.leaderPlanner; if (!planner) return 0;
  const a: Audit = { tenant, actor: 'leader-planner', correlation: id() };
  const deadlineMs = this.modelQueue.stats.deadlineMs, leaseMs = this.leaderLaneLeaseMs(deadlineMs);
  // The lane is claimed inside the queued task, so a project waiting for a model slot holds no lease.
  let activation: LeaderActivation | null = null;
  const settled = this.modelQueue.run(async signal => {
   let claimed: LeaderActivation | null;
   try { claimed = await activateLeader(this, a, projectId, owner, leaseMs); }
   catch (error) { if (error instanceof DomainError && error.code === 'leader_lane_busy') return; throw error; }
   if (!claimed) return;
   activation = claimed;
   const input = await this.leaderPlanInput(tenant, projectId, claimed);
   const proposal = await planner.plan(input, { signal });
   // The planner may have outlived the lease: a superseded epoch must never write a plan.
   await fenceLeaderActivation(this.db, a, claimed);
   await applyLeaderPlan(this, a, leaderPlanActor(tenant, projectId), input, proposal, { owner, epoch: claimed.epoch, holder: claimed.holder });
  }, { label: 'leader_plan', deadlineMs })
   .then(async () => { if (activation) await consumeLeaderActivation(this, a, activation); })
   .catch(async error => { if (activation) await this.failLeaderPlan(a, activation, error); else this.logger.warn('leader_plan_failed', { project_id: projectId, code: error instanceof Error ? error.message : 'leader_plan_failed', epoch: null }); })
   .finally(() => { this.leaderPlansInFlight.delete(key); });
  this.leaderPlansInFlight.set(key, settled);
  return 1;
 }

 private async leaderPlanInput(tenant: string, projectId: string, activation: LeaderActivation): Promise<LeaderPlanInput> {
  return buildLeaderPlanInput(this.db, tenant, projectId, activation.messages, { epoch: activation.epoch, holder: activation.holder });
 }

 /**
  * Planning as a real `leader_decision` attempt (WBS-2.3b): at most one per project per tick, and
  * none while a leader attempt is live or the failure backoff has not expired.
  */
 async tickLeaderAttempts(owner: string, tenant?: string): Promise<LeaderAttemptTick> {
  return tickLeaderAttemptsPort(this, { holder: owner, leaseMs: this.leaderLaneLeaseMs(this.modelQueue.stats.deadlineMs), ...(tenant === undefined ? {} : { tenant }) });
 }

 /** Applies settled leader attempts: only a committed plan advances the mailbox cursor. Serialized across pods via advisory lock. */
 async settleLeaderAttempts(owner: string, tenant?: string): Promise<LeaderPlanSettlementOutcome[]> {
  const locked = await this.tryWithControlLock(`settle_leader_attempts:${tenant ?? '*'}`, () =>
   settleLeaderAttemptsPort(this, { owner, holder: owner, ...(tenant === undefined ? {} : { tenant }) }),
  );
  return locked.ran ? locked.value : [];
 }

 /** A failed plan keeps its mailbox entries unconsumed, so the next tick retries the same wake batch. */
 private async failLeaderPlan(a: Audit, activation: LeaderActivation, error: unknown): Promise<void> {
  const code = error instanceof ModelQueueError ? error.code : error instanceof DomainError ? error.code : 'leader_plan_failed';
  const reason = error instanceof Error ? error.message : code;
  await abandonLeaderActivation(this, a, activation).catch(() => {});
  if (code !== 'leader_epoch_stale') await this.db.transaction(async c => {
   await appendEvent(c, a, activation.projectId, 'leader_plan_failed', { code, reason: redactPublicString(reason, 160), epoch: activation.epoch, holder: activation.holder, mailbox_cursor: activation.resumeCursor });
  }).catch(() => {});
  this.logger.warn('leader_plan_failed', { project_id: activation.projectId, code, reason, epoch: activation.epoch });
 }

 private async tryWithControlLock<T>(scope: string, fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
  const lockKey = JSON.stringify([this.db.schema, scope]);
  const client = await this.db.pool.connect();
  let acquired = false;
  try {
   const res = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [lockKey]);
   acquired = Boolean(res.rows[0]?.locked);
   if (!acquired) return { ran: false };
   return { ran: true, value: await fn() };
  } finally {
   if (acquired) {
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]).catch(() => {});
   }
   client.release();
  }
 }

 /**
  * One review tick over settled member attempts that have no review journal entry yet. A settled
  * agent is never accepted implicitly: only the leader port's decision writes `leader_accepted`.
  */
 async tickLeaderReview(owner: string, tenant?: string): Promise<ReviewOutcome[]> {
  const reviewer = this.leaderPlanner;
  if (!reviewer) return [];
  // A journaled acceptance is authoritative: repair a projection that lost it before reviewing anything new.
  const repairedRes = await this.tryWithControlLock(`leader-review-repair:${tenant ?? '*'}`, () =>
   reapplyLostAcceptances(this, tenantLaneActor, { owner, ...(tenant === undefined ? {} : { tenant }) }),
  );
  if (repairedRes.ran && repairedRes.value.length) {
   this.logger.warn('leader_acceptance_reapplied', { count: repairedRes.value.length, repairs: repairedRes.value.map(entry => `${entry.project_id}/${entry.workitem_id}`) });
  }
  const rows = (await this.db.query(`SELECT a.tenant_id, a.id AS attempt_id, b.project_id, b.workitem_id FROM attempts a
    JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
    WHERE ($1::text IS NULL OR a.tenant_id=$1) AND a.phase='succeeded' AND NOT a.writable AND b.role='member'
     AND NOT EXISTS (SELECT 1 FROM project_events e WHERE e.tenant_id=a.tenant_id AND e.project_id=b.project_id AND e.kind='leader_review' AND e.data->>'attempt_id'=a.id)
    ORDER BY a.created_at, a.id`, [tenant ?? null])).rows;
  const outcomes: ReviewOutcome[] = [];
  for (const row of rows) {
   const tenantId = String(row.tenant_id), projectId = String(row.project_id), workitemId = String(row.workitem_id), attemptId = String(row.attempt_id);
   if (isReservedSystemWorkitem(workitemId)) continue;
   const locked = await this.tryWithControlLock(`leader-review:${tenantId}:${attemptId}`, async () => {
    const projection = (await this.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenantId, projectId])).rows[0]?.data as ProjectProjection | undefined;
    // A review must never resurrect an accepted item; only unreviewed, unaccepted work enters here.
    if (!projection?.workitems?.some(item => item.id === workitemId && !item.accepted)) return null;
    const a: Audit = { tenant: tenantId, actor: 'leader-lane', correlation: id() };
    return reviewSettledResult(this, a, leaderLaneActor(tenantId, projectId), { project_id: projectId, workitem_id: workitemId, attempt_id: attemptId, reviewer, owner });
   });
   if (locked.ran && locked.value) outcomes.push(locked.value);
  }
  return outcomes;
 }

 async tickPostDeliveryReflections(owner: string, tenant?: string): Promise<{ scheduled: number; settled: number }> {
  const locked = await this.tryWithControlLock(`post-delivery-reflections:${tenant ?? '*'}`, async () => {
   const settled = await settleReflectionsPort(this, { owner, ...(tenant === undefined ? {} : { tenant }) });
   const res = await tickReflectionsPort(this, { owner, ...(tenant === undefined ? {} : { tenant }) });
   return { scheduled: res.scheduled, settled };
  });
  return locked.ran ? locked.value : { scheduled: 0, settled: 0 };
 }

 async tickWorkerFailureReflections(owner: string, tenant?: string): Promise<{ scheduled: number; reportedDirect: number; settled: number }> {
  const locked = await this.tryWithControlLock(`worker-failure-reflections:${tenant ?? '*'}`, async () => {
   const settled = await settleFailureReflectionsPort(this, { owner, ...(tenant === undefined ? {} : { tenant }) });
   const res = await tickFailureReflectionsPort(this, { owner, ...(tenant === undefined ? {} : { tenant }) });
   return { scheduled: res.scheduled, reportedDirect: res.reportedDirect, settled };
  });
  return locked.ran ? locked.value : { scheduled: 0, reportedDirect: 0, settled: 0 };
 }

 async tickLeaderDeliveries(owner: string, tenant?: string): Promise<{ created: number; settled: number }> {
  const locked = await this.tryWithControlLock(`leader-deliveries:${tenant ?? '*'}`, async () => {
   const settled = await settleDeliveriesPort(this, { owner, ...(tenant === undefined ? {} : { tenant }) });
   const res = await tickDeliveriesPort(this, { owner, ...(tenant === undefined ? {} : { tenant }) });
   return { created: res.created, settled };
  });
  return locked.ran ? locked.value : { created: 0, settled: 0 };
 }

 async tickTeamDreams(owner: string, tenant?: string): Promise<{ scheduled: number; skipped: number; settled: number; merges_scheduled: number; merges_settled: number }> {
  const locked = await this.tryWithControlLock(`team-dreams:${tenant ?? '*'}`, async () => {
   const settled = await settleDreamsPort(this, { owner, ...(tenant === undefined ? {} : { tenant }) });
   const res = await tickDreamsPort(this, { owner, ...(tenant === undefined ? {} : { tenant }) });
   const mergesSettled = await settleMergesPort(this, { owner, ...(tenant === undefined ? {} : { tenant }) });
   const mergesRes = await tickMergesPort(this, { owner, ...(tenant === undefined ? {} : { tenant }) });
   return { scheduled: res.scheduled, skipped: res.skipped, settled, merges_scheduled: mergesRes.scheduled, merges_settled: mergesSettled };
  });
  return locked.ran ? locked.value : { scheduled: 0, skipped: 0, settled: 0, merges_scheduled: 0, merges_settled: 0 };
 }

 async tickTeamMerges(owner: string, tenant?: string): Promise<{ scheduled: number; deferred: number; settled: number }> {
  const locked = await this.tryWithControlLock(`team-merges:${tenant ?? '*'}`, async () => {
   const settled = await settleMergesPort(this, { owner, ...(tenant === undefined ? {} : { tenant }) });
   const res = await tickMergesPort(this, { owner, ...(tenant === undefined ? {} : { tenant }) });
   return { scheduled: res.scheduled, deferred: res.deferred, settled };
  });
  return locked.ran ? locked.value : { scheduled: 0, deferred: 0, settled: 0 };
 }

 /**
  * Self-healing reclaim, independent of any new claim: an expired lease must never wait for the
  * dispatch budget it is itself holding. Runs before the ready set so capacity is correct in-tick.
  */
 async tickExpiredLeases(tenant?: string): Promise<ReclaimedLease[]> {
  const reclaimed = await reclaimExpiredLeases(this.db, tenant);
  if (reclaimed.length) this.logger.warn('execution_lease_reclaimed', { count: reclaimed.length, leases: reclaimed.map(entry => entry.lease_id) });
  return reclaimed;
 }

 /** One dispatch tick per project: dependency reconciliation plus the controlled ready set. */
 async tickReadyDispatch(owner: string, tenant?: string, projectIds?: string[]): Promise<DispatchOutcome[]> {
  await this.tickExpiredLeases(tenant);
  const rows = (
   await this.db.query(
    `SELECT tenant_id, id FROM project_projections
     WHERE ($1::text IS NULL OR tenant_id=$1)
       AND ($2::text[] IS NULL OR id=ANY($2))
       AND ($2::text[] IS NOT NULL OR COALESCE(data->>'lifecycle', 'active')='active')
     ORDER BY id`,
    [tenant ?? null, projectIds ?? null],
   )
  ).rows;
  const outcomes: DispatchOutcome[] = [];
  for (const row of rows) {
   const projectTenant = String(row.tenant_id), projectId = String(row.id);
   try {
    outcomes.push(await dispatchReadySet(this, { tenant: projectTenant, actor: 'leader-lane', correlation: id() }, leaderLaneActor(projectTenant, projectId), { project_id: projectId, owner }));
   } catch (error) {
    const code = error instanceof DomainError ? error.code : error instanceof Error ? error.message : 'dispatch_failed';
    this.logger.warn('dispatch_failed', { project_id: projectId, code });
   }
  }
  return outcomes;
 }

 override async processCustomOutbox(job:DbRow,owner:string):Promise<boolean> {
  if(job.kind==='ConversationDecision') {
   const data=job.payload as {conversation_id:string;message_id:string;actor:Actor};
   await this.enqueueConversationDecision(job,owner,data);
   return true;
  }
  // A user turn taken while a Leader holds the floor: forward it into the project mailbox and complete.
  if(job.kind==='ForwardLeaderMessage') {
   const data=job.payload as {conversation_id:string;message_id:string;handoff_id:string;project_id:string;text:string;attachment_ids?:string[];actor:Actor};
   await forwardUserMessageToLeader(this,data.actor,{conversationId:data.conversation_id,messageId:data.message_id,handoffId:data.handoff_id,projectId:data.project_id,text:data.text,attachmentIds:data.attachment_ids??[]});
   await finishOutbox(this.db,job,owner,'done');
   return true;
  }
  if(job.kind!=='ScheduleAssignment')return false;
  const data=job.payload as {project_id:string;workitem_id:string;work_revision:number;member_id:string;command_id:string};
  const a={tenant:String(job.tenant_id),actor:'scheduler',correlation:String(job.correlation_id)};
  let lane:DbRow|null=null;
  try {
   const role=(await this.db.query('SELECT role FROM members WHERE tenant_id=$1 AND id=$2',[a.tenant,data.member_id])).rows[0]?.role;
   lane=await this.claimLeader(a,data.project_id,owner,30000,role==='leader'?'direct_execution':'decision');
   await this.assign(a,data.project_id,{member_id:data.member_id,workitem_id:data.workitem_id,work_revision:data.work_revision,holder:owner,leader_epoch:Number(lane.epoch),request_id:data.command_id,idempotent_if_running:true});
   if(role!=='leader')await this.finishLeader(a,data.project_id,owner,Number(lane.epoch),String(lane.mailbox_cursor));lane=null;
   await finishOutbox(this.db,job,owner,'done');
  } catch(error) {
   if(lane)await this.finishLeader(a,data.project_id,owner,Number(lane.epoch),String(lane.mailbox_cursor)).catch(()=>{});
   const reason=error instanceof Error?error.message:'assignment_failed';
   const transient=['leader_lane_busy','approval_required','approval_scope_mismatch','policy_unproven','permission_unconfigured','recovery_waiting_original_member','concurrency_budget_exhausted'].includes(reason);
   await finishOutbox(this.db,job,owner,transient?'pending':'dead',reason);
   await this.db.transaction(async c=>{
    await appendEvent(c,a,data.project_id,'AssignmentWaiting',{reason,workitem_id:data.workitem_id});
    await appendEvent(c,a,data.project_id,'run.blocked',{workitem_id:data.workitem_id,reason_code:reason,reason:redactPublicString(reason,120),command_id:data.command_id,next_action:transient?'wait_and_retry':'requires_owner_action'});
   });
  }
  return true;
 }

 /** Admit-only: enqueue the conversation decision and return, so revoke/reconcile/lease ticks are never blocked. */
 private async enqueueConversationDecision(job:DbRow,owner:string,data:{conversation_id:string;message_id:string;actor:Actor}):Promise<void> {
  const key=`${String(job.tenant_id)}:${data.message_id}`;
  if(this.decisionsInFlight.has(key)) {await finishOutbox(this.db,job,owner,'pending','decision_already_in_flight');return;}
  const deadlineMs=this.modelQueue.stats.deadlineMs,label='conversation_decision';
  await extendOutboxClaim(this.db,job,owner,deadlineMs+5000);
  const admitted=this.modelQueue.run(signal=>processConversationDecision(this,data.actor,{conversationId:data.conversation_id,messageId:data.message_id},{signal}),{label,deadlineMs});
  const settled=admitted
   .then(()=>finishOutbox(this.db,job,owner,'done'))
   .catch(error=>this.failConversationDecision(job,owner,error))
   .catch(error=>{this.logger.warn('decision_ack_failed',{outbox_id:String(job.id),message_id:data.message_id,reason:error instanceof Error?error.message:'unknown'});})
   .finally(()=>{this.decisionsInFlight.delete(key);});
  this.decisionsInFlight.set(key,settled);
 }

 /** A full queue is retried later; a decision that ran and failed keeps the existing fallback reply. */
 private async failConversationDecision(job:DbRow,owner:string,error:unknown):Promise<void> {
  const code=error instanceof ModelQueueError?error.code:'decision_failed';
  const reason=error instanceof Error?error.message:code;
  if(code==='model_queue_full'||code==='model_timeout') {await finishOutbox(this.db,job,owner,'pending',code);return;}
  await finishOutbox(this.db,job,owner,'dead',reason);
 }
 async proposeOperation(tenant:string,worker:string,input:{lease_id:string;claim_generation:number;effect_id:string;tool_call_id:string;payload_digest:string;args:Record<string,unknown>;fence:Fence}):Promise<{disposition:string;receipt:unknown}> {
  const prepared=await this.db.transaction(async c=>{
   // The lock order is shared with revocation: global, project, then execution/effect rows.
   const peek=(await c.query('SELECT project_id FROM logical_effects WHERE tenant_id=$1 AND id=$2',[tenant,input.effect_id])).rows[0];requireRule(peek,'effect_not_found');
   const policies=await this.lockPolicies(c,tenant,String(peek.project_id));
   const owned=await this.ownedLease(c,tenant,worker,input.lease_id,input.claim_generation);
   await this.checkExecutionFence(c,tenant,owned,input.fence);
   // Same policy lock as revocation: an unconfirmed barrier blocks the dispatch_committed row itself.
   requireRule(!policies.global.barrier&&!policies.project.barrier,'revocation_barrier');
   await lockScope(c,tenant,`effect:${input.effect_id}`);
   const effect=(await c.query('SELECT * FROM logical_effects WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenant,input.effect_id])).rows[0];requireRule(effect,'effect_not_found');
   requireRule(effect.execution_intent_id===owned.binding.id&&effect.project_id===owned.binding.project_id,'effect_outside_binding');
   requireRule(effect.payload_digest===input.payload_digest&&digest({action:effect.action,target:effect.target,args:input.args})===effect.payload_digest,'effect_payload_conflict');
   const invocation=(await c.query('SELECT effect_id FROM effect_invocations WHERE tenant_id=$1 AND attempt_id=$2 AND tool_call_id=$3',[tenant,owned.attempt.id,input.tool_call_id])).rows[0];
   requireRule(!invocation||invocation.effect_id===input.effect_id,'invocation_effect_conflict');
   await c.query('INSERT INTO effect_invocations(tenant_id,attempt_id,tool_call_id,effect_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[tenant,owned.attempt.id,input.tool_call_id,input.effect_id]);
   const proposal=proposeEffect(this.effectFrom(effect),input.payload_digest);
   if(proposal.disposition!=='admit')return {effect,disposition:proposal.disposition,receipt:proposal.receipt};
   requireRule(effect.plan_digest===owned.manifest.plan_digest,'effect_plan_stale');
   const a={tenant,actor:worker,correlation:String(owned.attempt.correlation_id)};
   requireRule(this.tools.profile.fixture||this.toolAdmission,'external_tool_admission_unverified');
   const facts=this.tools.profile.fixture?{inScope:true,withinBudget:true,platformAllowed:true,resourceLeaseValid:true}:await this.toolAdmission!.read(c,{tenant,projectId:String(effect.project_id),bindingId:String(owned.binding.id),attemptId:String(owned.attempt.id),action:String(effect.action),target:String(effect.target),payload:effect.payload as Record<string,unknown>});
   const effectiveApproval=await this.checkAuthorization(c,a,String(effect.project_id),{planDigest:String(effect.plan_digest),policyVersion:owned.manifest.policy_version,globalEpoch:owned.manifest.global_epoch,projectEpoch:owned.manifest.project_epoch,action:String(effect.action),target:String(effect.target),...facts});
   const conflict=await c.query("SELECT id FROM logical_effects WHERE tenant_id=$1 AND target=$2 AND id<>$3 AND state IN ('admitted','possibly_dispatched','quarantined')",[tenant,effect.target,effect.id]);requireRule(!conflict.rowCount,'conflicting_target_unknown');
   if(effect.action==='submit_job') {
    const args=effect.payload as {spec_digest?:unknown;lease_id?:unknown;predecessor_job?:string};requireRule(typeof args.spec_digest==='string'&&typeof args.lease_id==='string','job_spec_or_lease_missing');
    await c.query("INSERT INTO job_handles(tenant_id,id,project_id,workitem_id,platform,namespace,request_key,origin_attempt,predecessor_job,desired_state,observed_state,lease_ref,reconciliation_state,data,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,'default',$2,$6,$7,'running','unknown',$8,'unknown',$9,$10,$11) ON CONFLICT(tenant_id,id) DO NOTHING",[tenant,effect.id,effect.project_id,owned.binding.workitem_id,this.tools.profile.backend,owned.attempt.id,args.predecessor_job??null,args.lease_id,{source_revision:0,lease_state:facts.resourceLeaseValid?'valid':'unknown'},worker,a.correlation]);
   }
   if(effect.action==='stop_job'||effect.action==='release_lease')await c.query("UPDATE job_handles SET desired_state='stopped',data=data||$4::jsonb,revision=revision+1 WHERE tenant_id=$1 AND project_id=$2 AND external_job_id=$3",[tenant,effect.project_id,effect.target,effect.action==='release_lease'?{desired_lease_state:'released'}:{}]);
   await c.query("UPDATE logical_effects SET state='admitted',revision=revision+1 WHERE tenant_id=$1 AND id=$2",[tenant,effect.id]);
   await c.query("INSERT INTO operations(tenant_id,id,effect_id,request_key,state,envelope,actor_id,correlation_id) VALUES($1,$2,$3,$3,'dispatch_committed',$4,$5,$6)",[tenant,id(),effect.id,{attempt_id:owned.attempt.id,fence:input.fence,approval_ref:effectiveApproval?.id??null,policy_version:owned.manifest.policy_version,global_epoch:owned.manifest.global_epoch,project_epoch:owned.manifest.project_epoch},worker,a.correlation]);
   await appendEvent(c,a,String(effect.project_id),'OperationAdmitted',{effect_id:effect.id});return {effect,disposition:'dispatch',receipt:null};
  });
  if(prepared.disposition!=='dispatch')return {disposition:prepared.disposition,receipt:prepared.receipt};
  const effect=prepared.effect;
  // A revocation that committed before this check freezes even a crash-recovered, admitted operation.
  const allowed=await this.db.transaction(async c=>{
   const p=await this.lockPolicies(c,tenant,String(effect.project_id));return !p.global.barrier&&!p.project.barrier&&p.global.fresh&&p.project.fresh;
  });
  let result:AdapterResult;
  if(!allowed)result={status:'outcome_unknown',reason:'revoked_after_admission_do_not_resend'};
  else {
   try {result=await this.tools.execute(this.toolInput(effect));}
   catch {result={status:'outcome_unknown',reason:'tool_transport_uncertain'};}
  }
  await this.recordToolResult(effect,result);
  return {disposition:result.status,receipt:result.status==='confirmed'?result.receipt:{reason:result.reason}};
 }
 toolInput(e:DbRow):{tenant:string;projectId:string;effectId:string;action:string;target:string;payload:Record<string,unknown>} {return {tenant:String(e.tenant_id),projectId:String(e.project_id),effectId:String(e.id),action:String(e.action),target:String(e.target),payload:e.payload as Record<string,unknown>};}
 async recordToolResult(effect:DbRow,result:AdapterResult,evidence:UnknownEvidence|null=null):Promise<void> {
  await this.db.transaction(async c=>{
   await lockScope(c,String(effect.tenant_id),`effect:${effect.id}`);
   const current=(await c.query('SELECT state FROM logical_effects WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[effect.tenant_id,effect.id])).rows[0];
   if(current?.state==='confirmed')return;
   await c.query('UPDATE logical_effects SET state=$3,receipt=$4,revision=revision+1 WHERE tenant_id=$1 AND id=$2',[effect.tenant_id,effect.id,result.status==='confirmed'?'confirmed':result.status==='outcome_unknown'?'possibly_dispatched':'rejected',result.status==='confirmed'?result.receipt:null]);
   await c.query('UPDATE operations SET state=$3,receipt=$4,unknown_reason=$5,evidence=$6,revision=revision+1 WHERE tenant_id=$1 AND effect_id=$2',[effect.tenant_id,effect.id,result.status==='conflict'||result.status==='capability_unavailable'?'rejected':result.status,result.status==='confirmed'?result.receipt:null,result.status==='confirmed'?null:result.reason,evidence]);
   if(result.status==='confirmed'&&result.receipt.job) {
    const job=result.receipt.job as import('@harness/adapters').JobObservation;
    const operation=(await c.query('SELECT envelope FROM operations WHERE tenant_id=$1 AND effect_id=$2',[effect.tenant_id,effect.id])).rows[0];
    const attemptId=operation?.envelope?.attempt_id;
    const binding=(await c.query('SELECT b.* FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation WHERE a.tenant_id=$1 AND a.id=$2',[effect.tenant_id,attemptId])).rows[0];
    requireRule(binding&&job.requestKey&&job.externalJobId,'job_receipt_invalid');
    if(effect.action==='submit_job')await c.query("INSERT INTO job_handles(tenant_id,id,project_id,workitem_id,platform,namespace,external_job_id,request_key,origin_attempt,predecessor_job,desired_state,observed_state,observed_at,lease_ref,reconciliation_state,data,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$2,$8,$9,'running',$10,$11,$12,'observed',$13,'gateway',$14) ON CONFLICT(tenant_id,id) DO UPDATE SET external_job_id=excluded.external_job_id,observed_state=excluded.observed_state,observed_at=excluded.observed_at,lease_ref=excluded.lease_ref,reconciliation_state=excluded.reconciliation_state,data=excluded.data,revision=job_handles.revision+1",[effect.tenant_id,job.requestKey,effect.project_id,binding.workitem_id,this.tools.profile.backend,'default',job.externalJobId,attemptId,(effect.payload as {predecessor_job?:string}).predecessor_job??null,job.state,job.observedAt,job.lease.id,{source_revision:job.sourceRevision,lease_state:job.lease.state},effect.correlation_id]);
    else if(effect.action==='stop_job'||effect.action==='release_lease')await c.query("UPDATE job_handles SET desired_state='stopped',observed_state=$3,observed_at=$4,data=data||$5::jsonb,revision=revision+1 WHERE tenant_id=$1 AND external_job_id=$2",[effect.tenant_id,job.externalJobId,job.state,job.observedAt,{source_revision:job.sourceRevision,lease_state:job.lease.state}]);
   }
   const invocation=(await c.query('SELECT tool_call_id FROM effect_invocations WHERE tenant_id=$1 AND effect_id=$2 ORDER BY created_at DESC LIMIT 1',[effect.tenant_id,effect.id])).rows[0];
   const observed={effect_id:String(effect.id),tool_call_id:invocation?.tool_call_id??null,status:result.status,outcome:result.status==='confirmed'?'confirmed':result.status==='outcome_unknown'?'outcome_unknown':'rejected',reason:result.status==='confirmed'?null:redactPublicString(String(result.reason??'unknown'),120)};
   await appendEvent(c,{tenant:String(effect.tenant_id),actor:'gateway',correlation:String(effect.correlation_id)},String(effect.project_id),'OperationObserved',{effect_id:effect.id,status:result.status});
   await appendEvent(c,{tenant:String(effect.tenant_id),actor:'gateway',correlation:String(effect.correlation_id)},String(effect.project_id),'operation.observed',observed);
  });
 }
 async reconcileEffect(tenant:string,effectId:string):Promise<{disposition:string;receipt:unknown}> {
  const e=(await this.db.query('SELECT * FROM logical_effects WHERE tenant_id=$1 AND id=$2',[tenant,effectId])).rows[0];requireRule(e,'effect_not_found');
  if(e.state==='confirmed')return {disposition:'confirmed',receipt:e.receipt};
  requireRule(['admitted','possibly_dispatched','quarantined'].includes(String(e.state)),'effect_not_unknown');
  const result=await this.tools.reconcile(this.toolInput(e));
  if(result.status==='not_found') {
   const decision=resolveUnknown(result.evidence??{kind:'not_found'},Date.now(),false);
   if(decision==='terminal_not_accepted') {
    await this.recordToolResult(e,{status:'rejected',reason:'external_terminal_not_accepted'},result.evidence??null);
    return {disposition:'rejected',receipt:{evidence:result.evidence}};
   }
   // Negative observations never reset an admitted effect to planned or allocate a new request key.
   await this.recordToolResult(e,{status:'outcome_unknown',reason:'negative_read_not_terminal'},result.evidence??null);
   return {disposition:'quarantine',receipt:null};
  }
  if(result.status==='capability_unavailable')return {disposition:'quarantine',receipt:{reason:'reconciliation_capability_unavailable'}};
  await this.recordToolResult(e,result);return {disposition:result.status,receipt:result.status==='confirmed'?result.receipt:null};
 }
 async reconcileAll():Promise<number> {
  const commands=(await this.db.query("SELECT tenant_id,id FROM commands WHERE status='outcome_unknown' ORDER BY created_at LIMIT 50")).rows;
  for(const row of commands)try{await this.reconcileCommand(String(row.tenant_id),String(row.id));}catch{await this.db.query("UPDATE commands SET unknown_reason='reconciliation_failed',revision=revision+1 WHERE tenant_id=$1 AND id=$2",[row.tenant_id,row.id]);}
  const effects=(await this.db.query("SELECT tenant_id,id FROM logical_effects WHERE command_id IS NULL AND state IN ('admitted','possibly_dispatched','quarantined') ORDER BY created_at LIMIT 50")).rows;
  for(const row of effects)try{await this.reconcileEffect(String(row.tenant_id),String(row.id));}catch{await this.db.query("UPDATE logical_effects SET state='quarantined',revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND state<>'confirmed'",[row.tenant_id,row.id]);}return commands.length+effects.length;
 }
}
