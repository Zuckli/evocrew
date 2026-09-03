import { beforeEach, afterEach, expect, test } from 'vitest';
import { chmod, mkdir, readFile, rm, writeFile, access } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { CommandJobAdapter, type CommandJobConfig } from './command-jobs.js';
import { JobToolAdapter } from './jobs.js';

let root:string,script:string,statePath:string;
beforeEach(async()=>{
 root=resolve('.data/command-job-tests',randomUUID());await mkdir(root,{recursive:true});script=resolve(root,'runner.cjs');statePath=resolve(root,'state.json');
 const code=`#!${process.execPath}
const fs=require('node:fs');
const path=${JSON.stringify(statePath)};
let state=fs.existsSync(path)?JSON.parse(fs.readFileSync(path,'utf8')):{submits:0,stops:0,jobs:{}};
const op=process.argv[2],input=JSON.parse(process.argv[3]),key=input.requestKey,mode=input.payload?.mode;
function save(){fs.writeFileSync(path,JSON.stringify(state));}
function reply(job){console.log(JSON.stringify({job_id:job.id,request_key:key,lease_id:input.leaseId,state:job.state,lease_state:job.lease}));}
if(op==='submit'){
 state.submits++;state.jobs[key]={id:'job-'+key,state:'running',lease:'valid'};save();
 if(mode==='nonzero')process.exit(3);
 if(mode==='timeout'){setTimeout(()=>{},8000);return;}
 if(mode==='malformed'){console.log('not-json');return;}
 if(mode==='oversize'){console.log('x'.repeat(10000));return;}
 reply(state.jobs[key]);
}else if(op==='status'){
 const job=state.jobs[key];if(!job){console.log('{}');return;}if(job.broken){console.log('bad status');return;}reply(job);
}else if(op==='stop'){
 state.stops++;save();if(mode==='stop-timeout'){setTimeout(()=>{},8000);return;}if(mode!=='stop-running')state.jobs[key].state='stopped';save();console.log(JSON.stringify({ok:true}));
}else if(op==='checkpoints')console.log(JSON.stringify({checkpoints:[{id:'ckpt-1',path:'/training/ckpt',step:20}]}));
`;
 await writeFile(script,code,{mode:0o700});await chmod(script,0o700);
});
afterEach(async()=>{await rm(root,{recursive:true,force:true});});
const input=(mode='normal')=>({tenant:'tenant',requestKey:'request-1',specDigest:'sha256:abc',leaseId:'lease-1',payload:{mode}});
function config(extra:Partial<CommandJobConfig>={}):CommandJobConfig{return {runner:'local',timeoutMs:5000,maxOutputBytes:1024,commands:{submit:`${script} submit {payload_json}`,status:`${script} status {payload_json} {job_id}`,stop:`${script} stop {payload_json} {job_id}`,checkpoints:`${script} checkpoints {payload_json} {job_id}`},...extra};}
function adapter(extra:Partial<CommandJobConfig>={}){return new CommandJobAdapter(resolve(root,'ledger.json'),config(extra));}
async function state(){return JSON.parse(await readFile(statePath,'utf8')) as {submits:number;stops:number;jobs:Record<string,{id:string;state:string;lease:string;broken?:boolean}>};}

test('stub runner: submit is durable, same key reuses handle after restart and rejects changed payload',async()=>{
 const first=await adapter().submit(input());expect(first).toMatchObject({state:'running',externalJobId:'job-request-1',fixture:false});
 const again=await adapter().submit(input());expect(again).toEqual(first);expect((await state()).submits).toBe(1);
 await expect(adapter().submit({...input(),specDigest:'different'})).rejects.toThrow('job_key_payload_conflict');
 expect(await adapter().checkpoints({tenant:'tenant',requestKey:'request-1',externalJobId:first.externalJobId})).toEqual({status:'confirmed',checkpoints:[{id:'ckpt-1',path:'/training/ckpt',step:20}]});
});

test.each(['nonzero','malformed','oversize','timeout'])('stub runner: %s submission stays unknown and never resubmits; status may reconcile',async mode=>{
 const jobs=adapter({timeoutMs:mode==='timeout'?1200:5000});const request=input(mode),result=await jobs.submit(request);
 expect(result.state).toBe('unknown');expect((await jobs.submit(request)).state).toBe('unknown');expect((await state()).submits).toBe(1);
 const tool=new JobToolAdapter(jobs);
 expect((await tool.reconcile({tenant:'tenant',projectId:'project',effectId:request.requestKey,action:'submit_job',target:'training',payload:{}})).status).toBe('confirmed');
 expect((await jobs.observe({tenant:'tenant',requestKey:request.requestKey,externalJobId:null}))?.state).toBe('running');
});

test('stub runner: stop acknowledgment requires a second status; retries do not stop twice',async()=>{
 const jobs=adapter(),request=input('stop-running'),job=await jobs.submit(request),stop={tenant:'tenant',externalJobId:job.externalJobId,requestKey:'stop-1'};
 expect((await jobs.stop(stop)).state).toBe('running');expect((await jobs.stop(stop)).state).toBe('running');expect((await state()).stops).toBe(1);
 const data=await state();data.jobs[request.requestKey]!.broken=true;await writeFile(statePath,JSON.stringify(data));expect((await jobs.stop(stop)).state).toBe('unknown');
 delete data.jobs[request.requestKey]!.broken;data.jobs[request.requestKey]!.state='stopped';await writeFile(statePath,JSON.stringify(data));
 expect((await jobs.stop(stop)).state).toBe('stopped');expect((await state()).stops).toBe(1);
 await expect(jobs.release({...stop,leaseId:'lease-1'})).rejects.toThrow('release_not_confirmed');
 data.jobs[request.requestKey]!.lease='invalid';await writeFile(statePath,JSON.stringify(data));expect((await jobs.release({...stop,leaseId:'lease-1'})).lease.state).toBe('invalid');
});

