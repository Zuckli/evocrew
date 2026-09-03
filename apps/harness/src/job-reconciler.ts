import { appendEvent, id, lockScope, type Database } from '@harness/db';
import type { DbRow } from '@harness/db';
import type { JobAdapter } from '@harness/adapters';
interface JobData {source_revision?:number;lease_state?:string;unknown_since?:string;stop_unconfirmed?:boolean;desired_lease_state?:string}
export interface JobReconcilerOptions {staleAfterMs?:number}
const DEFAULT_STALE_MS=10*60_000;
export class JobReconciler {
 readonly staleAfterMs:number;
 constructor(readonly db:Database,readonly adapter:JobAdapter,options:JobReconcilerOptions={}){
  this.staleAfterMs=options.staleAfterMs??Number(process.env.JOB_UNKNOWN_STALE_MINUTES??10)*60_000;
  if(!Number.isSafeInteger(this.staleAfterMs)||this.staleAfterMs<0||this.staleAfterMs>7*24*3_600_000)throw new Error('job_stale_window_invalid');
 }
 /**
  * Observe every handle that may still hold a lease, including `unknown` ones: the adapter always runs the
  * independent status command first and never resubmits. Unknown rows older than the stale window raise a
  * `job_stale` fact; nothing is stopped automatically.
  */
 async observeRunning(now=Date.now()):Promise<number>{
  const handles=(await this.db.query("SELECT * FROM job_handles WHERE observed_state IN ('queued','running','unknown') OR data->>'lease_state' IS DISTINCT FROM 'invalid' ORDER BY created_at LIMIT 100")).rows;
  for(const handle of handles){
   const observed=await this.adapter.observe({tenant:String(handle.tenant_id),requestKey:String(handle.request_key),externalJobId:handle.external_job_id as string|null}).catch(()=>null);
   const row=observed?await this.recordObserved(handle,observed):await this.recordUnknown(handle,now);
   if(row)await this.emitStale(row,now);
  }
  return handles.length;
 }
 private async recordUnknown(handle:DbRow,now:number):Promise<DbRow>{
  const data=handle.data as JobData,unknownSince=data.unknown_since??new Date(now).toISOString();
  const updated=await this.db.query("UPDATE job_handles SET reconciliation_state='unknown',data=data||$3::jsonb,revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING *",[handle.tenant_id,handle.id,{...(data.unknown_since?{}:{unknown_since:unknownSince})}]);
  return updated.rows[0]??{...handle,reconciliation_state:'unknown',data:{...data,unknown_since:unknownSince}};
 }
 private async recordObserved(handle:DbRow,observed:{externalJobId:string;state:string;observedAt:string;sourceRevision:number;lease:{state:string};stopUnconfirmed?:boolean}):Promise<DbRow|null>{
  return this.db.transaction(async c=>{
   await lockScope(c,String(handle.tenant_id),`job:${handle.id}`);
   const current=(await c.query('SELECT * FROM job_handles WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[handle.tenant_id,handle.id])).rows[0]!;
   const data=current.data as JobData;if(Number(data.source_revision??0)>observed.sourceRevision)return null;
   const next:Record<string,unknown>={...data,source_revision:observed.sourceRevision,lease_state:observed.lease.state};
   // unknown_since measures one unknown episode only; a confirmed observation clears it.
   if(observed.state==='unknown')next.unknown_since=String(data.unknown_since??observed.observedAt);else delete next.unknown_since;
   if(observed.stopUnconfirmed)next.stop_unconfirmed=true;else delete next.stop_unconfirmed;
   const state=observed.state==='unknown'||observed.stopUnconfirmed||observed.lease.state!=='valid'&&['running','queued'].includes(observed.state)?'quarantined':'observed';
   const updated=await c.query('UPDATE job_handles SET external_job_id=$3,observed_state=$4,observed_at=$5,reconciliation_state=$6,data=$7,revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING *',[handle.tenant_id,handle.id,observed.externalJobId||null,observed.state,observed.observedAt,state,next]);
   if(observed.state!==current.observed_state&&['succeeded','failed','stopped'].includes(observed.state)){
    const kind='JobStateObserved';
    const a={tenant:String(handle.tenant_id),actor:'job-watcher',correlation:String(handle.correlation_id)};
    await appendEvent(c,a,String(handle.project_id),kind,{job_id:handle.id,state:observed.state,lease_state:observed.lease.state});
    await c.query('INSERT INTO mailbox(tenant_id,id,project_id,kind,payload,source,source_message_id,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(tenant_id,source,source_message_id) DO NOTHING',[a.tenant,id(),handle.project_id,kind,{job_id:handle.id,state:observed.state,lease_state:observed.lease.state},'job-watcher',`${handle.id}:${observed.sourceRevision}`,a.actor,a.correlation]);
   }
   return updated.rows[0]??null;
  });
 }
 private async emitStale(row:DbRow,now:number):Promise<void>{
  const data=row.data as JobData,unknownSince=data.unknown_since;
  if(String(row.observed_state)!=='unknown'||!unknownSince)return;
  const since=Date.parse(unknownSince);if(!Number.isFinite(since)||now-since<this.staleAfterMs)return;
  await this.db.transaction(async c=>{
   await lockScope(c,String(row.tenant_id),`job-stale:${row.id}`);
   const a={tenant:String(row.tenant_id),actor:'job-watcher',correlation:String(row.correlation_id)};
   const payload={job_id:String(row.id),project_id:String(row.project_id),external_job_id:row.external_job_id,lease_ref:row.lease_ref,origin_attempt:String(row.origin_attempt),observed_state:'unknown',unknown_since:unknownSince,stale_after_ms:this.staleAfterMs};
   // One fact per unknown episode: the mailbox key is stable while unknown_since is unchanged. No auto-stop.
   const inserted=await c.query('INSERT INTO mailbox(tenant_id,id,project_id,kind,payload,source,source_message_id,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(tenant_id,source,source_message_id) DO NOTHING RETURNING seq',[a.tenant,id(),row.project_id,'job_stale',payload,'job-watcher',`job:${row.id}:stale:${unknownSince}`,a.actor,a.correlation]);
   if(inserted.rowCount)await appendEvent(c,a,String(row.project_id),'job_stale',payload);
  });
 }
}