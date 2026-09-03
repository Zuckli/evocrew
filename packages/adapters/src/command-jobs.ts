import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { digest, requireRule } from '@harness/domain';
import { FileState } from './file-state.js';
import type { CapabilityProfile } from './ports.js';
import type { JobAdapter, JobObservation, JobState } from './jobs.js';

export type JobSubmit = Parameters<JobAdapter['submit']>[0];
type Operation = 'submit'|'status'|'stop'|'checkpoints';
export interface CommandJobConfig {
 runner:'local'|'ssh'; commands:Record<Operation,string>; timeoutMs?:number; maxOutputBytes?:number; dryRun?:boolean;
 ssh?:{host:string;user:string;port:number;keyPath:string};
 log?:(message:string)=>void;
}
export type CheckpointResult = {status:'confirmed';checkpoints:{id:string;path:string;step?:number}[]}|{status:'unknown'};
interface StoredJob {input:JobSubmit;hash:string;observation:JobObservation}
interface State {jobs:StoredJob[];stops:Record<string,{jobId:string;state:'pending'|'unconfirmed'|'confirmed'}>}
const terminal=(state:JobState)=>['succeeded','failed','stopped'].includes(state);
const placeholders=new Set(['job_id','payload_json','request_key','spec_digest','lease_id','tenant']);
const shellQuote=(value:string)=>`'${value.replaceAll("'", "'\\''")}'`;
const safeId=(value:string)=>{requireRule(/^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,299}$/.test(value),'job_identifier_invalid');return value;};

