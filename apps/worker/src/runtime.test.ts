import { expect, test } from 'vitest';
import type { ContextManifest } from '@harness/contracts';
import { resolve } from 'node:path';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { configuredEngine } from './runtime.js';
import { createHarnessFixture, fixtureWork } from '../../harness/src/testing.js';
import { FakePiEngine } from './engine.js';
const model={provider:'configured',id:'model-one'};
const runtime={getModel:()=>model,getAvailableSnapshot:()=>[model]} as unknown as ModelRuntime;
test('real engine requires explicit provider/id, injects paths, and fails fast with provider names only',async()=>{
 await expect(configuredEngine({PI_ENGINE:'pi'})).rejects.toThrow('PI_MODEL_PROVIDER');
 const env={PI_ENGINE:'pi',PI_MODEL_PROVIDER:model.provider,PI_MODEL_ID:model.id,PI_MODELS_PATH:'.data/config/models.json',PI_AUTH_PATH:'.data/config/auth.json',PI_WORKSPACE_ROOT:'.data/runtime-test'};
 const result=await configuredEngine(env,async options=>{expect(options).toMatchObject({modelsPath:resolve(env.PI_MODELS_PATH),authPath:resolve(env.PI_AUTH_PATH),modelsStorePath:resolve(env.PI_WORKSPACE_ROOT,'models-store.json'),allowModelNetwork:false});return runtime;});
 expect(result.model).toEqual(model);
 await expect(configuredEngine({...env,PI_MODEL_ID:'missing'},async()=>runtime)).rejects.toThrow('available providers: configured');
 await expect(configuredEngine(env,async()=>{throw new Error('secret must not escape');})).rejects.toThrow(/^pi_runtime_configuration_failed/);
 expect((await configuredEngine({DEMO_MODE:'true'})).engine).toBeInstanceOf(FakePiEngine);
});
test('project runtime flows through PM commands into both Leader and member manifests; fixture cannot impersonate it',async()=>{
 const f=await createHarnessFixture();
 try{
  const workitems=[{...fixtureWork,actions:[]},{...fixtureWork,id:'leader-work',actions:[]}];
  expect((await f.command({kind:'RevisePlan',payload:{workitems,runtime:{model}}})).status).toBe('confirmed');
  for(const role of ['member','leader'] as const){
   const lane=await f.service.claimLeader(f.a,f.projectId,role,120000,role==='leader'?'direct_execution':'decision');
   const attempt=await f.service.assign(f.a,f.projectId,{member_id:role==='leader'?f.team.leaderId:f.team.memberId,workitem_id:role==='leader'?'leader-work':'work',work_revision:1,holder:role,leader_epoch:Number(lane.epoch),request_id:role});
   const manifest=(await f.db.query('SELECT data FROM context_manifests WHERE id=$1',[attempt.context_manifest_ref])).rows[0]!.data as ContextManifest;
   expect(manifest).toMatchObject({role,model});
   await expect(new FakePiEngine().run({manifest,restore:null,signal:new AbortController().signal,emit:()=>{},propose:async()=>({disposition:'confirmed',receipt:{}})})).rejects.toThrow('fixture_engine_requires_fixture_model');
   if(role==='member')await f.service.finishLeader(f.a,f.projectId,role,Number(lane.epoch),String(lane.mailbox_cursor));
  }
 }finally{await f.close();}
});
