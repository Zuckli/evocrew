import { requireRule } from '@harness/domain';
import { FileState } from './file-state.js';
import { FIXTURE_PROFILE } from './fixtures.js';
import type { CapabilityProfile, ToolAdapter } from './ports.js';
export type JobState='queued'|'running'|'succeeded'|'failed'|'stopped'|'unknown';
export interface JobObservation {externalJobId:string;requestKey:string;state:JobState;lease:{id:string;state:'valid'|'invalid'|'unknown'};sourceRevision:number;observedAt:string;fixture:boolean;/** Set when a stop was acknowledged but never confirmed terminal by an independent status read. */stopUnconfirmed?:boolean}
export type JobCheckpoints={status:'confirmed';checkpoints:{id:string;path:string;step?:number}[]}|{status:'unknown'};
export interface JobAdapter {profile:CapabilityProfile;submit(input:{tenant:string;requestKey:string;specDigest:string;leaseId:string;payload?:Record<string,unknown>}):Promise<JobObservation>;observe(input:{tenant:string;requestKey:string;externalJobId:string|null}):Promise<JobObservation|null>;stop(input:{tenant:string;externalJobId:string;requestKey:string}):Promise<JobObservation>;release(input:{tenant:string;externalJobId:string;leaseId:string;requestKey:string}):Promise<JobObservation>;checkpoints?(input:{tenant:string;requestKey:string;externalJobId:string}):Promise<JobCheckpoints>}
interface FixtureJob extends JobObservation {tenant:string;specDigest:string}
export class JobAdapterFixture implements JobAdapter {
 readonly profile={...FIXTURE_PROFILE,backend:'job-fixture'};readonly file:FileState<{jobs:FixtureJob[];stops:Record<string,JobObservation>}>;
 constructor(path:string){this.file=new FileState(path,()=>({jobs:[],stops:{}}));}
 async submit(input:{tenant:string;requestKey:string;specDigest:string;leaseId:string}):Promise<JobObservation>{return this.file.update(async state=>{const old=state.jobs.find(j=>j.tenant===input.tenant&&j.requestKey===input.requestKey);if(old){requireRule(old.specDigest===input.specDigest&&old.lease.id===input.leaseId,'job_key_payload_conflict');return old;}const job:FixtureJob={tenant:input.tenant,specDigest:input.specDigest,externalJobId:`fixture-job-${input.requestKey}`,requestKey:input.requestKey,state:'running',lease:{id:input.leaseId,state:'valid'},sourceRevision:1,observedAt:new Date().toISOString(),fixture:true};state.jobs.push(job);return job;});}
 async observe(input:{tenant:string;requestKey:string;externalJobId:string|null}):Promise<JobObservation|null>{const state=await this.file.read();const found=state.jobs.find(j=>j.tenant===input.tenant&&j.requestKey===input.requestKey&&(!input.externalJobId||j.externalJobId===input.externalJobId));return found?{...structuredClone(found),observedAt:new Date().toISOString()}:null;}
 async stop(input:{tenant:string;externalJobId:string;requestKey:string}):Promise<JobObservation>{return this.file.update(async state=>{const key=JSON.stringify([input.tenant,input.requestKey]);if(state.stops[key]){requireRule(state.stops[key].externalJobId===input.externalJobId,'job_key_payload_conflict');return state.stops[key];}const job=state.jobs.find(j=>j.tenant===input.tenant&&j.externalJobId===input.externalJobId);requireRule(job,'job_not_found');if(['queued','running'].includes(job.state)){job.state='stopped';job.sourceRevision++;job.observedAt=new Date().toISOString();}state.stops[key]=structuredClone(job);return job;});}
 async release(input:{tenant:string;externalJobId:string;leaseId:string;requestKey:string}):Promise<JobObservation>{return this.file.update(async state=>{const key=JSON.stringify([input.tenant,'release',input.requestKey]);const prior=state.stops[key];if(prior){requireRule(prior.externalJobId===input.externalJobId&&prior.lease.id===input.leaseId,'job_key_payload_conflict');return prior;}const job=state.jobs.find(j=>j.tenant===input.tenant&&j.externalJobId===input.externalJobId);requireRule(job&&job.lease.id===input.leaseId,'lease_target_mismatch');requireRule(['succeeded','failed','stopped'].includes(job.state),'job_not_stopped');job.lease.state='invalid';job.sourceRevision++;job.observedAt=new Date().toISOString();state.stops[key]=structuredClone(job);return job;});}
 async observeFixtureTransition(tenant:string,requestKey:string,next:JobState,leaseState:JobObservation['lease']['state']='valid'):Promise<void>{await this.file.update(async state=>{const job=state.jobs.find(j=>j.tenant===tenant&&j.requestKey===requestKey);requireRule(job,'job_not_found');job.state=next;job.lease.state=leaseState;job.sourceRevision++;job.observedAt=new Date().toISOString();});}
}

