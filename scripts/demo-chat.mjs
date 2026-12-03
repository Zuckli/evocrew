import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
const root=fileURLToPath(new URL('..',import.meta.url)),children=[],token=process.env.DEMO_TOKEN??process.env.SMOKE_TOKEN??'demo-user-token';
const explicitBase=process.env.DEMO_URL??process.env.SMOKE_URL;
if(explicitBase&&!new URL(explicitBase).hostname.match(/^(127\.0\.0\.1|localhost)$/))throw new Error('demo:chat is restricted to loopback');
let sequence=0,base=explicitBase??'',schema=null,dbUrl=process.env.DATABASE_URL??'postgres://postgres@127.0.0.1:55491/harness_dev';
async function freePort(){return await new Promise((resolvePort,reject)=>{const server=createServer();server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const address=server.address();const port=typeof address==='object'&&address?address.port:0;server.close(error=>error?reject(error):resolvePort(port));});});}
async function start(name,file,env){const child=spawn(process.execPath,['--import','tsx',file],{cwd:root,env:{...process.env,HOST:'127.0.0.1',...env},stdio:['ignore','ignore','pipe']});let stderr='';child.stderr.on('data',data=>{stderr=(stderr+data).slice(-4000);});children.push({name,child,get stderr(){return stderr;}});return child;}
async function ready(url,child){const deadline=Date.now()+30000;while(Date.now()<deadline){if(child.exitCode!==null||child.signalCode!==null)throw new Error(`service exited during startup`);try{const response=await fetch(url,{signal:AbortSignal.timeout(1000)});if(response.ok)return;}catch{}await new Promise(resolveWait=>setTimeout(resolveWait,200));}throw new Error(`readiness timed out: ${url}`);}
async function stop(){for(const item of children)if(item.child.exitCode===null&&item.child.signalCode===null)item.child.kill('SIGTERM');await Promise.all(children.map(item=>new Promise(resolveExit=>item.child.exitCode!==null||item.child.signalCode!==null?resolveExit():item.child.once('exit',resolveExit))));if(schema){const client=new pg.Client({connectionString:dbUrl});await client.connect().catch(()=>null);if(client)await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(()=>undefined);await client.end().catch(()=>undefined);}}
async function startLocal(){schema=`demo_chat_${Date.now().toString(36)}_${randomUUID().slice(0,6)}`.toLowerCase();const data=resolve(root,'.data/demo-chat',schema);await mkdir(data,{recursive:true});const harnessPort=await freePort(),apiPort=await freePort(),workerPort=await freePort();
 base=`http://127.0.0.1:${apiPort}`;
 const harness=await start('harness','apps/harness/src/main.ts',{PORT:String(harnessPort),DATABASE_URL:dbUrl,DB_SCHEMA:schema,DEMO_MODE:'true',ADAPTER_MODE:'fixture',DATA_DIR:data});
 await ready(`http://127.0.0.1:${harnessPort}/ready`,harness);
 const api=await start('api','apps/api/src/main.ts',{PORT:String(apiPort),DEMO_MODE:'true',HARNESS_URL:`http://127.0.0.1:${harnessPort}`,WORKER_HEALTH_URL:`http://127.0.0.1:${workerPort}/ready`});
 await ready(`${base}/ready`,api);
 const worker=await start('worker','apps/worker/src/main.ts',{PORT:String(workerPort),DEMO_MODE:'true',PI_ENGINE:'fixture',HARNESS_URL:`http://127.0.0.1:${harnessPort}`});
 await ready(`http://127.0.0.1:${workerPort}/health`,worker);
}
async function call(method,path,body){const key=`demo-chat-${randomUUID()}-${++sequence}`;const response=await fetch(base+path,{method,headers:{authorization:`Bearer ${token}`,'idempotency-key':key,...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(10000)});const text=await response.text();let data;try{data=text?JSON.parse(text):null;}catch{data=text;}if(!response.ok)throw new Error(`${method} ${path} -> ${response.status} ${typeof data==='string'?data:JSON.stringify(data)}`);return data;}
async function until(run,predicate,timeoutMs=15000){const deadline=Date.now()+timeoutMs;while(Date.now()<deadline){const value=await run();if(predicate(value))return value;await new Promise(resolveWait=>setTimeout(resolveWait,250));}throw new Error('demo:chat timed out; inspect the local service logs');}
async function command(projectId,kind,payload){const row=await call('POST',`/v1/projects/${projectId}/commands`,{kind,payload});return await until(()=>call('GET',row.status_url),value=>{if(['rejected','conflict','outcome_unknown'].includes(value.status))throw new Error(`${kind} ${value.status}: ${JSON.stringify(value)}`);return value.status==='confirmed';});}
try{
 if(!base)await startLocal();
 const conversation=await call('POST','/v1/conversations',{title:'Superagent 自动归属演示'});
 await call('POST',`/v1/conversations/${conversation.id}/messages`,{client_message_id:`demo-user-${randomUUID()}`,text:'这是一个全新的独立实验：请新建一个项目，做实验结果分析看板，并给出复现步骤和验收口径'});
 const detail=await until(()=>call('GET',`/v1/conversations/${conversation.id}`),value=>value.messages.items.some(message=>message.role==='superagent'));
 const reply=detail.messages.items.find(message=>message.role==='superagent');
 const decisions=await call('GET',`/v1/conversations/${conversation.id}/decisions`);
 const decision=decisions.items[0];
 if(!decision?.project_id)throw new Error('decision did not create a project');
 const project=await until(()=>call('GET',`/v1/projects/${decision.project_id}`),value=>Boolean(value.project));
 const workitem={id:'demo-work',title:'分析看板交付',revision:1,state:'ready',dependencies:[],evidence:[],accepted:false,actions:[{step_id:'save',generation:1,action:'save',target:'job1',args:{step:100}}]};
 await command(decision.project_id,'RevisePlan',{workitems:[workitem]});
 await call('POST',`/v1/policies/${decision.project_id}`,{mode:'full_access',expected_version:0});
 const member=project.members.find(item=>item.role==='member')??project.members[0];
 if(!member)throw new Error('project has no member to assign');
 await command(decision.project_id,'AssignWorkItem',{workitem_id:workitem.id,work_revision:1,member_id:member.id});
 const executed=await until(()=>call('GET',`/v1/projects/${decision.project_id}`),value=>value.attempts?.some(attempt=>attempt.phase==='succeeded'),30000);
 const attempt=executed.attempts.find(item=>item.phase==='succeeded');
 const run=await call('GET',`/v1/projects/${decision.project_id}/workitems/${workitem.id}/run`);
 await command(decision.project_id,'RecordResult',{attempt_id:attempt.id,workitem_id:workitem.id,evidence:attempt.recovery_cursor?.evidence??[],leader_accepted:true});
 const summary=await call('GET',`/v1/projects/${decision.project_id}/run-summary`);
 const sse=await fetch(`${base}/v1/projects/${decision.project_id}/events?once=1`,{headers:{authorization:`Bearer ${token}`},signal:AbortSignal.timeout(10000)});
 const raw=await sse.text(),events=raw.split('\n\n').filter(Boolean).map(block=>{const type=/^event: (.+)$/m.exec(block)?.[1]??'message';const data=/^data: (.+)$/m.exec(block)?.[1];return {type,...(data?{data:JSON.parse(data)}:{})};}).filter(event=>event.type!=='message');
 console.log(JSON.stringify({conversation_id:conversation.id,decision_id:decision.id,decision:decision.decision,status:decision.status,reply:reply?.content??null,project_id:decision.project_id,run_summary:{phase:summary.phase,progress:summary.progress,delivery_ready:summary.delivery_ready,blocked:summary.blocked},workitem_run:{revision:run.revision,attempt_phase:run.attempts[0]?.phase??null,tool_calls:run.attempts[0]?.tool_calls??[],side_chat_enabled:run.side_chat_enabled},events:events.slice(-12).map(event=>{const data=event.data?.data??{};return {type:event.type,at:event.data?.observed_at??null,summary:data.summary??data.phase??data.tool??data.outcome??data.reason_code??data.decision??data.asset_id??null};})},null,2));
}catch(error){console.error(error instanceof Error?error.message:error);for(const item of children)if(item.stderr.trim())console.error(`[${item.name}] ${item.stderr.trim().split('\n').slice(-4).join('\n')}`);process.exitCode=1;}finally{await stop();}