test('stub runner: unknown submit reconciles to the durable external terminal state without resubmitting',async()=>{
 const jobs=adapter({timeoutMs:1200}),request=input('timeout'),unknown=await jobs.submit(request);
 expect(unknown).toMatchObject({state:'unknown',externalJobId:''});expect((await state()).submits).toBe(1);
 const data=await state();data.jobs[request.requestKey]!.state='succeeded';await writeFile(statePath,JSON.stringify(data));
 const reconciled=await jobs.observe({tenant:'tenant',requestKey:request.requestKey,externalJobId:null});
 expect(reconciled).toMatchObject({state:'succeeded',externalJobId:'job-request-1'});expect((await state()).submits).toBe(1);
 expect((await jobs.submit(request)).state).toBe('succeeded');
});

test('stub runner: stop timeout records stop_unconfirmed, never resends stop and keeps the lease',async()=>{
 const jobs=adapter({timeoutMs:1200}),request=input('stop-timeout'),job=await jobs.submit(request),stop={tenant:'tenant',externalJobId:job.externalJobId,requestKey:'stop-1'};
 const first=await jobs.stop(stop);expect(first).toMatchObject({state:'unknown',stopUnconfirmed:true});
 const retry=await jobs.stop(stop);expect(retry).toMatchObject({state:'running',stopUnconfirmed:true});expect((await state()).stops).toBe(1);
 await expect(jobs.release({...stop,leaseId:'lease-1'})).rejects.toThrow('release_not_confirmed');
 expect((await jobs.observe({tenant:'tenant',requestKey:request.requestKey,externalJobId:job.externalJobId}))?.stopUnconfirmed).toBe(true);
});

test('stub runner: injection identifiers and unsupported templates rejected; JSON data cannot execute shell',async()=>{
 const jobs=adapter(),marker=resolve(root,'injected');
 await expect(jobs.submit({...input(),requestKey:'abc;touch'})).rejects.toThrow('job_identifier_invalid');
 const malicious={...input(),payload:{mode:'normal',value:`'; touch ${marker}; # $(touch ${marker})`}};
 expect((await jobs.submit(malicious)).state).toBe('running');await expect(access(marker)).rejects.toThrow();
 expect(()=>adapter({commands:{...config().commands,submit:`${script} submit {unknown}`}})).toThrow('job_template_placeholder_invalid');
 expect(()=>adapter({commands:{...config().commands,submit:`${script} submit '{payload_json}'`}})).toThrow('job_template_placeholder_invalid');
});

test('stub runner: dry run prints redacted operation without starting a child',async()=>{
 const logs:string[]=[];const jobs=adapter({dryRun:true,log:value=>logs.push(value)});
 expect((await jobs.submit({...input(),payload:{password:'secret-value'}})).state).toBe('unknown');
 expect(logs[0]).toContain('job_dry_run');expect(logs[0]).toContain('[REDACTED]');expect(logs[0]).not.toContain('secret-value');await expect(access(statePath)).rejects.toThrow();
});

test('stub runner: ordinary and unknown observations do not wake Leader; only terminal change enters mailbox',async()=>{
 const {createHarnessFixture,fixtureWork,operationInput}=await import('../../../apps/harness/src/testing.js');
 const {HarnessService}=await import('../../../apps/harness/src/gateway.js');
 const {JobReconciler}=await import('../../../apps/harness/src/job-reconciler.js');
 const f=await createHarnessFixture();
 try{
  const jobs=adapter(),tools=new JobToolAdapter(jobs),service=new HarnessService({db:f.db,pm:f.pm,objects:f.objects,tools,toolAdmission:{async read(){return {inScope:true,withinBudget:true,platformAllowed:true,resourceLeaseValid:true};}}});
  const args={spec_digest:'sha256:abc',lease_id:'lease-1',mode:'normal'};
  await f.plan([{...fixtureWork,actions:[{step_id:'submit',generation:1,action:'submit_job',target:'training',args}]}]);await f.assigned();const lease=await f.lease();
  const proposed=await service.proposeOperation(f.actor.tenant,'worker',{...operationInput(lease),args});expect(proposed.disposition).toBe('confirmed');
  const watcher=new JobReconciler(f.db,jobs),key=lease.manifest.action_slots[0]!.effect_id;
  await watcher.observeRunning();let data=await state();data.jobs[key]!.broken=true;await writeFile(statePath,JSON.stringify(data));await watcher.observeRunning();
  expect((await f.db.query('SELECT observed_state FROM job_handles')).rows[0]?.observed_state).toBe('unknown');
  expect((await f.db.query("SELECT * FROM mailbox WHERE source='job-watcher'")).rowCount).toBe(0);
  data=await state();delete data.jobs[key]!.broken;data.jobs[key]!.state='stopped';data.jobs[key]!.lease='invalid';await writeFile(statePath,JSON.stringify(data));
  await watcher.observeRunning();await watcher.observeRunning();
  expect((await f.db.query("SELECT * FROM mailbox WHERE source='job-watcher' AND kind='JobStateObserved'")).rowCount).toBe(1);
  expect((await f.db.query('SELECT state FROM bindings')).rows[0]?.state).toBe('active');
 }finally{await f.close();}
});
