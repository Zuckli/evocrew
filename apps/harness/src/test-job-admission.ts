import { lockScope } from '@harness/db';
import { requireRule } from '@harness/domain';
import type { ToolAdmissionStore } from './core.js';

/** Operator-attested scope for a single-host test workspace. This is not a platform lease authority. */
export function testJobAdmission(env:Record<string,string|undefined>):ToolAdmissionStore {
 const list=(name:string)=>{
  const entries=(env[name]??'').split(',').map(s=>s.trim()).filter(Boolean);
  requireRule(entries.length>0&&entries.every(s=>/^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,299}$/.test(s)),`${name} must list explicit identifiers`);
  return new Set(entries);
 };
 requireRule(env.JOB_TRUST_LOCAL_LEASE_ATTESTATION==='1','JOB_TRUST_LOCAL_LEASE_ATTESTATION=1 required for this test mode');
 const projects=list('JOB_ALLOWED_PROJECT_IDS'),targets=list('JOB_ALLOWED_TARGETS'),leases=list('JOB_ALLOWED_LEASE_IDS');
 const max=Number(env.JOB_MAX_ACTIVE??1);requireRule(Number.isSafeInteger(max)&&max>0&&max<=100,'JOB_MAX_ACTIVE invalid');
 return {async read(tx,input){
  await lockScope(tx,input.tenant,'test-job-admission-budget');
  if(input.action==='submit_job'){
   const count=(await tx.query("SELECT count(*)::int AS n FROM job_handles WHERE tenant_id=$1 AND (observed_state NOT IN ('succeeded','failed','stopped') OR data->>'lease_state' IS DISTINCT FROM 'invalid')",[input.tenant])).rows[0]!.n as number;
   return {inScope:projects.has(input.projectId)&&targets.has(input.target),withinBudget:count<max,platformAllowed:targets.has(input.target),resourceLeaseValid:typeof input.payload.lease_id==='string'&&leases.has(input.payload.lease_id)};
  }
  if(['stop_job','release_lease','list_checkpoints'].includes(input.action)){
   const job=(await tx.query("SELECT j.lease_ref,e.target FROM job_handles j JOIN logical_effects e ON e.tenant_id=j.tenant_id AND e.id=j.id AND e.action='submit_job' WHERE j.tenant_id=$1 AND j.project_id=$2 AND j.external_job_id=$3",[input.tenant,input.projectId,input.target])).rows[0];
   const allowed=!!job&&targets.has(String(job.target))&&leases.has(String(job.lease_ref));
   const correctLease=input.action!=='release_lease'||input.payload.lease_id===job?.lease_ref;
   return {inScope:projects.has(input.projectId)&&allowed&&correctLease,withinBudget:true,platformAllowed:allowed,resourceLeaseValid:allowed};
  }
  return {inScope:false,withinBudget:false,platformAllowed:false,resourceLeaseValid:false};
 }};
}
