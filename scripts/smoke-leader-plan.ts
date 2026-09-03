import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { configuredEngine } from '../apps/worker/src/runtime.js';
import { PiWorker } from '../apps/worker/src/worker.js';
import { parseSnapshot } from '../apps/worker/src/snapshot.js';
import { validatePlan } from '../apps/worker/src/role-host.js';
import { createHarnessFixture } from '../apps/harness/src/testing.js';
import { buildHarnessApp } from '../apps/harness/src/app.js';
import { HttpHarnessClient } from '../apps/api/src/client.js';

// 真模型冒烟：leader_decision 必须只调用 propose_plan，且宿主重校验落库的计划。
// 没有模型配置时退出码 2（未验证），绝不假装通过。
if(!process.env.PI_MODEL_PROVIDER||!process.env.PI_MODEL_ID){
 console.log(JSON.stringify({status:'unverified',reason:'PI_MODEL_PROVIDER and PI_MODEL_ID are required; no real inference was run'}));process.exit(2);
}
const runId=randomUUID(),root=resolve('.data/leader-plan-smoke',runId);await mkdir(root,{recursive:true});
const {engine,model}=await configuredEngine({...process.env,PI_ENGINE:'pi',PI_WORKSPACE_ROOT:resolve(root,'workspaces')});
const f=await createHarnessFixture(),app=buildHarnessApp(f.service,{worker:{kind:'worker',tenant:f.actor.tenant,id:'worker'}});
let status:'passed'|'failed'='passed';
try{
 const url=await app.listen({host:'127.0.0.1',port:0}),client=new HttpHarnessClient(url,'worker');
 const workitem={id:'leader-plan',title:'为项目提交可执行的结构化计划',revision:1,state:'ready',dependencies:[],evidence:[],accepted:false,actions:[] as {step_id:string;generation:number;action:string;target:string;args:Record<string,unknown>}[]};
 assert.equal((await f.command({kind:'RevisePlan',payload:{workitems:[workitem],runtime:{model}}})).status,'confirmed');
 const holder='smoke-leader-plan',lane=await f.service.claimLeader(f.a,f.projectId,holder,120000,'direct_execution');
 const attempt=await f.service.assign(f.a,f.projectId,{member_id:f.team.leaderId,workitem_id:'leader-plan',work_revision:1,holder,leader_epoch:Number(lane.epoch),request_id:randomUUID()});
 const result=await new PiWorker(client,engine,'worker',120000).runOnce();
 assert.equal(result?.attempt_id,attempt.id);
 const row=(await f.db.query('SELECT * FROM attempts WHERE id=$1',[attempt.id])).rows[0]!;
 const bytes=await f.objects.get(row.snapshot_ref as never),snapshot=parseSnapshot(bytes);
 await writeFile(resolve(root,'snapshot.json'),bytes);
 const events=(await f.db.query('SELECT kind,payload FROM worker_events WHERE attempt_id=$1 ORDER BY local_seq',[attempt.id])).rows;
 const plans=events.filter(event=>event.kind==='plan.proposed');
 const operations=events.filter(event=>event.kind==='tool.started'&&String((event.payload as {tool?:string}).tool)==='propose_operation');
 assert.equal(operations.length,0,'leader_decision actually invoked propose_operation');
 assert.equal(plans.length,1,`expected exactly one host-accepted plan, got ${plans.length}`);
 const payload=plans[0]!.payload as {workitems:unknown;rationale:unknown};
 const validation=validatePlan({workitems:payload.workitems,rationale:payload.rationale});
 assert.equal(validation.ok,true,`host rejected the persisted plan: ${validation.errors.join(', ')}`);
 const proposed=validation.plan!;
 assert(proposed.workitems.length>=1&&proposed.workitems.length<=20);
 assert(proposed.rationale.length>0);
 assert.equal(result?.phase,'succeeded');assert.equal(row.phase,'succeeded');assert.equal(row.writable,false);
 const exhausted=Number((await f.db.query("SELECT count(*)::int AS count FROM worker_events WHERE attempt_id=$1 AND kind='budget_exhausted'",[attempt.id])).rows[0]!.count);
 assert.equal(exhausted,0);
 const assistant=snapshot.entries.filter(entry=>(entry.message as {role?:string})?.role==='assistant').flatMap(entry=>((entry.message as {content?:{type:string;text?:string}[]}).content??[]).filter(part=>part.type==='text').map(part=>part.text??'')).join('\n');
 assert(assistant.trim().length>0,'model returned no assistant text');
 const output={status,run_id:runId,http:true,postgres:true,real_model:true,model,attempt_id:attempt.id,phase:result?.phase,role:'leader_decision',plan_workitems:proposed.workitems.length,plan_titles:proposed.workitems.map(item=>item.title),plan_rationale:proposed.rationale,propose_operation_calls:operations.length,agent_settled:events.find(event=>event.kind==='agent_settled')?.payload,evidence_dir:root};
 await writeFile(resolve(root,'result.json'),JSON.stringify(output,null,2));console.log(JSON.stringify(output,null,2));
}catch(error){
 status='failed';console.error(JSON.stringify({status,reason:error instanceof Error?error.message:String(error),evidence_dir:root}));
}finally{await app.close();await f.close();}
if(status!=='passed')process.exit(1);