/** Placeholders are whole, unquoted shell arguments. The shell program itself is operator configuration. */
export function validateJobTemplate(template:string):void {
 requireRule(template.trim().length>0&&template.length<=8192&&!/[\r\n`\0]/.test(template)&&!template.includes('$(')&&!template.includes('<<'),'job_template_invalid');
 let quote='',escaped=false,rest='';
 for(let i=0;i<template.length;i++){
  const ch=template[i]!;
  if(escaped){escaped=false;rest+=ch;continue;}
  if(ch==='\\'&&quote!=="'"){escaped=true;rest+=ch;continue;}
  if(ch==="'"||ch==='"'){if(quote===ch)quote='';else if(!quote)quote=ch;rest+=ch;continue;}
  if(ch==='{'){
   const end=template.indexOf('}',i),name=template.slice(i+1,end);
   requireRule(end>i&&!quote&&placeholders.has(name)&&(i===0||/\s/.test(template[i-1]!))&&(end===template.length-1||/\s/.test(template[end+1]!)),'job_template_placeholder_invalid');
   i=end;continue;
  }
  requireRule(ch!=='}','job_template_placeholder_invalid');rest+=ch;
 }
 requireRule(!quote&&!escaped&&!/[{}]/.test(rest),'job_template_invalid');
}

export function commandJobConfig(env:Record<string,string|undefined>):CommandJobConfig {
 const runner=env.JOB_RUNNER;requireRule(runner==='ssh'||runner==='local','JOB_RUNNER must be ssh or local');
 const commands={submit:env.JOB_SUBMIT_CMD??'',status:env.JOB_STATUS_CMD??'',stop:env.JOB_STOP_CMD??'',checkpoints:env.JOB_CHECKPOINT_CMD??''};
 return {runner,commands,timeoutMs:Number(env.JOB_TIMEOUT_MS??30000),maxOutputBytes:Number(env.JOB_MAX_OUTPUT_BYTES??65536),dryRun:env.JOB_DRY_RUN==='1',...(runner==='ssh'?{ssh:{host:env.JOB_SSH_HOST??'',user:env.JOB_SSH_USER??'',port:Number(env.JOB_SSH_PORT??22),keyPath:env.JOB_SSH_KEY_PATH??''}}:{})};
}

export class CommandJobAdapter implements JobAdapter {
 readonly profile:CapabilityProfile;
 readonly file:FileState<State>;readonly timeoutMs:number;readonly maxOutputBytes:number;
 constructor(path:string,readonly config:CommandJobConfig){
  this.profile={backend:`command-${config.runner}`,version:'1',fixture:false,conditionalWrites:false,protectedPolicy:false,idempotency:{atomic:false,scope:'durable local request ledger; external wrapper contract unverified',retentionMs:0,parameterConflict:true},evidenceDate:'local-tests',unknownCapabilities:['remote_idempotency','resource_lease_authority']};
  requireRule(config.runner==='local'||config.runner==='ssh','job_runner_invalid');
  for(const value of Object.values(config.commands))validateJobTemplate(value);
  for(const required of ['submit','status','stop','checkpoints'] as const)requireRule(typeof config.commands[required]==='string','job_template_missing');
  this.timeoutMs=config.timeoutMs??30000;this.maxOutputBytes=config.maxOutputBytes??65536;
  requireRule(Number.isSafeInteger(this.timeoutMs)&&this.timeoutMs>0&&this.timeoutMs<=120000,'job_timeout_invalid');
  requireRule(Number.isSafeInteger(this.maxOutputBytes)&&this.maxOutputBytes>=64&&this.maxOutputBytes<=65536,'job_output_limit_invalid');
  if(config.runner==='ssh'){
   const s=config.ssh;requireRule(s&&/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(s.host)&&/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(s.user)&&Number.isInteger(s.port)&&s.port>0&&s.port<=65535&&isAbsolute(s.keyPath)&&!/[\0\r\n]/.test(s.keyPath),'job_ssh_config_invalid');
  }
  this.file=new FileState(path,()=>({jobs:[],stops:{}}));
 }
 private async run(op:Operation,input:JobSubmit,jobId:string):Promise<unknown>{
  safeId(input.tenant);safeId(input.requestKey);safeId(input.leaseId);if(jobId)safeId(jobId);
  const values:Record<string,string>={tenant:input.tenant,request_key:input.requestKey,lease_id:input.leaseId,spec_digest:input.specDigest,payload_json:JSON.stringify(input),job_id:jobId};
  const template=this.config.commands[op];
  if(this.config.dryRun){
   // Even operator-supplied literals can contain credentials. Show the executable and
   // option names while masking all arguments, including both static and dynamic ones.
   const words=template.trim().split(/\s+/),first=words.shift()??'';
   const executable=/^\/?[a-zA-Z0-9_./-]+$/.test(first)&&!first.startsWith('sk-')?first:'[REDACTED]';
   const redacted=[executable,...words.map(word=>/^--?[a-zA-Z][a-zA-Z-]*$/.test(word)?word:'[REDACTED]')].join(' ');
   (this.config.log??console.log)(JSON.stringify({job_dry_run:true,runner:this.config.runner,operation:op,command:redacted}));
   return null;
  }
  const command=template.replace(/\{([a-z_]+)\}/g,(_,name:string)=>shellQuote(values[name]!));
  const ssh=this.config.ssh;
  const executable=this.config.runner==='local'?'/bin/sh':'ssh';
  const args=this.config.runner==='local'?['-c',command]:['-F','/dev/null','-o','BatchMode=yes','-o','IdentitiesOnly=yes','-o','StrictHostKeyChecking=yes','-p',String(ssh!.port),'-i',ssh!.keyPath,'--',`${ssh!.user}@${ssh!.host}`,command];
  return new Promise(resolve=>{
   let output='',bytes=0,failed=false,done=false;
   const child=spawn(executable,args,{detached:true,stdio:['ignore','pipe','pipe'],env:{PATH:process.env.PATH??'/usr/bin:/bin',LANG:'C.UTF-8'}});
   const kill=()=>{failed=true;if(child.pid)try{process.kill(-child.pid,'SIGKILL');}catch{};finish(null);};
   const finish=(value:unknown)=>{if(done)return;done=true;clearTimeout(timer);resolve(value);};
   const timer=setTimeout(kill,this.timeoutMs);
   child.stdout.on('data',(data:Buffer)=>{bytes+=data.length;if(bytes>this.maxOutputBytes)kill();else output+=data.toString('utf8');});
   child.stderr.on('data',(data:Buffer)=>{bytes+=data.length;if(bytes>this.maxOutputBytes)kill();});
   child.on('error',()=>finish(null));
   child.on('close',code=>{if(failed||code!==0)return finish(null);try{finish(JSON.parse(output));}catch{finish(null);}});
  });
 }
 private unknown(input:JobSubmit,jobId=''):JobObservation{return {externalJobId:jobId,requestKey:input.requestKey,state:'unknown',lease:{id:input.leaseId,state:'unknown'},sourceRevision:1,observedAt:new Date().toISOString(),fixture:false};}
 private parse(input:JobSubmit,value:unknown,expectedId:string):JobObservation|null {
  if(!value||typeof value!=='object')return null;
  const v=value as Record<string,unknown>;
  if(typeof v.job_id!=='string'||!v.job_id||v.request_key!==input.requestKey||v.lease_id!==input.leaseId||!['queued','running','succeeded','failed','stopped','unknown'].includes(String(v.state))||!['valid','invalid','unknown'].includes(String(v.lease_state))||expectedId&&v.job_id!==expectedId)return null;
  if(!/^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,299}$/.test(v.job_id))return null;
  if(['queued','running'].includes(String(v.state))&&v.lease_state!=='valid')return null;
  return {...this.unknown(input,v.job_id),state:v.state as JobState,lease:{id:input.leaseId,state:v.lease_state as JobObservation['lease']['state']}};
 }
 private async save(input:JobSubmit,next:JobObservation|null):Promise<JobObservation>{
  return this.file.update(async state=>{
   const stored=state.jobs.find(j=>j.input.tenant===input.tenant&&j.input.requestKey===input.requestKey);requireRule(stored,'job_not_found');
   const old=stored.observation,observed=next??this.unknown(input,old.externalJobId);
   if(terminal(old.state)&&observed.state!==old.state)observed.state='unknown';
   if(old.externalJobId&&observed.externalJobId!==old.externalJobId){observed.externalJobId=old.externalJobId;observed.state='unknown';observed.lease.state='unknown';}
   observed.sourceRevision=old.sourceRevision+(digest([observed.state,observed.externalJobId,observed.lease])===digest([old.state,old.externalJobId,old.lease])?0:1);
   stored.observation=observed;return structuredClone(observed);
  });
 }
 async submit(input:JobSubmit):Promise<JobObservation>{
  safeId(input.tenant);safeId(input.requestKey);safeId(input.leaseId);
  requireRule(typeof input.specDigest==='string'&&input.specDigest.length>0&&JSON.stringify(input).length<=32768,'job_payload_invalid');
  const reserved=await this.file.update(async state=>{
   const old=state.jobs.find(j=>j.input.tenant===input.tenant&&j.input.requestKey===input.requestKey);
   if(old){requireRule(old.hash===digest(input),'job_key_payload_conflict');return {dispatch:false,observation:old.observation};}
   const observation=this.unknown(input);state.jobs.push({input:structuredClone(input),hash:digest(input),observation});return {dispatch:true,observation};
  });
  if(!reserved.dispatch)return reserved.observation;
  return this.save(input,this.parse(input,await this.run('submit',input,''),''));
 }
 async observe(input:Parameters<JobAdapter['observe']>[0]):Promise<JobObservation|null>{
  safeId(input.tenant);safeId(input.requestKey);if(input.externalJobId)safeId(input.externalJobId);
  const ledger=await this.file.read(),stored=ledger.jobs.find(j=>j.input.tenant===input.tenant&&j.input.requestKey===input.requestKey);
  if(!stored)return null;
  requireRule(!input.externalJobId||!stored.observation.externalJobId||input.externalJobId===stored.observation.externalJobId,'job_target_mismatch');
  const jobId=input.externalJobId??stored.observation.externalJobId;
  const observed=await this.save(stored.input,this.parse(stored.input,await this.run('status',stored.input,jobId),jobId));
  // A stop that was acknowledged but never confirmed terminal stays marked until an independent status
  // read sees a terminal state. The marker is derived from the durable ledger, never from the ack.
  const stop=Object.values(ledger.stops).find(s=>s.jobId===jobId);
  return stop?.state==='unconfirmed'&&!terminal(observed.state)?{...observed,stopUnconfirmed:true}:observed;
 }
 async stop(input:Parameters<JobAdapter['stop']>[0]):Promise<JobObservation>{
  safeId(input.tenant);safeId(input.requestKey);safeId(input.externalJobId);
  const reserved=await this.file.update(async state=>{
   const job=state.jobs.find(j=>j.input.tenant===input.tenant&&j.observation.externalJobId===input.externalJobId);requireRule(job,'job_not_found');
   const key=JSON.stringify([input.tenant,input.requestKey]),sameKey=state.stops[key];
   if(sameKey)requireRule(sameKey.jobId===input.externalJobId,'job_key_payload_conflict');
   // Any earlier stop for this job (even under another request key) suppresses a second external stop.
   const prior=Object.values(state.stops).find(s=>s.jobId===input.externalJobId);
   if(prior)return {dispatch:false,job};
   if(terminal(job.observation.state)){state.stops[key]={jobId:input.externalJobId,state:'confirmed'};return {dispatch:false,job};}
   state.stops[key]={jobId:input.externalJobId,state:'pending'};return {dispatch:true,job};
  });
  if(reserved.dispatch){
   const ack=await this.run('stop',reserved.job.input,input.externalJobId);
   if(!ack||typeof ack!=='object'||(ack as {ok?:unknown}).ok!==true)return this.markStop(input.externalJobId,'unconfirmed',await this.save(reserved.job.input,null));
  }
  // Stop acknowledgement is never termination proof. Only the independent status command can establish it.
  const observed=(await this.observe({tenant:input.tenant,requestKey:reserved.job.input.requestKey,externalJobId:input.externalJobId}))!;
  const confirmed=terminal(observed.state);
  return this.markStop(input.externalJobId,confirmed?'confirmed':'unconfirmed',observed);
 }
 private async markStop(externalJobId:string,state:'confirmed'|'unconfirmed',observation:JobObservation):Promise<JobObservation>{
  await this.file.update(async ledger=>{
   const marker=Object.values(ledger.stops).find(s=>s.jobId===externalJobId);requireRule(marker,'job_not_found');
   marker.state=state;
  });
  return state==='confirmed'?observation:{...observation,stopUnconfirmed:true};
 }
 async release(input:Parameters<JobAdapter['release']>[0]):Promise<JobObservation>{
  const job=(await this.file.read()).jobs.find(j=>j.input.tenant===input.tenant&&j.observation.externalJobId===input.externalJobId);requireRule(job&&job.input.leaseId===input.leaseId,'lease_target_mismatch');
  const observed=(await this.observe({tenant:input.tenant,requestKey:job.input.requestKey,externalJobId:input.externalJobId}))!;
  requireRule(terminal(observed.state)&&observed.lease.state==='invalid','release_not_confirmed');return observed;
 }
 async checkpoints(input:{tenant:string;requestKey:string;externalJobId:string}):Promise<CheckpointResult>{
  safeId(input.externalJobId);
  const job=(await this.file.read()).jobs.find(j=>j.input.tenant===input.tenant&&j.input.requestKey===input.requestKey&&j.observation.externalJobId===input.externalJobId);requireRule(job,'job_not_found');
  const result=await this.run('checkpoints',job.input,input.externalJobId) as {checkpoints?:unknown}|null;
  if(!Array.isArray(result?.checkpoints)||result.checkpoints.length>1000)return {status:'unknown'};
  if(!result.checkpoints.every(c=>c&&typeof c.id==='string'&&typeof c.path==='string'&&(c.step===undefined||Number.isSafeInteger(c.step))))return {status:'unknown'};
  return {status:'confirmed',checkpoints:result.checkpoints.map(c=>({id:c.id,path:c.path,...(c.step===undefined?{}:{step:c.step})}))};
 }
}