/** Gateway integration for an injected job platform; this class never invents a native pause API. */
export class JobToolAdapter implements ToolAdapter {
 readonly profile:CapabilityProfile;
 constructor(readonly jobs:JobAdapter){this.profile=jobs.profile;}
 async execute(input:{tenant:string;projectId:string;effectId:string;action:string;target:string;payload:Record<string,unknown>}):Promise<import('./ports.js').AdapterResult>{
  if(input.action==='submit_job'){
   requireRule(typeof input.payload.spec_digest==='string'&&typeof input.payload.lease_id==='string','job_spec_or_lease_missing');
   const job=await this.jobs.submit({tenant:input.tenant,requestKey:input.effectId,specDigest:input.payload.spec_digest,leaseId:input.payload.lease_id,payload:input.payload});
   if(job.state==='unknown'||!job.externalJobId)return {status:'outcome_unknown',reason:'submit_not_confirmed'};
   return {status:'confirmed',receipt:{job,fixture:this.profile.fixture}};
  }
  if(input.action==='stop_job'){const job=await this.jobs.stop({tenant:input.tenant,externalJobId:input.target,requestKey:input.effectId});if(!['succeeded','failed','stopped'].includes(job.state))return {status:'outcome_unknown',reason:'stop_not_confirmed'};return {status:'confirmed',receipt:{job,fixture:this.profile.fixture}};}
  if(input.action==='release_lease'){requireRule(typeof input.payload.lease_id==='string','lease_target_missing');const job=await this.jobs.release({tenant:input.tenant,externalJobId:input.target,leaseId:input.payload.lease_id,requestKey:input.effectId});return {status:'confirmed',receipt:{job,fixture:this.profile.fixture}};}
  if(input.action==='list_checkpoints'){
   requireRule(typeof input.payload.origin_request_key==='string'&&this.jobs.checkpoints,'checkpoint_lookup_unconfigured');
   const result=await this.jobs.checkpoints({tenant:input.tenant,externalJobId:input.target,requestKey:input.payload.origin_request_key});
   return result.status==='unknown'?{status:'outcome_unknown',reason:'checkpoints_unavailable'}:{status:'confirmed',receipt:{checkpoints:result.checkpoints,fixture:this.profile.fixture}};
  }
  return {status:'rejected',reason:'job_action_unsupported'};
 }
 async reconcile(input:{tenant:string;projectId:string;effectId:string;action:string;target:string;payload:Record<string,unknown>}):Promise<import('./ports.js').AdapterResult|{status:'not_found'}>{
  if(input.action==='list_checkpoints')return this.execute(input);
  const job=await this.jobs.observe({tenant:input.tenant,requestKey:input.action==='submit_job'?input.effectId:String(input.payload.origin_request_key??''),externalJobId:input.action==='submit_job'?null:input.target});
  if(!job)return {status:'not_found'};
  if(job.state==='unknown'||!job.externalJobId)return {status:'outcome_unknown',reason:'job_observation_unknown'};
  if(input.action==='stop_job'&&!['stopped','failed','succeeded'].includes(job.state))return {status:'outcome_unknown',reason:'stop_not_confirmed'};
  if(input.action==='release_lease'&&job.lease.state!=='invalid')return {status:'outcome_unknown',reason:'release_not_confirmed'};
  return {status:'confirmed',receipt:{job,fixture:this.profile.fixture}};
 }
}
