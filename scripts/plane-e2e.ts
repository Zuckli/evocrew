import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Database } from '../packages/db/src/index.js';
import { LocalObjectStore } from '../packages/adapters/src/objects.js';
import { ToolFixture } from '../packages/adapters/src/fixtures.js';
import { PlaneHttpClient, planeConfig } from '../packages/adapters/src/plane-http.js';
import { PlaneNativeClient, type PlaneObject } from '../packages/adapters/src/plane-native.js';
import { PlanePmAdapter } from '../packages/adapters/src/plane-pm.js';
import { HarnessService } from '../apps/harness/src/gateway.js';
import { buildHarnessApp } from '../apps/harness/src/app.js';
import { HttpHarnessClient } from '../apps/api/src/client.js';
import { FakePiEngine } from '../apps/worker/src/engine.js';
import { PiWorker } from '../apps/worker/src/worker.js';
import type { Actor, CommandInput, ProjectProjection } from '@harness/contracts';

let stage='configuration';let cleanupResult:unknown=null;let evidenceDir:string|null=null;let failureView:{status:string;reason:string|null;http_status:number|null;retry_cursor:string|null}|null=null;
try {
 const config=await planeConfig();const planeHost=new URL(config.baseUrl).hostname;
 if(!['127.0.0.1','localhost','::1'].includes(planeHost))throw new Error('plane_e2e_requires_loopback');
 const databaseUrl=process.env.PLANE_E2E_DATABASE_URL??'postgres://postgres@127.0.0.1:55491/harness_dev',dbUrl=new URL(databaseUrl);
 if(!['127.0.0.1','localhost','::1'].includes(dbUrl.hostname)||!['/harness_dev','/harness_test'].includes(dbUrl.pathname))throw new Error('plane_e2e_requires_dedicated_local_database');
 const run=randomUUID(),runShort=run.replaceAll('-','').slice(0,12),root=resolve(process.env.PLANE_E2E_DATA_DIR??'.data/plane',`e2e-${run}`),schema=`${dbUrl.pathname==='/harness_test'?'test_':''}plane_e2e_${runShort}`;
 evidenceDir=root;await mkdir(root,{recursive:true,mode:0o700});
 const db=new Database(databaseUrl,schema),http=new PlaneHttpClient(config),native=new PlaneNativeClient(http,resolve(root,'requests.json'));
 if(process.env.PLANE_CAPABILITY_FILE)await native.loadCapabilities(process.env.PLANE_CAPABILITY_FILE);
 const pm=new PlanePmAdapter(native,resolve(root,'authority.json'),resolve(root,'mirror.json'));
 const service=new HarnessService({db,pm,tools:new ToolFixture(),objects:new LocalObjectStore(resolve(root,'objects'))});
 const actor:Actor={tenant:'plane-e2e',id:'plane-e2e-user',role:'user',projects:['*'],canApprove:true},projectId=`harness-e2e-${run}`;
 const audit={tenant:actor.tenant,actor:actor.id,correlation:run},app=buildHarnessApp(service,{'plane-e2e-worker':{kind:'worker',tenant:actor.tenant,id:'worker'}});
 let planeProjectId:string|null=null,projectTaskKey:string|null=null;
 try {
  stage='database';await db.migrate();const team=await service.repo.createTeam(audit,`harness-e2e-team-${runShort}`);
  const url=await app.listen({host:'127.0.0.1',port:0}),worker=new PiWorker(new HttpHarnessClient(url,'plane-e2e-worker'),new FakePiEngine(),'worker',120000);
  const runCommand=async(input:CommandInput)=>{
   const submitted=await service.submit(actor,projectId,input,randomUUID());
   for(let n=0;n<100;n++){
    const row=(await db.query('SELECT * FROM commands WHERE tenant_id=$1 AND id=$2',[actor.tenant,submitted.id])).rows[0]!;
    if(row.status==='confirmed')return row;
    if(['rejected','conflict','outcome_unknown'].includes(String(row.status)))throw new Error(`harness_command_${String(row.status)}`);
    if(!await service.processOne('plane-e2e-dispatcher'))throw new Error('harness_command_not_dispatched');
   }
   throw new Error('harness_command_timeout');
  };
  const sync=async()=>{await pm.flush(200);const view=await pm.viewStatus(actor.tenant,projectId);if(view.status!=='synced'){const task=(await pm.mirror.read()).tasks.find(t=>t.key===view.retry_cursor);failureView={status:view.status,reason:view.reason,http_status:task?.http_status??null,retry_cursor:view.retry_cursor};throw new Error(`plane_sync_${view.status}`);}return view;};
  stage='create_project';const projectPrefix=process.env.PLANE_E2E_PROJECT_PREFIX??'harness_e2e_';if(!projectPrefix.startsWith('harness'))throw new Error('plane_e2e_prefix_invalid');
  await runCommand({kind:'CreateProject',payload:{user_choice:'new',team_id:team.teamId,name:`${projectPrefix}${runShort}`,runtime:{model:{provider:'fixture',id:'fixture-model'}}}});
  let view=await sync();planeProjectId=view.plane_project_id;assert(planeProjectId);projectTaskKey=(await pm.mirror.read()).tasks.find(t=>t.kind==='project')?.key??null;assert(projectTaskKey);
  stage='plan';const workitems=['one','two'].map(s=>({id:`work-${s}`,title:`e2e ${s} ${runShort}`,revision:1,state:'ready' as const,dependencies:[],evidence:[],accepted:false,actions:[]}));
  await runCommand({kind:'RevisePlan',payload:{workitems}});view=await sync();
  const plan=(await pm.readProject(actor.tenant,projectId))!.data;
  await service.setPolicy(actor,'*',null,1,`global-${run}`);await service.setPolicy(actor,projectId,'request_approval',0,`policy-${run}`);
  stage='approval';await service.approve(actor,projectId,{id:randomUUID(),decision:'approved',actorType:'user',authorizedApprover:true,planDigest:plan.plan_digest,policyVersion:1,expiresAt:Date.now()+600000,actions:['execute'],targets:workitems.map(w=>w.id)},`approval-${run}`);
  const results:{work_id:string;attempt_id:string;evidence:string[]}[]=[];
  for(const work of workitems){
   stage=`execute_${work.id}`;await runCommand({kind:'AssignWorkItem',payload:{member_id:team.memberId,workitem_id:work.id,work_revision:1}});
   for(let n=0;n<30;n++){if((await db.query('SELECT id FROM bindings WHERE tenant_id=$1 AND project_id=$2 AND workitem_id=$3',[actor.tenant,projectId,work.id])).rowCount)break;if(!await service.processOne('plane-e2e-dispatcher'))throw new Error('assignment_not_scheduled');}
   const execution=await worker.runOnce();assert.equal(execution?.phase,'succeeded');
   const attempt=(await db.query('SELECT id,recovery_cursor FROM attempts WHERE tenant_id=$1 AND id=$2',[actor.tenant,execution!.attempt_id])).rows[0]!;
   const evidence=(attempt.recovery_cursor as {evidence:string[]}).evidence;assert(evidence.length);
   await runCommand({kind:'RecordResult',payload:{workitem_id:work.id,attempt_id:String(attempt.id),evidence,leader_accepted:true}});await sync();results.push({work_id:work.id,attempt_id:String(attempt.id),evidence});
  }
  stage='acceptance';await runCommand({kind:'AcceptProject',payload:{evidence:results.flatMap(r=>r.evidence)}});await sync();
  const authoritative=(await pm.readProject(actor.tenant,projectId))!.data;assert.equal(authoritative.lifecycle,'accepted');assert.equal(authoritative.plan_digest,plan.plan_digest);assert.equal(authoritative.plan_revision,plan.plan_revision);
  const project=await native.getProject(planeProjectId),remoteIssues=await native.listIssues(planeProjectId),states=await native.listStates(planeProjectId);
  assert.equal(project.status,'confirmed');assert.equal(remoteIssues.status,'confirmed');assert.equal(states.status,'confirmed');
  if(project.status!=='confirmed'||remoteIssues.status!=='confirmed'||states.status!=='confirmed')throw new Error('plane_read_unavailable');
  assert(String(project.value.name).startsWith(projectPrefix));assert(String(project.value.description).startsWith('harness-'));assert(String(project.value.external_id).startsWith('harness-'));
  const completed=states.value.find(s=>s.group==='completed'),started=states.value.find(s=>s.group==='started');assert(completed&&started);
  const mirror=await pm.mirror.read(),ui=process.env.PLANE_UI_URL??'http://localhost:8090',uiUrl=new URL(ui);if(!['127.0.0.1','localhost','::1'].includes(uiUrl.hostname))throw new Error('plane_ui_requires_loopback');
  const projectUrl=`${uiUrl.toString().replace(/\/$/,'')}/${encodeURIComponent(config.workspace)}/projects/${planeProjectId}/issues/`;
  const issueEvidence:{id:string;identifier:string;url:string;state:string;comment_count:number;comments_http_status:number|null}[]=[];
  for(const work of workitems){
   const mapping=mirror.issues[JSON.stringify([actor.tenant,projectId,work.id])];assert(mapping);const item:PlaneObject|undefined=remoteIssues.value.find(i=>i.id===mapping.id);assert(item);assert.equal(item.state,completed.id);assert(String(item.description_html).includes(plan.plan_digest));
   assert(String(item.name).startsWith('harness-'));assert(String(item.external_id).startsWith('harness-'));
   const comments=await native.listComments(planeProjectId,item.id);assert.equal(comments.status,'confirmed');if(comments.status!=='confirmed')throw new Error('plane_comments_unavailable');
   assert(comments.value.some(c=>String(c.comment_html).includes('Harness execution result')));assert(comments.value.some(c=>String(c.comment_html).includes('accepted project delivery')));
   for(const evidence of results.find(r=>r.work_id===work.id)!.evidence)assert(comments.value.some(c=>String(c.comment_html).includes(evidence)));
   const identifier=`${view.identifier}-${item.sequence_id}`;issueEvidence.push({id:item.id,identifier,url:`${uiUrl.toString().replace(/\/$/,'')}/${encodeURIComponent(config.workspace)}/projects/${planeProjectId}/issues/${item.id}/`,state:String(item.state),comment_count:comments.value.length,comments_http_status:comments.http_status});
  }
  stage='external_change_and_conflict';const first=mirror.issues[JSON.stringify([actor.tenant,projectId,workitems[0]!.id])]!;
  const issuePath=`${native.base}/projects/${encodeURIComponent(planeProjectId)}/issues/${encodeURIComponent(first.id)}/`;
  const externalState=await http.request('PATCH',issuePath,{state:started.id});assert(externalState.status>=200&&externalState.status<300);
  const conflict=await native.updateIssue(`e2e-conflict-${run}`,planeProjectId,first.id,first.writeVersion,{name:`harness-conflict-${runShort}`});assert.equal(conflict.status,'conflict');
  const externalComment=await http.request('POST',`${issuePath}comments/`,{comment_html:`<p>harness-e2e-external-${runShort}</p>`});assert(externalComment.status>=200&&externalComment.status<300);
  const changes=await pm.pollExternal();assert(changes.some(c=>c.kind==='state'));assert(changes.some(c=>c.kind==='comment'));
  for(const change of changes){await service.recordPlaneExternalChange(change);await pm.ackExternal(change.id);}
  const restored=await http.request('PATCH',issuePath,{state:completed.id});assert(restored.status>=200&&restored.status<300);
  const restoredChanges=await pm.pollExternal();for(const change of restoredChanges){await service.recordPlaneExternalChange(change);await pm.ackExternal(change.id);}
  assert.equal((await pm.readProject(actor.tenant,projectId))!.data.lifecycle,'accepted');
  const approval=(await db.query("SELECT plan_digest,decision,pm_confirmed FROM approvals WHERE tenant_id=$1 AND project_id=$2",[actor.tenant,projectId])).rows;
  assert.equal(approval.length,1);assert.equal(approval[0]!.plan_digest,plan.plan_digest);assert.equal(approval[0]!.decision,'approved');assert.equal(approval[0]!.pm_confirmed,true);
  const attempts=(await db.query("SELECT phase,writable FROM attempts WHERE tenant_id=$1 AND id=ANY($2::text[])",[actor.tenant,results.map(r=>r.attempt_id)])).rows;
  assert.equal(attempts.length,2);assert(attempts.every(a=>a.phase==='succeeded'&&a.writable===false));
  const bindings=(await db.query("SELECT state FROM bindings WHERE tenant_id=$1 AND project_id=$2",[actor.tenant,projectId])).rows;assert(bindings.every(b=>b.state==='released'));
  const eventCount=(await db.query("SELECT count(*)::int AS n FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind='external_change_detected'",[actor.tenant,projectId])).rows[0]?.n;assert(Number(eventCount)>=2);
  const finalIssue=await native.getIssue(planeProjectId,first.id);assert.equal(finalIssue.status,'confirmed');if(finalIssue.status!=='confirmed')throw new Error('plane_issue_read_unavailable');assert.equal(finalIssue.value.state,completed.id);
  stage='unknown_branch';let upstreamStatus:number|null=null,postCount=0,dropped=false;
  const proxy=createServer((request,response)=>{void(async()=>{
   if(request.headers['x-api-key']!==config.apiKey||!request.url?.startsWith(`${native.base}/`)){response.writeHead(403);response.end();return;}
   const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(Buffer.from(chunk));const body=Buffer.concat(chunks);
   const upstream=await fetch(`${config.baseUrl}${request.url}`,{method:request.method??'GET',headers:{'X-Api-Key':config.apiKey,...(body.length?{'Content-Type':'application/json'}:{})},...(body.length?{body}:{}),redirect:'error',signal:AbortSignal.timeout(10000)});
   const bytes=Buffer.from(await upstream.arrayBuffer());
   if(request.method==='POST'&&request.url===`${issuePath}comments/`){postCount++;upstreamStatus=upstream.status;if(!dropped&&upstream.status===201){dropped=true;request.socket.destroy();return;}}
   const retryAfter=upstream.headers.get('retry-after');response.writeHead(upstream.status,{'Content-Type':upstream.headers.get('content-type')??'application/json',...(retryAfter?{'Retry-After':retryAfter}:{})});response.end(bytes);
  })().catch(()=>{if(!response.headersSent)response.writeHead(502);response.end();});});
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening');let unknownResult:{scenario:string;status:string;upstream_http:number|null;reconciled:string;reconciliation_http:number|null;repeated:string;actual_posts:number;matching_comments:number};
  try{
   const port=(proxy.address() as {port:number}).port,client=new PlaneNativeClient(new PlaneHttpClient({...config,baseUrl:`http://127.0.0.1:${port}`}),resolve(root,'unknown-live-requests.json'));
   const key=`unknown-comment-${run}`,html=`<p>harness-e2e-unknown-${runShort}</p>`;
   const unknown=await client.addComment(key,planeProjectId,first.id,html);assert.equal(unknown.status,'outcome_unknown');assert.equal(upstreamStatus,201);
   const reconciled=await client.reconcile(key);assert.equal(reconciled.status,'confirmed');const repeated=await client.addComment(key,planeProjectId,first.id,html);assert.equal(repeated.status,'confirmed');
   const journal=await client.journal.read(),marker=journal.operations[key]?.marker;assert(marker);
   const comments=await native.listComments(planeProjectId,first.id);assert.equal(comments.status,'confirmed');if(comments.status!=='confirmed')throw new Error('plane_comments_unavailable');
   const matching=comments.value.filter(c=>String(c.comment_html).includes(`harness-request-${marker}`)).length;assert.equal(matching,1);assert.equal(postCount,1);
   unknownResult={scenario:'Plane accepted comment; local proxy dropped response',status:unknown.status,upstream_http:upstreamStatus,reconciled:reconciled.status,reconciliation_http:reconciled.http_status,repeated:repeated.status,actual_posts:postCount,matching_comments:matching};
  }finally{proxy.closeAllConnections();await new Promise<void>(resolveClose=>proxy.close(()=>resolveClose()));}
  const tasks=(await pm.mirror.read()).tasks.map(t=>({kind:t.kind,operation:(JSON.parse(t.key) as string[])[0],method:t.kind==='update'?'PATCH':'POST',work_id:t.workId,status:t.state,http_status:t.http_status}));assert(tasks.every(t=>t.status==='confirmed'));
  const output={status:'passed',run_id:run,harness_project_id:projectId,database_schema:schema,plane_project_url:projectUrl,plane_project_id:planeProjectId,plan_revision:plan.plan_revision,plan_digest:plan.plan_digest,issues:issueEvidence,readbacks:{project:project.http_status,issues:remoteIssues.http_status,states:states.http_status,final_issue:finalIssue.http_status},writebacks:tasks,external_change:{patch_http:externalState.status,comment_http:externalComment.status,restore_http:restored.status,recorded_events:eventCount},conflict:{status:conflict.status,reason:conflict.status==='conflict'?conflict.reason:null,read_http:conflict.http_status,patch_dispatched:false},unknown:unknownResult,engine:'fixture',job_backend:'fixture, not used',results,evidence_dir:root,cleanup:process.env.PLANE_E2E_CLEANUP==='1'?'requested':'retained'};
  if(process.env.PLANE_E2E_CLEANUP==='1'){cleanupResult=await native.deleteOwnedProject(projectTaskKey,planeProjectId);if((cleanupResult as {status:string}).status!=='confirmed')throw new Error('plane_cleanup_unconfirmed');}
  stage='save_evidence';await writeFile(resolve(root,'result.json'),`${JSON.stringify({...output,cleanup_result:cleanupResult},null,2)}\n`,{mode:0o600});console.log(JSON.stringify({...output,cleanup_result:cleanupResult},null,2));
 } finally {await app.close();await db.close();}
} catch(error){
 // Do not serialize exception causes, HTTP responses, environment, or credentials.
 const safe=error instanceof Error&&/^(plane_|harness_|assignment_)[a-z_]+$/.test(error.message)?error.message:'assertion_or_runtime_failure';
 console.error(JSON.stringify({status:'failed',stage,reason:safe,plane_view:failureView,evidence_dir:evidenceDir}));process.exitCode=1;
}
