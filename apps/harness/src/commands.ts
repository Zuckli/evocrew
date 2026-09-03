import { appendEvent, appendOutbox, claimOutbox, finishOutbox, id, lockScope, type Audit, type DbRow, type PoolClient } from '@harness/db';
import { requireRule, resolveUnknown } from '@harness/domain';
import type { AdapterResult } from '../../../packages/adapters/src/ports.js';
import { HarnessCore } from './core.js';
export class CommandHarness extends HarnessCore {
 async prepareCommand(c:PoolClient,row:DbRow):Promise<'send'|'reconcile'|'done'> {
  const a:Audit={tenant:String(row.tenant_id),actor:String(row.actor_id),correlation:String(row.correlation_id)};
  const policies=await this.lockPolicies(c,a.tenant,String(row.project_id));
  await lockScope(c,a.tenant,`effect:${row.id}`);
  const e=await c.query('SELECT * FROM logical_effects WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[a.tenant,row.id]);requireRule(e.rows[0],'effect_missing');
  if(['confirmed','rejected','cancelled'].includes(String(e.rows[0].state)))return 'done';
  if(e.rows[0].state!=='planned')return 'reconcile';
  // The barrier is checked under the same policy lock that a revocation takes. It freezes new
  // dispatches (which create attempts and effects) but not plan/result bookkeeping, so a revoke
  // never strands the leader lane mid-flight.
  requireRule(!policies.global.barrier&&!policies.project.barrier||String(row.kind)!=='AssignWorkItem','revocation_barrier');
  await this.transition(c,a,String(row.id),'awaiting_pm');
  await c.query("UPDATE logical_effects SET state='admitted',revision=revision+1 WHERE tenant_id=$1 AND id=$2",[a.tenant,row.id]);
  await c.query("INSERT INTO operations(tenant_id,id,effect_id,request_key,state,envelope,actor_id,correlation_id) VALUES($1,$2,$3,$3,'dispatch_committed',$4,$5,$6)",[a.tenant,id(),row.id,{kind:'user_pm_command'},a.actor,a.correlation]);
  return 'send';
 }
 async recordCommandResult(row:DbRow,result:AdapterResult):Promise<void> {
  const a={tenant:String(row.tenant_id),actor:String(row.actor_id),correlation:String(row.correlation_id)};
  await this.db.transaction(async c=>{
   await this.lockPolicies(c,a.tenant,String(row.project_id));
  await lockScope(c,a.tenant,`effect:${row.id}`);
   if(result.status==='confirmed'&&result.projection) {
    await this.applyProjection(c,a,result.projection);
    await c.query("INSERT INTO timers(tenant_id,id,kind,payload,next_run_at,actor_id,correlation_id) VALUES($1,$2,'ReconcileProject',$3,clock_timestamp()+interval '60 seconds',$4,$5) ON CONFLICT DO NOTHING",[a.tenant,`project:${result.projection.projectId}`,{project_id:result.projection.projectId},a.actor,a.correlation]);
   }
   if(row.kind==='AssignWorkItem'&&result.status==='confirmed')await appendOutbox(c,a,String(row.id),1,'ScheduleAssignment',{project_id:row.project_id,command_id:row.id,...row.payload as Record<string,unknown>});
   // A RequestApproval command is only done when the request is persisted, not when the PM echoes it.
   if(row.kind==='RequestApproval'&&result.status==='confirmed')await this.recordApprovalRequestEffect(c,a,row);
   if(row.kind==='RegisterAsset'&&result.status==='confirmed'&&(row.payload as {asset_transfer_id?:string}).asset_transfer_id)await c.query("UPDATE asset_transfers SET state='registered',revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND state='registration_pending'",[a.tenant,(row.payload as {asset_transfer_id:string}).asset_transfer_id]);
   if(row.kind==='RegisterAsset'&&result.status==='confirmed') {
    const asset=row.payload as {asset_id?:string;version?:string;validation?:string;producer_attempt?:string|null};
    await appendEvent(c,a,String(row.project_id),'artifact.registered',{asset_id:asset.asset_id??null,version:asset.version??null,validation:asset.validation??null,producer_attempt:asset.producer_attempt??null,command_id:row.id});
   }
   const reason=result.status==='confirmed'?null:result.reason;
   const commandStatus=result.status==='capability_unavailable'?'rejected':result.status;
   await this.transition(c,a,String(row.id),commandStatus,result.status==='confirmed'?result.receipt:null,reason);
   await c.query('UPDATE logical_effects SET state=$3,receipt=$4,revision=revision+1 WHERE tenant_id=$1 AND id=$2',[a.tenant,row.id,result.status==='confirmed'?'confirmed':result.status==='outcome_unknown'?'possibly_dispatched':'rejected',result.status==='confirmed'?result.receipt:null]);
   await c.query('UPDATE operations SET state=$3,receipt=$4,unknown_reason=$5,revision=revision+1 WHERE tenant_id=$1 AND effect_id=$2',[a.tenant,row.id,result.status==='conflict'||result.status==='capability_unavailable'?'rejected':result.status,result.status==='confirmed'?result.receipt:null,reason]);
   await appendEvent(c,a,String(row.project_id),'CommandStatusChanged',{command_id:row.id,status:result.status,reason});
  });
 }
 async reconcileCommand(tenant:string,commandId:string):Promise<AdapterResult|{status:'not_found'}> {
  const r=await this.db.query('SELECT * FROM commands WHERE tenant_id=$1 AND id=$2',[tenant,commandId]);const row=r.rows[0];requireRule(row,'command_not_found');
  if(row.status==='confirmed')return {status:'confirmed',receipt:row.receipt as Record<string,unknown>};
  const result=await this.pm.reconcile(this.commandFrom(row));
  if(result.status!=='not_found'&&result.status!=='outcome_unknown'&&result.status!=='capability_unavailable')await this.recordCommandResult(row,result);
  return result;
 }
 async processOne(owner:string):Promise<boolean> {
  const job=await claimOutbox(this.db,owner);if(!job)return false;
  try {
   const data=job.payload as Record<string,unknown>;
   if(job.kind==='PMCommand') {
    const row=(await this.db.query('SELECT * FROM commands WHERE tenant_id=$1 AND id=$2',[job.tenant_id,data.command_id])).rows[0];requireRule(row,'command_not_found');
    const mode=await this.db.transaction(c=>this.prepareCommand(c,row));
    if(mode==='done'){await finishOutbox(this.db,job,owner,'done');return true;}
    let result:AdapterResult;
    if(mode==='reconcile') {
     const reconciled=await this.pm.reconcile(this.commandFrom(row));
     if(reconciled.status==='not_found') {
      const p=this.pm.profile;
      const decision=resolveUnknown({kind:'atomic_idempotency',verified:p.idempotency.atomic&&p.idempotency.parameterConflict,sameKey:true,samePayload:true,scopeMatches:p.idempotency.scope==='tenant',retainedUntil:new Date(String(row.created_at)).getTime()+p.idempotency.retentionMs},Date.now(),true);
      if(decision!=='retry_same_key'){await this.recordCommandResult(row,{status:'outcome_unknown',reason:'not_found_not_terminal_evidence'});await finishOutbox(this.db,job,owner,'unknown');return true;}
      result=await this.pm.execute(this.commandFrom(row));
     } else result=reconciled.status==='capability_unavailable'?{status:'outcome_unknown',reason:'reconciliation_capability_unavailable'}:reconciled;
    } else result=await this.pm.execute(this.commandFrom(row));
    await this.recordCommandResult(row,result);await finishOutbox(this.db,job,owner,result.status==='outcome_unknown'?'unknown':'done');
   } else if(job.kind==='RevokePolicy') {
    const result=await this.pm.execute({tenant:String(job.tenant_id),projectId:String(data.scope),id:String(job.aggregate_id),actor:String(job.actor_id),kind:'RevokePolicy',payload:data,expectedRevision:null});
    if(result.status==='confirmed') {
     await this.db.query("UPDATE barriers SET state='confirmed' WHERE tenant_id=$1 AND id=$2",[job.tenant_id,data.barrier_id]);await finishOutbox(this.db,job,owner,'done');
    } else await finishOutbox(this.db,job,owner,result.status==='outcome_unknown'?'unknown':'pending',result.reason);
   } else if(job.kind==='ReconcileProject') {
    const projection=await this.pm.readProject(String(job.tenant_id),String(data.project_id));
    if(projection)await this.db.transaction(c=>this.applyProjection(c,{tenant:String(job.tenant_id),actor:'reconciler',correlation:String(job.correlation_id)},projection));
    else await this.db.query("UPDATE project_projections SET stale_reason='source_inaccessible' WHERE tenant_id=$1 AND id=$2",[job.tenant_id,data.project_id]);
    await finishOutbox(this.db,job,owner,'done');
   } else if(!await this.processCustomOutbox(job,owner))await finishOutbox(this.db,job,owner,'done');
   return true;
  } catch(error) {
   if(job.kind==='PMCommand') {
    const data=job.payload as {command_id:string};const row=(await this.db.query('SELECT * FROM commands WHERE tenant_id=$1 AND id=$2',[job.tenant_id,data.command_id])).rows[0];
    if(row&&['awaiting_pm','running','outcome_unknown'].includes(String(row.status)))await this.recordCommandResult(row,{status:'outcome_unknown',reason:'adapter_transport_uncertain'});
   }
   await finishOutbox(this.db,job,owner,'unknown',error instanceof Error?error.message:'unknown'); return true;
  }
 }
 async processCustomOutbox(_job:DbRow,_owner:string):Promise<boolean> {return false;}
 /** Overridden by ApprovalHarness: the approval-request record written with a confirmed RequestApproval command. */
 async recordApprovalRequestEffect(_c:PoolClient,_a:Audit,_row:DbRow):Promise<DbRow|null> {return null;}
 async tickTimers():Promise<number> {
  return this.db.transaction(async c=>{
   const due=await c.query('SELECT * FROM timers WHERE next_run_at<=clock_timestamp() ORDER BY next_run_at FOR UPDATE SKIP LOCKED LIMIT 50');
   for(const row of due.rows) {
    const a={tenant:String(row.tenant_id),actor:'timer',correlation:String(row.correlation_id)};
    await appendOutbox(c,a,String(row.id),Number(row.claim_generation)+1,String(row.kind),row.payload);
    await c.query("UPDATE timers SET next_run_at=clock_timestamp()+interval '60 seconds',claim_generation=claim_generation+1,attempt_count=attempt_count+1 WHERE tenant_id=$1 AND id=$2",[row.tenant_id,row.id]);
   }
   return due.rowCount??0;
  });
 }
 async claimLeader(a:Audit,projectId:string,holder:string,ttlMs:number,slot:'decision'|'direct_execution'='decision'):Promise<DbRow> {
  requireRule(ttlMs>0&&ttlMs<=120000,'invalid_ttl');
  return this.db.transaction(async c=>{
   await lockScope(c,a.tenant,`leader:${projectId}`);const project=await this.project(c,a.tenant,projectId);
   const team=await c.query('SELECT leader_id FROM teams WHERE tenant_id=$1 AND id=$2',[a.tenant,project.team_id]);requireRule(team.rows[0],'team_not_found');
   await c.query('INSERT INTO leader_sessions(tenant_id,project_id,leader_id,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',[a.tenant,projectId,team.rows[0].leader_id,a.actor,a.correlation]);
   const r=await c.query(`UPDATE leader_sessions SET holder=$3,epoch=epoch+1,slot=$4,lease_deadline=clock_timestamp()+$5*interval '1 millisecond',revision=revision+1 WHERE tenant_id=$1 AND project_id=$2 AND (holder IS NULL OR lease_deadline<=clock_timestamp()) RETURNING *`,[a.tenant,projectId,holder,slot,ttlMs]);requireRule(r.rows[0],'leader_lane_busy');
   const messages=await c.query("SELECT * FROM mailbox WHERE tenant_id=$1 AND project_id=$2 AND seq>$3 ORDER BY seq LIMIT 100",[a.tenant,projectId,r.rows[0].mailbox_cursor]);return {...r.rows[0],messages:messages.rows};
  });
 }
 async assertLeader(c:PoolClient,a:Audit,projectId:string,holder:string,epoch:number):Promise<DbRow> {
  const r=await c.query('SELECT * FROM leader_sessions WHERE tenant_id=$1 AND project_id=$2 AND holder=$3 AND epoch=$4 AND lease_deadline>clock_timestamp() FOR UPDATE',[a.tenant,projectId,holder,epoch]);requireRule(r.rows[0],'leader_fenced');return r.rows[0];
 }
 async finishLeader(a:Audit,projectId:string,holder:string,epoch:number,cursor:string):Promise<void> {
  await this.db.transaction(async c=>{
   await lockScope(c,a.tenant,`leader:${projectId}`);const lane=await this.assertLeader(c,a,projectId,holder,epoch);
   const high=await c.query('SELECT COALESCE(max(seq),0) AS seq FROM mailbox WHERE tenant_id=$1 AND project_id=$2',[a.tenant,projectId]);
   requireRule(BigInt(cursor)>=BigInt(String(lane.mailbox_cursor))&&BigInt(cursor)<=BigInt(String(high.rows[0]?.seq)),'mailbox_cursor_invalid');
   await c.query("UPDATE mailbox SET state='resolved' WHERE tenant_id=$1 AND project_id=$2 AND seq<=$3",[a.tenant,projectId,cursor]);
   await c.query('UPDATE leader_sessions SET mailbox_cursor=$3,holder=NULL,slot=NULL,lease_deadline=NULL,revision=revision+1 WHERE tenant_id=$1 AND project_id=$2',[a.tenant,projectId,cursor]);
  });
 }
}
