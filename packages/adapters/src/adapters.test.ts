import { afterEach, beforeEach, expect, test } from 'vitest';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { LocalObjectStore } from './objects.js';
import { FilePmFixture, FileToolFixture } from './persistent-fixtures.js';
import { JobAdapterFixture, JobToolAdapter } from './jobs.js';
import { PlaneAdapter, type PlaneContract, type PlaneRequest } from './plane.js';
import { FIXTURE_PROFILE } from './fixtures.js';
import { recoverJob } from '@harness/domain';
import type { AdapterCommand, ProjectionReceipt } from './ports.js';
let root:string;
beforeEach(async()=>{root=resolve('.data/adapter-tests',randomUUID());await mkdir(root,{recursive:true});});afterEach(async()=>{await rm(root,{recursive:true,force:true});});
test('TA-16 local objects publish atomically and identical concurrent writes reuse immutable version',async()=>{
 const store=new LocalObjectStore(resolve(root,'objects')),bytes=Buffer.from('immutable session tree');
 const refs=await Promise.all([store.put('tenant/project/snapshot-1',bytes),store.put('tenant/project/snapshot-1',bytes)]);expect(refs[0]).toEqual(refs[1]);expect(Buffer.from(await store.get(refs[0]!)).toString()).toBe('immutable session tree');
 await expect(store.put('tenant/project/snapshot-1',Buffer.from('different'))).rejects.toThrow('immutable_object_conflict');
});
test('TA-15 object store denies traversal, symlink directories and tampered bytes',async()=>{
 const store=new LocalObjectStore(resolve(root,'objects'));await expect(store.put('../escape',Buffer.from('x'))).rejects.toThrow('object_key_invalid');
 await mkdir(resolve(root,'outside'));await mkdir(resolve(root,'objects'));await symlink(resolve(root,'outside'),resolve(root,'objects','escape'));
 await expect(store.put('escape/object',Buffer.from('x'))).rejects.toThrow('object_symlink_forbidden');
 const ref=await store.put('tenant/asset',Buffer.from('good'));await writeFile(resolve(root,'objects','tenant','asset'),'bad');await expect(store.get(ref)).rejects.toThrow('object_integrity_mismatch');
});
test('TR-01 persisted PM fixture survives restart and reuses stable create receipt',async()=>{
 const path=resolve(root,'pm.json'),first=new FilePmFixture(path);
 const command:AdapterCommand={tenant:'t',projectId:'p',id:'create',actor:'user',kind:'CreateProject',payload:{user_choice:'new',name:'Persistent fixture',team_id:'team'},expectedRevision:null};
 const result=await first.execute(command);const restarted=new FilePmFixture(path);
 expect(await restarted.reconcile(command)).toEqual(result);expect(await restarted.execute(command)).toEqual(result);expect((await restarted.readProject('t','p'))?.data.name).toBe('Persistent fixture');
 await expect(restarted.execute({...command,payload:{...command.payload,name:'different'}})).rejects.toThrow('fixture_key_payload_conflict');
});
test('TA-17 persisted policy records and explicit unconfigured global observation retain versions',async()=>{
 const path=resolve(root,'pm.json'),pm=new FilePmFixture(path);expect(await pm.readPolicy('t','*')).toEqual({mode:null,version:1});
 await pm.setPolicy({tenant:'t',scope:'p',mode:'request_approval',expectedVersion:0,actor:'u',requestKey:'policy'});
 expect(await new FilePmFixture(path).readPolicy('t','p')).toMatchObject({mode:'request_approval',version:1});
});
test('TR-01 persisted tool fixture prevents duplicate side effect after process restart',async()=>{
 const path=resolve(root,'tools.json'),input={tenant:'t',projectId:'p',effectId:'effect',action:'save',target:'job',payload:{step:10}};
 const result=await new FileToolFixture(path).execute(input);expect(await new FileToolFixture(path).reconcile(input)).toEqual(result);expect(await new FileToolFixture(path).execute(input)).toEqual(result);
});
test('TA-19 Plane 404 reports capability unavailable and cannot enable automatic writes',async()=>{
 let calls=0;const plane=new PlaneAdapter({async request(){calls++;return {status:404,headers:{},body:{detail:'Not found'}};}});
 expect(await plane.probe('protected_policy','/fixture/probe')).toBe('capability_unavailable');expect(plane.profile.protectedPolicy).toBe(false);expect(plane.profile.unavailableCapabilities).toContain('protected_policy');
 expect(await plane.execute({tenant:'t',projectId:'p',id:'c',actor:'u',kind:'CreateProject',payload:{},expectedRevision:null})).toEqual({status:'rejected',reason:'plane_capability_unverified'});expect(calls).toBe(1);
});
const projection:ProjectionReceipt={projectId:'p',teamId:'team',sourceRevision:2,data:{name:'P',lifecycle:'active',plan_digest:'plan',plan_revision:1,workitems:[],assets:[],messages:[],risks:[],acceptance:[]},nativeRef:{backend:'plane-contract-fixture',id:'p'}};
const contract:PlaneContract={command:()=>({method:'PATCH',path:'/fixture/project/p',body:{}}),project:()=>'/fixture/project/p',requestKey:()=>'/fixture/request/c',policy:()=>'/fixture/policy',approval:()=>'/fixture/approval',projection:()=>projection,receipt:()=>({native_id:'p'})};
test('TA-05 Plane verified contract uses original request key and If-Match; 412 is conflict',async()=>{
 const requests:PlaneRequest[]=[];const adapter=new PlaneAdapter({async request(r){requests.push(r);return {status:412,headers:{},body:{}};}},contract,{...FIXTURE_PROFILE,backend:'plane-contract-fixture'});
 const command:AdapterCommand={tenant:'t',projectId:'p',id:'stable',actor:'u',kind:'RevisePlan',payload:{},expectedRevision:7};
 expect((await adapter.execute(command)).status).toBe('conflict');expect(requests[0]?.headers).toEqual({'Idempotency-Key':'stable','If-Match':'7'});
});
test('TR-02 Plane multiple request matches and timeouts stay unknown; negative read is not terminal proof',async()=>{
 const adapter=new PlaneAdapter({async request(){return {status:200,headers:{},body:[{},{}]};}},contract,{...FIXTURE_PROFILE,backend:'plane-contract-fixture'});
 const command:AdapterCommand={tenant:'t',projectId:'p',id:'c',actor:'u',kind:'RevisePlan',payload:{},expectedRevision:1};expect((await adapter.reconcile(command)).status).toBe('outcome_unknown');
 const missing=new PlaneAdapter({async request(){return {status:404,headers:{},body:{}};}},contract,{...FIXTURE_PROFILE});expect((await missing.reconcile(command)).status).toBe('capability_unavailable');
 const timeout=new PlaneAdapter({async request(){throw new Error('timeout');}},contract,{...FIXTURE_PROFILE});expect((await timeout.execute(command)).status).toBe('outcome_unknown');
});
test('RV-02 durable job fixture reattaches running, finalizes success, restarts only after confirmed termination, quarantines unknown',async()=>{
 const path=resolve(root,'jobs.json'),jobs=new JobAdapterFixture(path),input={tenant:'t',requestKey:'submit',specDigest:'spec1',leaseId:'lease1'};
 const first=await jobs.submit(input);expect(await new JobAdapterFixture(path).submit(input)).toEqual(first);await expect(jobs.submit({...input,specDigest:'different'})).rejects.toThrow('job_key_payload_conflict');
 const base={state:first.state,lease:first.lease.state,operationsResolved:true,leaderContinue:true,authorized:true,checkpoint:null,explicitFromScratch:false,oldLeaseDispositionKnown:true,targetLeaseValid:true} as const;
 expect(recoverJob(base).path).toBe('reattach');await jobs.observeFixtureTransition('t','submit','succeeded');expect(recoverJob({...base,state:(await jobs.observe({tenant:'t',requestKey:'submit',externalJobId:first.externalJobId}))!.state}).path).toBe('finalize');
 const stopped=await jobs.stop({tenant:'t',externalJobId:first.externalJobId,requestKey:'stop'});expect(stopped.state).toBe('succeeded');
 expect(recoverJob({...base,state:'stopped',explicitFromScratch:true}).path).toBe('restart');expect(recoverJob({...base,state:'unknown'}).path).toBe('quarantine');
 const gateway=new JobToolAdapter(jobs);expect((await gateway.reconcile({tenant:'t',projectId:'p',effectId:'missing',action:'submit_job',target:'j',payload:{}})).status).toBe('not_found');
});
test('TR-01 external fixture parameter-conflict contract persists along with receipt',async()=>{
 const path=resolve(root,'tools.json'),input={tenant:'t',projectId:'p',effectId:'stable',action:'save',target:'job',payload:{step:1}};
 await new FileToolFixture(path).execute(input);await expect(new FileToolFixture(path).execute({...input,payload:{step:2}})).rejects.toThrow('tool_key_payload_conflict');
});
test('TA-10 releasing a resource is separate from confirmed job termination and must match the exact lease',async()=>{
 const jobs=new JobAdapterFixture(resolve(root,'jobs.json'));const job=await jobs.submit({tenant:'t',requestKey:'submit',specDigest:'spec',leaseId:'lease'});
 await expect(jobs.release({tenant:'t',externalJobId:job.externalJobId,leaseId:'lease',requestKey:'early-release'})).rejects.toThrow('job_not_stopped');
 const stopped=await jobs.stop({tenant:'t',externalJobId:job.externalJobId,requestKey:'stop'});expect(stopped.lease.state).toBe('valid');
 await expect(jobs.release({tenant:'t',externalJobId:job.externalJobId,leaseId:'different',requestKey:'wrong-release'})).rejects.toThrow('lease_target_mismatch');
 expect((await jobs.release({tenant:'t',externalJobId:job.externalJobId,leaseId:'lease',requestKey:'release'})).lease.state).toBe('invalid');
});
