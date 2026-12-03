import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { configuredEngine } from '../apps/worker/src/runtime.js';
import { PiWorker } from '../apps/worker/src/worker.js';
import { parseSnapshot } from '../apps/worker/src/snapshot.js';
import { createHarnessFixture, fixtureWork } from '../apps/harness/src/testing.js';
import { buildHarnessApp } from '../apps/harness/src/app.js';
import { HttpHarnessClient } from '../apps/api/src/client.js';

if(!process.env.PI_MODEL_PROVIDER||!process.env.PI_MODEL_ID){
 console.log(JSON.stringify({status:'skipped',reason:'PI_MODEL_PROVIDER and PI_MODEL_ID are required; no real inference was run'}));process.exit(2);
}
const runId=randomUUID(),root=resolve('.data/real-model-smoke',runId);await mkdir(root,{recursive:true});
const {engine,model}=await configuredEngine({...process.env,PI_ENGINE:'pi',PI_WORKSPACE_ROOT:resolve(root,'workspaces')});
const f=await createHarnessFixture(),app=buildHarnessApp(f.service,{worker:{kind:'worker',tenant:f.actor.tenant,id:'worker'}});
try{
 const url=await app.listen({host:'127.0.0.1',port:0}),client=new HttpHarnessClient(url,'worker');
 const workitems=['member','leader'].map(role=>({...fixtureWork,id:role,title:'Call propose_operation for the host-issued slot, with its exact effect_id, payload_digest and args. After confirmation reply REAL_MODEL_SMOKE_DONE.',actions:[{step_id:'record',generation:1,action:'note_result',target:`smoke-${role}`,args:{summary:`real model smoke ${role}`}}]}));
 assert.equal((await f.command({kind:'RevisePlan',payload:{workitems,runtime:{model}}})).status,'confirmed');
 const results=[];
 for(const role of ['member','leader'] as const){
  const holder=`smoke-${role}`,lane=await f.service.claimLeader(f.a,f.projectId,holder,120000,role==='leader'?'direct_execution':'decision');
  const attempt=await f.service.assign(f.a,f.projectId,{member_id:role==='leader'?f.team.leaderId:f.team.memberId,workitem_id:role,work_revision:1,holder,leader_epoch:Number(lane.epoch),request_id:randomUUID()});
  if(role==='member')await f.service.finishLeader(f.a,f.projectId,holder,Number(lane.epoch),String(lane.mailbox_cursor));
  const result=await new PiWorker(client,engine,'worker',120000).runOnce();assert.equal(result?.attempt_id,attempt.id);
  const row=(await f.db.query('SELECT * FROM attempts WHERE id=$1',[attempt.id])).rows[0]!;
  const bytes=await f.objects.get(row.snapshot_ref),snapshot=parseSnapshot(bytes);
  await writeFile(resolve(root,`${role}-snapshot.json`),bytes);
  if(result?.phase!=='succeeded'){
   const error=snapshot.entries.map(e=>e.message as {stopReason?:string;errorMessage?:string}|undefined).find(m=>m?.stopReason==='error')?.errorMessage??'';
   const category=/\b429\b|rate.limit|quota/i.test(error)?'provider_rate_or_quota':/auth|api.key|\b401\b|\b403\b/i.test(error)?'provider_auth':/timeout|network|fetch failed|connect/i.test(error)?'provider_network_or_timeout':'provider_or_session_error';
   console.error(JSON.stringify({status:'failed',role,phase:result?.phase,category,snapshot_saved:true,evidence_dir:root}));
  }
  assert.equal(result?.phase,'succeeded');
  const assistants=snapshot.entries.filter(e=>(e.message as {role?:string})?.role==='assistant');
  const text=assistants.flatMap(e=>((e.message as {content?:{type:string;text?:string}[]}).content??[]).filter(c=>c.type==='text').map(c=>c.text??'')).join('\n');
  assert(text.trim().length>0);assert(!text.includes('Explicit fixture execution complete'));
  const calls=(await f.db.query('SELECT * FROM effect_invocations WHERE attempt_id=$1',[attempt.id])).rows;
  const operations=(await f.db.query("SELECT o.state,o.receipt FROM operations o JOIN logical_effects e ON e.tenant_id=o.tenant_id AND e.id=o.effect_id WHERE e.execution_intent_id=$1",[attempt.binding_id])).rows;
  assert(calls.length>=1);assert(operations.length>=1&&operations.every(o=>o.state==='confirmed'&&o.receipt));
  const settled=(await f.db.query("SELECT payload FROM worker_events WHERE attempt_id=$1 AND kind='agent_settled'",[attempt.id])).rows;
  assert.equal(settled.length,1);assert.equal(settled[0]!.payload.aborted,false);assert.equal(row.phase,'succeeded');assert.equal(row.writable,false);
  assert.equal((await f.command({kind:'RecordResult',payload:{attempt_id:attempt.id,workitem_id:role,evidence:row.recovery_cursor.evidence,leader_accepted:true}})).status,'confirmed');
  const binding=(await f.db.query('SELECT state FROM bindings WHERE id=$1',[attempt.binding_id])).rows[0]!;assert.equal(binding.state,'released');
  results.push({role,model,attempt_id:attempt.id,assistant_text:text,propose_operation_calls:calls.length,gateway_receipts:operations,agent_settled:settled[0]!.payload,attempt_phase:row.phase,binding:binding.state,snapshot:row.snapshot_ref});
 }
 const output={status:'passed',run_id:runId,http:true,postgres:true,real_model:true,job_backend:'fixture (model-only smoke, no training)',evidence_dir:root,results};
 await writeFile(resolve(root,'result.json'),JSON.stringify(output,null,2));console.log(JSON.stringify(output,null,2));
}finally{await app.close();await f.close();}
