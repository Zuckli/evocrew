import { createHash } from 'node:crypto';
import { Database, appendEvent, appendOutbox, id, lockScope, planeProjectIdOf, type Audit, type DbRow, type PoolClient } from '@harness/db';
import { Repository, digest } from '../../../packages/db/src/repository.js';
import { authorize, requireRule, transitionCommand, type Approval, type Policy, type CommandStatus, type AdmissionRequest, validateDag } from '@harness/domain';
import { commandSchema, type Actor, type CommandInput, type ProjectProjection, type SnapshotRef } from '@harness/contracts';
import type { AdapterCommand, AdapterResult, PmAdapter, ToolAdapter, ObjectStore } from '../../../packages/adapters/src/ports.js';
import type { RationaleEnhancer } from './decisions.js';
import type { ConfiguredSuperagent } from './superagent.js';
import { detectUnblocked } from './leader/activation.js';
import { maxActiveAttempts } from './dispatch/ready-set.js';
import type { LeaderPlanner } from './leader/planner.js';
import { createModuleContext, type HarnessClock, type HarnessLogger, type ModuleContext, type ModuleContextOptions } from './context.js';
import type { ModelQueue } from './model-queue.js';
export interface ToolAdmissionFacts {inScope:boolean;withinBudget:boolean;platformAllowed:boolean;resourceLeaseValid:boolean}
/** Reads authoritative, current resource/scope/budget projections in the short admission transaction; no external I/O. */
export interface ToolAdmissionStore {read(tx:PoolClient,input:{tenant:string;projectId:string;bindingId:string;attemptId:string;action:string;target:string;payload:Record<string,unknown>}):Promise<ToolAdmissionFacts>}
export interface HarnessOptions extends ModuleContextOptions { toolAdmission?:ToolAdmissionStore;defaultRuntime?:NonNullable<ProjectProjection['runtime']>;policyFreshnessMs?: number; rationaleEnhancer?: RationaleEnhancer; superagent?: ConfiguredSuperagent; leaderPlanner?: LeaderPlanner; leaderLaneTtlMs?: number; /** Total concurrent attempts a project may run, across every harness replica; defaults to MAX_ACTIVE_ATTEMPTS. */ maxActiveAttempts?: number }
const leaderLaneTtl=(value:number|undefined):number|null=>{if(value===undefined)return null;if(!Number.isSafeInteger(value)||value<1||value>120000)throw new Error('leaderLaneTtlMs must be an integer between 1 and 120000');return value;};
/** One budget for the whole deployment: the value is enforced against the database, never per process. */
const concurrencyBudget=(value:number|undefined):number=>{const resolved=value??maxActiveAttempts();requireRule(Number.isInteger(resolved)&&resolved>=1&&resolved<=16,'max_active_attempts_invalid');return resolved;};
export const audit = (actor:Actor, correlation=id()): Audit => ({tenant:actor.tenant,actor:actor.id,correlation});
export class HarnessCore {
 /** Constructor-injected module context: every module reads its ports (repo/pm/objects/jobs/clock/logger/modelQueue) from here. */
 readonly ctx: ModuleContext;
 readonly db: Database; readonly repo: Repository; readonly pm: PmAdapter; readonly tools: ToolAdapter; readonly objects:ObjectStore; readonly policyFreshnessMs:number;readonly toolAdmission:ToolAdmissionStore|undefined;readonly defaultRuntime:HarnessOptions['defaultRuntime'];readonly rationaleEnhancer:RationaleEnhancer|undefined;readonly superagent:ConfiguredSuperagent|undefined;readonly leaderPlanner:LeaderPlanner|undefined;readonly leaderLaneTtlMs:number|null;readonly maxActiveAttempts:number;
 constructor(options:HarnessOptions) {
  this.ctx=createModuleContext(options);
  this.db=this.ctx.db;this.repo=this.ctx.repo;this.pm=this.ctx.pm;this.tools=this.ctx.tools;this.objects=this.ctx.objects;
  this.defaultRuntime=options.defaultRuntime;this.toolAdmission=options.toolAdmission;this.rationaleEnhancer=options.rationaleEnhancer;this.superagent=options.superagent;this.policyFreshnessMs=options.policyFreshnessMs??900000;
  this.leaderPlanner=options.leaderPlanner;this.leaderLaneTtlMs=leaderLaneTtl(options.leaderLaneTtlMs);this.maxActiveAttempts=concurrencyBudget(options.maxActiveAttempts);
 }
 /**
  * Lease for one activation. It must outlive the model task it guards, otherwise a slow but
  * legitimate plan would be fenced as stale, so by default it tracks the task deadline plus slack.
  */
 leaderLaneLeaseMs(modelDeadlineMs:number):number{return this.leaderLaneTtlMs??Math.min(120000,modelDeadlineMs+5000);}
 get clock():HarnessClock {return this.ctx.clock;}
 get logger():HarnessLogger {return this.ctx.logger;}
 get jobs():ModuleContext['jobs'] {return this.ctx.jobs;}
 get modelQueue():ModelQueue {return this.ctx.modelQueue;}
 async project(c:PoolClient,tenant:string,projectId:string):Promise<DbRow & {data:ProjectProjection}> {
  const r=await c.query('SELECT * FROM project_projections WHERE tenant_id=$1 AND id=$2',[tenant,projectId]); requireRule(r.rows[0],'project_not_found'); return r.rows[0] as DbRow & {data:ProjectProjection};
 }
 async lockPolicies(c:PoolClient,tenant:string,projectId:string):Promise<{global:Policy;project:Policy}> {
  await lockScope(c,tenant,'policy:*'); if(projectId!=='*') await lockScope(c,tenant,`policy:${projectId}`);
  const result=await c.query('SELECT * FROM policy_projections WHERE tenant_id=$1 AND scope=ANY($2) ORDER BY scope FOR UPDATE',[tenant,['*',projectId]]);
  const convert=(r:DbRow|undefined):Policy=>({mode:(r?.mode??null) as Policy['mode'],version:Number(r?.version??0),epoch:Number(r?.epoch??0),barrier:Boolean(r?.barrier),confirmed:Boolean(r?.confirmed),fresh:Boolean(r?.fresh)&&Date.now()-new Date(String(r?.observed_at)).getTime()<this.policyFreshnessMs});
  return {global:convert(result.rows.find(r=>r.scope==='*')),project:convert(result.rows.find(r=>r.scope===projectId))};
 }
 async approval(c:PoolClient,tenant:string,projectId:string,planDigest:string):Promise<Approval|null> {
  const r=await c.query("SELECT data FROM approvals WHERE tenant_id=$1 AND project_id=$2 AND plan_digest=$3 AND pm_confirmed ORDER BY created_at DESC LIMIT 1",[tenant,projectId,planDigest]);
  return (r.rows[0]?.data as Approval|undefined)??null;
 }
 async checkAuthorization(c:PoolClient,a:Audit,projectId:string,request:Omit<AdmissionRequest,'now'>):Promise<Approval|null> {
  requireRule(this.pm.profile.protectedPolicy&&this.pm.profile.conditionalWrites,'pm_capability_unverified');
  const p=await this.lockPolicies(c,a.tenant,projectId); const approved=await this.approval(c,a.tenant,projectId,request.planDigest);
  authorize(p.global,p.project,approved,{...request,now:Date.now()});return approved;
 }
 async transition(c:PoolClient,a:Audit,commandId:string,status:CommandStatus,receipt:unknown=null,reason:string|null=null):Promise<void> {
  const r=await c.query('SELECT status FROM commands WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[a.tenant,commandId]); requireRule(r.rows[0],'command_not_found');
  transitionCommand(r.rows[0].status as CommandStatus,status);
  await c.query('UPDATE commands SET status=$3,receipt=$4,unknown_reason=$5,revision=revision+1 WHERE tenant_id=$1 AND id=$2',[a.tenant,commandId,status,receipt,reason]);
 }
 async mailbox(c:PoolClient,a:Audit,projectId:string,kind:string,payload:unknown,source:string,messageId:string):Promise<void> {
  await c.query('INSERT INTO mailbox(tenant_id,id,project_id,kind,payload,source,source_message_id,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(tenant_id,source,source_message_id) DO NOTHING',[a.tenant,id(),projectId,kind,payload,source,messageId,a.actor,a.correlation]);
 }
 async submit(actor:Actor,projectId:string,input:CommandInput,key:string):Promise<DbRow> {
  input=commandSchema.parse(input);
  if(input.kind==='CreateProject'&&!input.payload.runtime&&this.defaultRuntime)input=commandSchema.parse({...input,payload:{...input.payload,runtime:this.defaultRuntime}});
  requireRule(actor.role!=='worker','actor_cannot_command'); requireRule(key.length>0&&key.length<=200,'idempotency_key_required');
  requireRule(actor.projects.includes('*')||actor.projects.includes(projectId),'project_forbidden');
  const a=audit(actor),hash=digest(input);
  const prior=(await this.db.query('SELECT * FROM commands WHERE tenant_id=$1 AND project_id=$2 AND actor_id=$3 AND idempotency_key=$4',[a.tenant,projectId,a.actor,key])).rows[0];
  if(prior){requireRule(prior.payload_digest===hash,'idempotency_payload_conflict');return prior;}
  let verifiedAsset:{ref:SnapshotRef;producerAttempt:string|null;transferId:string|null}|null=null;
  if(input.kind==='RegisterAsset') {
   const source=(await this.db.query("SELECT a.id,a.snapshot_ref FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation WHERE a.tenant_id=$1 AND b.project_id=$2 AND NOT a.writable AND a.snapshot_ref->>'key'=$3 LIMIT 1",[a.tenant,projectId,input.payload.object_ref])).rows[0];
   const transfer=source?null:(await this.db.query("SELECT id,object_ref,data FROM asset_transfers WHERE tenant_id=$1 AND project_id=$2 AND object_ref->>'key'=$3 AND state IN ('verified','registration_pending') LIMIT 1",[a.tenant,projectId,input.payload.object_ref])).rows[0];
   requireRule(source||transfer,'asset_verification_required');
   const ref=(source?.snapshot_ref??transfer?.object_ref) as SnapshotRef,level=source?'V1':(transfer?.data as {validation_level?:string})?.validation_level;
   requireRule(input.payload.validation===level,'asset_validation_unproven');
   const bytes=await this.objects.get(ref);requireRule(bytes.length===ref.byte_length&&`sha256:${createHash('sha256').update(bytes).digest('hex')}`===ref.digest,'asset_integrity_mismatch');
   if(input.payload.digest!==undefined)requireRule(input.payload.digest===ref.digest,'asset_digest_conflict');
   verifiedAsset={ref,producerAttempt:source?String(source.id):null,transferId:transfer?String(transfer.id):null};
  }

  return this.db.transaction(async c=>{
   await lockScope(c,a.tenant,`command:${projectId}:${a.actor}:${key}`);
   const prior=await c.query('SELECT * FROM commands WHERE tenant_id=$1 AND project_id=$2 AND actor_id=$3 AND idempotency_key=$4',[a.tenant,projectId,a.actor,key]);
   if(prior.rows[0]) {requireRule(prior.rows[0].payload_digest===hash,'idempotency_payload_conflict');return prior.rows[0];}
   if(input.kind!=='CreateProject') await this.project(c,a.tenant,projectId);
   else {requireRule(actor.projects.includes('*')||actor.canCreateProjects===true,'project_creation_forbidden');requireRule(input.payload.user_choice==='new'&&typeof input.payload.team_id==='string','user_project_choice_required');const tRow=(await c.query('SELECT id,lifecycle FROM teams WHERE tenant_id=$1 AND id=$2',[a.tenant,input.payload.team_id])).rows[0];requireRule(tRow,'team_not_found');requireRule(tRow.lifecycle==='active','team_not_active');}
   if(['RevisePlan','AssignWorkItem','RecordResult'].includes(input.kind))requireRule((await this.project(c,a.tenant,projectId)).data.lifecycle==='active','project_not_active');
   if(input.kind==='RevisePlan') {const workitems=input.payload.workitems as ProjectProjection['workitems'];requireRule(new Set(workitems.map(w=>w.id)).size===workitems.length,'workitem_id_duplicate');validateDag(Object.fromEntries(workitems.map(w=>[w.id,w.dependencies])));}
   if(input.kind==='ReopenProject')requireRule(input.payload.user_choice==='reopen'&&['accepted','archived'].includes((await this.project(c,a.tenant,projectId)).data.lifecycle),'explicit_reopen_required');
   if(input.kind==='RecordResult') {
    const b=input.payload;
    requireRule(typeof b.attempt_id==='string'&&typeof b.workitem_id==='string'&&Array.isArray(b.evidence)&&b.evidence.length>0,'result_evidence_required');
    const attempt=(await c.query("SELECT a.recovery_cursor FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation WHERE a.tenant_id=$1 AND a.id=$2 AND b.project_id=$3 AND b.workitem_id=$4 AND a.phase='succeeded'",[a.tenant,b.attempt_id,projectId,b.workitem_id])).rows[0];
    requireRule(attempt&&b.evidence.every(ref=>attempt.recovery_cursor.evidence?.includes(ref)),'result_evidence_unconfirmed');
   }
   if(input.kind==='AcceptProject') {
    const active=(await c.query("SELECT a.id FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation WHERE a.tenant_id=$1 AND b.project_id=$2 AND a.writable",[a.tenant,projectId])).rowCount;
    const jobs=(await c.query("SELECT id FROM job_handles WHERE tenant_id=$1 AND project_id=$2 AND (observed_state NOT IN ('succeeded','failed','stopped') OR data->>'lease_state' IS DISTINCT FROM 'invalid')",[a.tenant,projectId])).rowCount;
    const effects=(await c.query("SELECT id FROM logical_effects WHERE tenant_id=$1 AND project_id=$2 AND state IN ('admitted','possibly_dispatched','quarantined')",[a.tenant,projectId])).rowCount;
    requireRule(!active&&!jobs&&!effects,'acceptance_active_or_unknown_resources');
   }
   if(input.kind==='RequestCancellation') {
    await this.lockPolicies(c,a.tenant,projectId);
    await c.query('UPDATE policy_projections SET barrier=true,epoch=epoch+1,revision=revision+1 WHERE tenant_id=$1 AND scope=$2',[a.tenant,projectId]);
   }
   const storedPayload=verifiedAsset?{...input.payload,digest:verifiedAsset.ref.digest,byte_length:verifiedAsset.ref.byte_length,object_version:verifiedAsset.ref.object_version,producer_attempt:verifiedAsset.producerAttempt,asset_transfer_id:verifiedAsset.transferId,verified_at:new Date().toISOString()}:input.payload;
   if(verifiedAsset?.transferId){const result=await c.query("UPDATE asset_transfers SET state='registration_pending',revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND object_ref=$3 AND state IN ('verified','registration_pending')",[a.tenant,verifiedAsset.transferId,verifiedAsset.ref]);requireRule(result.rowCount===1,'asset_transfer_changed');}
   const commandId=id();
   const result=await c.query("INSERT INTO commands(tenant_id,id,project_id,actor_id,idempotency_key,payload_digest,kind,payload,expected_revision,status,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'accepted',$10) RETURNING *",[a.tenant,commandId,projectId,a.actor,key,hash,input.kind,storedPayload,input.expected_revision??null,a.correlation]);
   await c.query("INSERT INTO logical_effects(tenant_id,id,project_id,execution_intent_id,step_id,action_generation,action,target,payload,payload_digest,plan_digest,state,command_id,actor_id,correlation_id) VALUES($1,$2,$3,$2,$4,1,$4,$3,$5,$6,'user_intent','planned',$2,$7,$8)",[a.tenant,commandId,projectId,input.kind,storedPayload,hash,a.actor,a.correlation]);
   await appendOutbox(c,a,commandId,1,'PMCommand',{command_id:commandId});
   const mailboxPayload: Record<string, unknown> = {
    command_id: commandId,
    kind: input.kind,
    ...(input.kind === 'Message' ? { text: input.payload.text } : {}),
    ...(input.kind === 'CreateProject'
     ? {
        name: input.payload.name,
        ...(input.payload.description ? { description: input.payload.description } : {}),
        ...(input.payload.initial_message ? { text: input.payload.initial_message } : {}),
       }
     : {}),
   };
   await this.mailbox(c,a,projectId,'UserCommandAccepted',mailboxPayload,'command',commandId);
   await appendEvent(c,a,projectId,'CommandAccepted',{command_id:commandId,status:'accepted'}); return result.rows[0]!;
  });
 }
 commandFrom(r:DbRow):AdapterCommand {return {tenant:String(r.tenant_id),projectId:String(r.project_id),id:String(r.id),actor:String(r.actor_id),kind:String(r.kind),payload:r.payload as Record<string,unknown>,expectedRevision:r.expected_revision as number|null};}
 async applyProjection(c:PoolClient,a:Audit,p:NonNullable<Extract<AdapterResult,{status:'confirmed'}>['projection']>):Promise<void> {
  await this.lockPolicies(c,a.tenant,p.projectId);
  const prior=(await c.query('SELECT source_revision,digest,stale_reason,data FROM project_projections WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[a.tenant,p.projectId])).rows[0];
  const planeProjectId=planeProjectIdOf(p.nativeRef);
  if(prior?.source_revision===p.sourceRevision) {
   if(prior.digest!==digest(p.data)){await c.query("UPDATE project_projections SET stale_reason='source_revision_digest_conflict',revision=revision+1 WHERE tenant_id=$1 AND id=$2",[a.tenant,p.projectId]);return;}
   if(prior.stale_reason==='source_revision_digest_conflict')return;
   await c.query('UPDATE project_projections SET observed_at=clock_timestamp(),stale_reason=NULL,plane_project_id=COALESCE($3,plane_project_id),revision=revision+1 WHERE tenant_id=$1 AND id=$2',[a.tenant,p.projectId,planeProjectId]);return;
  }
  const result=await c.query(`INSERT INTO project_projections(tenant_id,id,team_id,native_ref,plane_project_id,source_revision,digest,data,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(tenant_id,id) DO UPDATE SET source_revision=excluded.source_revision,digest=excluded.digest,data=excluded.data,plane_project_id=COALESCE(excluded.plane_project_id,project_projections.plane_project_id),revision=project_projections.revision+1,observed_at=clock_timestamp(),stale_reason=NULL WHERE project_projections.source_revision<excluded.source_revision RETURNING id`,[a.tenant,p.projectId,p.teamId,p.nativeRef,planeProjectId,p.sourceRevision,digest(p.data),p.data,a.actor,a.correlation]);
  if(result.rowCount) {
   await this.mailbox(c,a,p.projectId,'ProjectRevisionObserved',{source_revision:p.sourceRevision},'pm-revision',`${p.projectId}:${p.sourceRevision}`);
   await appendEvent(c,a,p.projectId,'ProjectRevisionObserved',{source_revision:p.sourceRevision});
   // A blocked item that becomes executable is one of the four leader wake reasons.
   for(const workitemId of detectUnblocked((prior?.data as ProjectProjection|undefined)?.workitems??[],p.data.workitems))await this.mailbox(c,a,p.projectId,'WorkItemUnblocked',{workitem_id:workitemId,from:'blocked',to:p.data.workitems.find(w=>w.id===workitemId)?.state??null},'pm-revision',`${p.projectId}:${p.sourceRevision}:unblocked:${workitemId}`);
   for(const work of p.data.workitems.filter(w=>w.state==='done'&&w.accepted)) {
    const candidates=(await c.query("SELECT * FROM bindings WHERE tenant_id=$1 AND project_id=$2 AND workitem_id=$3 AND state<>'released'",[a.tenant,p.projectId,work.id])).rows;
    for(const binding of candidates) {
     await lockScope(c,a.tenant,`binding:${binding.id}`);
     const active=(await c.query('SELECT id FROM attempts WHERE tenant_id=$1 AND binding_id=$2 AND writable',[a.tenant,binding.id])).rowCount;
     const jobs=(await c.query("SELECT id FROM job_handles WHERE tenant_id=$1 AND project_id=$2 AND workitem_id=$3 AND (observed_state NOT IN ('succeeded','failed','stopped') OR data->>'lease_state' IS DISTINCT FROM 'invalid')",[a.tenant,p.projectId,work.id])).rowCount;
     const unknown=(await c.query("SELECT id FROM logical_effects WHERE tenant_id=$1 AND execution_intent_id=$2 AND state IN ('admitted','possibly_dispatched','quarantined')",[a.tenant,binding.id])).rowCount;
     if(!active&&!jobs&&!unknown) {
      await c.query("UPDATE logical_effects SET state='cancelled',revision=revision+1 WHERE tenant_id=$1 AND execution_intent_id=$2 AND state='planned'",[a.tenant,binding.id]);
      await c.query("UPDATE bindings SET state='released',revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND generation=$3",[a.tenant,binding.id,binding.generation]);
     }
    }
   }

  }
 }
 async refreshPolicies(tenant?:string,scopes?:string[]):Promise<number> {
  requireRule(this.pm.profile.protectedPolicy,'pm_capability_unverified');
  const rows=(await this.db.query('SELECT * FROM policy_projections WHERE ($1::text IS NULL OR tenant_id=$1) AND ($2::text[] IS NULL OR scope=ANY($2))',[tenant??null,scopes??null])).rows;
  for(const row of rows) {
   const observed=await this.pm.readPolicy(String(row.tenant_id),String(row.scope));
   await this.db.transaction(async c=>{
    await this.lockPolicies(c,String(row.tenant_id),String(row.scope));
    const current=(await c.query('SELECT * FROM policy_projections WHERE tenant_id=$1 AND scope=$2 FOR UPDATE',[row.tenant_id,row.scope])).rows[0]!;
    if(!observed){await c.query('UPDATE policy_projections SET fresh=false WHERE tenant_id=$1 AND scope=$2',[row.tenant_id,row.scope]);return;}
    if(observed.version<Number(current.version))return;
    requireRule(observed.version!==Number(current.version)||observed.mode===current.mode,'policy_source_version_conflict');
    await c.query('UPDATE policy_projections SET mode=$3,version=$4,epoch=epoch+CASE WHEN version<>$4 THEN 1 ELSE 0 END,confirmed=true,fresh=true,observed_at=clock_timestamp(),revision=revision+1 WHERE tenant_id=$1 AND scope=$2',[row.tenant_id,row.scope,observed.mode,observed.version]);
   });
  }
  return rows.length;
 }
 async setPolicy(actor:Actor,scope:string,mode:Policy['mode'],expectedVersion:number,key:string,grant?:{liftBarrier:boolean;expectedEpoch:number}):Promise<DbRow> {
  requireRule(actor.canApprove&&actor.role!=='worker','approver_required'); requireRule(this.pm.profile.protectedPolicy,'pm_capability_unverified');
  if(scope!=='*')await this.refreshPolicies(actor.tenant,['*']);
  if(grant?.liftBarrier) {
   // Checked before any external write: a stale lift must not leave the PM and the projection divergent.
   const before=(await this.db.query('SELECT epoch FROM policy_projections WHERE tenant_id=$1 AND scope=$2',[actor.tenant,scope])).rows[0];
   requireRule(Number(before?.epoch)===grant.expectedEpoch,'revocation_epoch_changed');
  }
  const result=await this.pm.setPolicy({tenant:actor.tenant,scope,mode,expectedVersion,actor:actor.id,requestKey:key});
  const a=audit(actor);
  return this.db.transaction(async c=>{
   await this.lockPolicies(c,a.tenant,scope);
   const current=await c.query('SELECT * FROM policy_projections WHERE tenant_id=$1 AND scope=$2',[a.tenant,scope]);
   requireRule(!current.rows[0]||Number(current.rows[0].version)<=result.version,'policy_version_stale');
   if(grant?.liftBarrier)requireRule(Number(current.rows[0]?.epoch)===grant.expectedEpoch,'revocation_epoch_changed');
   const r=await c.query(`INSERT INTO policy_projections(tenant_id,scope,mode,version,confirmed,fresh,actor_id,correlation_id) VALUES($1,$2,$3,$4,true,true,$5,$6)
    ON CONFLICT(tenant_id,scope) DO UPDATE SET mode=excluded.mode,version=excluded.version,epoch=policy_projections.epoch+1,barrier=CASE WHEN $7 THEN false ELSE policy_projections.barrier END,confirmed=true,fresh=true,observed_at=clock_timestamp(),revision=policy_projections.revision+1 WHERE policy_projections.version<excluded.version RETURNING *`,[a.tenant,scope,result.mode,result.version,a.actor,a.correlation,grant?.liftBarrier??false]);
   const stored=r.rows[0]??current.rows[0]!;
   // Lifting is explicit and epoch-fenced: the barrier row is only confirmed for the epoch the UI saw.
   if(grant?.liftBarrier&&stored.barrier===false) {
    await c.query("UPDATE barriers SET state='confirmed' WHERE tenant_id=$1 AND scope=$2 AND state='revocation_pending'",[a.tenant,scope]);
    await appendEvent(c,a,scope,'RevocationLifted',{epoch:grant.expectedEpoch,policy_version:result.version,confirmed_by:a.actor});
   }
   return stored;
  });
 }
 async approve(actor:Actor,projectId:string,input:Approval,key:string):Promise<void> {
  requireRule(actor.canApprove&&actor.role!=='worker'&&input.actorType==='user'&&input.authorizedApprover,'approver_required');
  const observed=await this.pm.recordApproval({tenant:actor.tenant,projectId,approval:input,actor:actor.id,requestKey:key});
  const a=audit(actor);await this.db.transaction(async c=>{
   await this.lockPolicies(c,a.tenant,projectId); const p=await this.project(c,a.tenant,projectId); requireRule(p.data.plan_digest===input.planDigest,'approval_plan_stale');
   requireRule(digest(observed.approval)===digest(input),'approval_receipt_mismatch');
   await c.query('INSERT INTO approvals(tenant_id,id,project_id,plan_digest,policy_version,decision,expires_at,data,pm_confirmed,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,true,$9,$10) ON CONFLICT(tenant_id,id) DO NOTHING',[a.tenant,input.id,projectId,input.planDigest,input.policyVersion,input.decision,new Date(input.expiresAt),input,a.actor,a.correlation]);
   await c.query("UPDATE outbox SET next_retry_at=clock_timestamp() WHERE tenant_id=$1 AND kind='ScheduleAssignment' AND payload->>'project_id'=$2 AND state='pending'",[a.tenant,projectId]);
   await this.mailbox(c,a,projectId,'ApprovalRecorded',{approval_id:input.id},'approval',input.id); await appendEvent(c,a,projectId,'ApprovalRecorded',{approval_id:input.id,decision:input.decision});
  });
 }
 async revoke(actor:Actor,scope:string,key:string):Promise<DbRow> {
  requireRule(actor.canApprove&&actor.role!=='worker','approver_required');const a=audit(actor);
  return this.db.transaction(async c=>{
   await this.lockPolicies(c,a.tenant,scope);
   const existing=await c.query('SELECT * FROM barriers WHERE tenant_id=$1 AND command_id=$2',[a.tenant,key]);
   if(existing.rows[0])return {...existing.rows[0],in_flight:await this.inFlightDispatchesIn(c,a.tenant,scope)};
   const r=await c.query('UPDATE policy_projections SET barrier=true,epoch=epoch+1,revision=revision+1 WHERE tenant_id=$1 AND scope=$2 RETURNING epoch',[a.tenant,scope]);requireRule(r.rows[0],'policy_not_found');
   const barrierId=id(),epoch=Number(r.rows[0].epoch);
   const result=await c.query("INSERT INTO barriers(tenant_id,id,scope,epoch,state,command_id,actor_id,correlation_id) VALUES($1,$2,$3,$4,'revocation_pending',$5,$6,$7) RETURNING *",[a.tenant,barrierId,scope,epoch,key,a.actor,a.correlation]);
   await appendOutbox(c,a,barrierId,epoch,'RevokePolicy',{scope,barrier_id:barrierId,epoch});
   // Everything already past `dispatch_committed` may be in flight outside this system: the freeze can
   // stop new admissions but must show these and send them to reconciliation instead of implying a stop.
   const inFlight=await this.inFlightDispatchesIn(c,a.tenant,scope);
   await appendEvent(c,a,scope,'RevocationFrozen',{barrier_id:barrierId,epoch,pm_sync:'pending',in_flight:inFlight});return {...result.rows[0]!,in_flight:inFlight};
  });
 }
 /** Dispatches that already crossed the `dispatch_committed` linearization point and are not settled. */
 async inFlightDispatches(tenant:string,scope:string):Promise<Record<string,unknown>[]> {return this.inFlightDispatchesIn(this.db,tenant,scope);}
 async inFlightDispatchesIn(q:{query:(text:string,values?:unknown[])=>Promise<{rows:DbRow[]}>},tenant:string,scope:string):Promise<Record<string,unknown>[]> {
  const rows=(await q.query(`SELECT o.id AS operation_id,o.request_key,o.state AS operation_state,e.id AS effect_id,e.project_id,e.action,e.target,e.state AS effect_state,o.created_at
   FROM operations o JOIN logical_effects e ON e.tenant_id=o.tenant_id AND e.id=o.effect_id
   WHERE o.tenant_id=$1 AND o.state IN ('dispatch_committed','outcome_unknown') AND ($2='*' OR e.project_id=$2) ORDER BY o.created_at,o.id`,[tenant,scope])).rows;
  return rows.map(row=>({operation_id:String(row.operation_id),request_key:String(row.request_key),operation_state:String(row.operation_state),effect_id:String(row.effect_id),project_id:String(row.project_id),action:String(row.action),target:String(row.target),effect_state:String(row.effect_state),created_at:new Date(String(row.created_at)).toISOString(),possibly_in_flight:true}));
 }
 async recordPlaneExternalChange(change:import('@harness/adapters').PlaneExternalChange):Promise<boolean> {
  const a:Audit={tenant:change.tenant,actor:'plane-poll',correlation:change.id};
  return this.db.transaction(async c=>{
   await lockScope(c,a.tenant,`inbox:plane-poll:${change.id}`);await this.project(c,a.tenant,change.projectId);
   const payload={workitem_id:change.workitemId,kind:change.kind,...change.data};
   const previous=(await c.query('SELECT payload_digest FROM inbox WHERE tenant_id=$1 AND source=$2 AND message_id=$3',[a.tenant,'plane-poll',change.id])).rows[0];
   if(previous){requireRule(previous.payload_digest===digest(payload),'plane_external_event_conflict');return false;}
   const inserted=await c.query('INSERT INTO inbox(tenant_id,source,message_id,project_id,source_revision,payload_digest,payload,actor_id,correlation_id) VALUES($1,$2,$3,$4,NULL,$5,$6,$7,$8) ON CONFLICT(tenant_id,source,message_id) DO NOTHING RETURNING message_id',[a.tenant,'plane-poll',change.id,change.projectId,digest(payload),payload,a.actor,a.correlation]);
   if(!inserted.rowCount)return false;
   await appendEvent(c,a,change.projectId,'external_change_detected',payload);return true;
  });
 }
 async receiveWebhook(a:Audit,source:string,messageId:string,projectId:string,payload:Record<string,unknown>,sourceRevision:number|null):Promise<boolean> {
  return this.db.transaction(async c=>{
   const hash=digest(payload);await lockScope(c,a.tenant,`inbox:${source}:${messageId}`);
   const prior=await c.query('SELECT payload_digest FROM inbox WHERE tenant_id=$1 AND source=$2 AND message_id=$3',[a.tenant,source,messageId]);
   if(prior.rows[0]) {requireRule(prior.rows[0].payload_digest===hash,'webhook_payload_conflict');return false;}
   await this.project(c,a.tenant,projectId);
   await c.query('INSERT INTO inbox(tenant_id,source,message_id,project_id,source_revision,payload_digest,payload,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[a.tenant,source,messageId,projectId,sourceRevision,hash,payload,a.actor,a.correlation]);
   await this.mailbox(c,a,projectId,'PmWebhookObserved',payload,source,messageId);
   await appendOutbox(c,a,projectId,sourceRevision??0,'ReconcileProject',{project_id:projectId});
   return true;
  });
 }
}
