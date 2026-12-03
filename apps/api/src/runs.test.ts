import { afterEach, beforeEach, expect, test } from 'vitest';
import { appendEvent, id, type Database } from '@harness/db';
import { createHarnessFixture, fixtureWork, operationInput } from '../../harness/src/testing.js';
import { LEADER_PLAN_WORKITEM_ID } from '../../harness/src/leader/activation.js';
import { buildHarnessApp } from '../../harness/src/app.js';
import { publicStreamMeta, publicStreamPage, readRunView } from '../../harness/src/runs.js';
import { buildApiApp } from './app.js';
import { StaticTokenAuthenticator } from './auth.js';
import { HarnessHttpError, type HarnessClient } from './client.js';
let f:Awaited<ReturnType<typeof createHarnessFixture>>,internal:ReturnType<typeof buildHarnessApp>,api:ReturnType<typeof buildApiApp>;
const auth={authorization:'Bearer user'};
beforeEach(async()=>{
 f=await createHarnessFixture();internal=buildHarnessApp(f.service,{internal:{kind:'api',tenant:f.actor.tenant,id:'api'}});
 const client:HarnessClient={async request<T>(method:'GET'|'POST',path:string,body?:unknown){
  // The harness exposes its WBS-6.2 read projection at these paths; the API SSE route consumes them.
  const url=new URL(path,'http://internal'),stream=/^\/internal\/projects\/([^/]+)\/public-events(\/meta)?$/.exec(url.pathname);
  if(stream){const projectId=decodeURIComponent(stream[1]!);return (stream[2]
   ? await publicStreamMeta(f.db,f.actor.tenant,projectId)
   : await publicStreamPage(f.db,f.actor.tenant,projectId,url.searchParams.get('after')??'0',Number(url.searchParams.get('limit')??'200'))) as T;}
  const response=await internal.inject({method,url:path,headers:body===undefined?{authorization:'Bearer internal'}:{authorization:'Bearer internal','content-type':'application/json'},...(body===undefined?{}:{payload:JSON.stringify(body)})});const data=response.json();if(response.statusCode>=400)throw new HarnessHttpError(response.statusCode,data);return data as T;}};
 api=buildApiApp({harness:{tenant:client},auth:new StaticTokenAuthenticator({user:f.actor}),webhooks:{},ssePollMs:20});
});
afterEach(async()=>{await api.close();await internal.close();await f.close();});
const plan=async(state:'ready'|'done'|'blocked'|'in_progress'|'awaiting_leader_review'|'failed',accepted=false)=>f.plan([{...fixtureWork,state,accepted}]);
async function summary(){const response=await api.inject({url:`/v1/projects/${f.projectId}/run-summary`,headers:auth});expect(response.statusCode).toBe(200);return response.json() as Record<string,unknown>&{progress:{done:number;total:number;percent:number|null};phase:string;blocked:{workitem_id:string;reason:string}[];delivery_ready:boolean};}

test('the reserved leader planning workitem never counts against business progress',async()=>{
 await plan('ready');const reserved={...fixtureWork,id:LEADER_PLAN_WORKITEM_ID,title:'Leader 规划',state:'ready' as const};
 const counts=async()=>(await summary() as unknown as {counts:{workitems_total:number;workitems_accepted:number}});
 await f.plan([reserved]);
 const onlyReserved=await summary();expect(onlyReserved.progress).toMatchObject({done:0,total:0});expect(onlyReserved.progress.percent).not.toBe(100);
 expect((await counts()).counts).toMatchObject({workitems_total:0,workitems_accepted:0});expect(onlyReserved.phase).toBe('planning');

 const real=(index:number)=>({...fixtureWork,id:`real-${String(index)}`,title:`Real ${String(index)}`,state:'done' as const,accepted:true});
 await f.plan([reserved,real(0),real(1),real(2)]);
 const finished=await summary();
 expect(finished.progress).toMatchObject({done:3,total:3,percent:100});
 expect((await counts()).counts).toMatchObject({workitems_total:3,workitems_accepted:3});
 expect(finished.delivery_ready).toBe(true);expect(finished.phase).toBe('awaiting_user_acceptance');
 expect(finished.blocked).toEqual([]);

 await f.plan([{...reserved,state:'blocked' as const,revision:2},real(0)]);
 const blockedReserved=await summary();
 expect(blockedReserved.progress).toMatchObject({done:1,total:1,percent:100});
 expect(blockedReserved.blocked).toEqual([]);expect(blockedReserved.phase).toBe('awaiting_user_acceptance');
});

test('run summary follows accepted workitem progress and keeps phase separate',async()=>{
 const empty=await summary();expect(empty).toMatchObject({project_id:f.projectId,lifecycle:'active',phase:'planning'});expect(empty.progress).toMatchObject({done:0,total:0,percent:null});expect(empty.delivery_ready).toBe(false);
 await plan('blocked');const blocked=await summary();expect(blocked.progress).toMatchObject({done:0,total:1,percent:0});expect(blocked.phase).toBe('rework');expect(blocked.blocked[0]).toMatchObject({workitem_id:'work',reason:'workitem_blocked'});
 await plan('in_progress');const review=await summary();expect(review.phase).toBe('leader_review');expect(review.phase).not.toBe('planning');
 await plan('failed');const failed=await summary();expect(failed.phase).toBe('rework');
 await plan('done',true);const done=await summary();expect(done.progress).toMatchObject({done:1,total:1,percent:100});expect(done.phase).toBe('awaiting_user_acceptance');expect(done.delivery_ready).toBe(true);
 expect((await api.inject({url:`/v1/projects/missing/run-summary`,headers:auth})).statusCode).toBe(404);
});

test('workitem run projects real attempt phase, tool calls, and operation observations',async()=>{
 await plan('ready');const assigned=await f.assigned();const lease=await f.lease();const input=operationInput(lease);
 await f.service.ingestEvents(f.actor.tenant,'worker',lease.id,lease.claim_generation,'tool-batch',[
  {local_seq:1,kind:'tool.started',payload:{tool:'propose_operation',tool_call_id:input.tool_call_id,effect_id:input.effect_id,action:'save',target:'job1'}},
  {local_seq:2,kind:'tool.finished',payload:{tool:'propose_operation',tool_call_id:input.tool_call_id,effect_id:input.effect_id,outcome:'confirmed',duration_ms:12}},
 ]);
 await f.service.proposeOperation(f.actor.tenant,'worker',input);
 const response=await api.inject({url:`/v1/projects/${f.projectId}/workitems/work/run`,headers:auth});expect(response.statusCode).toBe(200);
 const run=response.json() as {revision:number;attempts:{attempt_id:string;phase:string;tool_calls:{tool:string;outcome:string;ms:number|null}[]}[];side_chat_enabled:boolean;freshness:{stale:boolean}};
 expect(run).toMatchObject({workitem_id:'work',revision:1,side_chat_enabled:true});
 expect(run.attempts[0]).toMatchObject({attempt_id:assigned.attempt.id,phase:'running'});
 expect(run.attempts[0]?.tool_calls[0]).toMatchObject({tool:'propose_operation',outcome:'confirmed',ms:12});
 expect(run.freshness.stale).toBe(false);
 const kinds=(await f.db.query("SELECT kind FROM project_events WHERE tenant_id=$1 AND project_id=$2 ORDER BY seq",[f.actor.tenant,f.projectId])).rows.map(row=>String(row.kind));
 expect(kinds).toEqual(expect.arrayContaining(['run.phase_changed','tool.started','tool.finished','operation.observed']));
 expect((await api.inject({url:`/v1/projects/${f.projectId}/workitems/nope/run`,headers:auth})).statusCode).toBe(404);
});

test('public SSE redacts secrets and paths and resumes after Last-Event-ID',async()=>{
 const first=await api.inject({url:`/v1/projects/${f.projectId}/events?once=1`,headers:auth});expect(first.statusCode).toBe(200);
 const initial=first.body;const eventId=/^id: (\d+)$/m.exec(initial)?.[1];expect(eventId).toBeTruthy();
 await f.db.transaction(c=>appendEvent(c,{tenant:f.actor.tenant,actor:'redaction-test',correlation:'redaction'} ,f.projectId,'tool.finished',{
  tool_call_id:'call-1',tool:'propose_operation',outcome:'error',reason_code:'failed',prompt:'full prompt must not leak',target:'/Users/alice/private/job.yaml',api_key:'sk-super-secret-value',
 }));
 const resumed=await api.inject({url:`/v1/projects/${f.projectId}/events?once=1`,headers:{...auth,'last-event-id':eventId!}});expect(resumed.statusCode).toBe(200);
 expect(resumed.body).toContain('event: tool.finished');
 expect(resumed.body).not.toContain('/Users/alice');expect(resumed.body).not.toContain('sk-super-secret-value');expect(resumed.body).not.toContain('full prompt must not leak');
 expect(resumed.body).toContain('job.yaml');
});

test('side chat exposes read-only attempt context without creating commands or rows',async()=>{
 await plan('ready');await f.assigned();const lease=await f.lease();
 const count=async()=>Promise.all(['mailbox','execution_leases','attempts','commands'].map(async table=>Number((await f.db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n)));
 const before=await count();
 const response=await api.inject({method:'POST',url:`/v1/projects/${f.projectId}/side-chat`,headers:{...auth,'content-type':'application/json'},payload:{question:'这个工作项现在怎么样了？',workitem_id:'work',attempt_id:lease.manifest.attempt_id}});
 expect(response.statusCode).toBe(200);const body=response.json() as {read_only:boolean;context:{workitem_id:string;attempt_id:string};snapshot_generation:number;observed_at:string;stale:boolean;answer:string};
 expect(body).toMatchObject({read_only:true,context:{workitem_id:'work',attempt_id:lease.manifest.attempt_id},snapshot_generation:0,stale:false});
 expect(body.observed_at).toEqual(expect.any(String));expect(body.answer).toContain('工作项');expect(await count()).toEqual(before);
 expect((await api.inject({method:'POST',url:`/v1/projects/${f.projectId}/side-chat`,headers:{...auth,'content-type':'application/json'},payload:{question:'越权',attempt_id:id()}})).statusCode).toBe(404);
});

const sseEvents=(body:string)=>[...body.matchAll(/^id: (\d+)\nevent: ([^\n]+)\ndata: (.+)$/gm)].map(match=>({id:match[1]!,kind:match[2]!,data:JSON.parse(match[3]!) as {data:Record<string,unknown>;observed_at:string;legacy:boolean}}));

test('WBS-6.2 public stream replays committed rows by seq and never leaks tokens or digests',async()=>{
 const append=(data:Record<string,unknown>)=>f.service.repo.appendPublicEvent(f.a,f.projectId,'tool.finished',data);
 await append({tool:'propose_operation',outcome:'confirmed',tool_call_id:'call-1',api_key:'sk-super-secret-value',token:'ghp_AAAAAAAAAAAAAAAAAAAAAAAA',plan_digest:'sha256:deadbeef',target:'/Users/alice/private/job.yaml',workitem_id:'work'});
 const first=await api.inject({url:`/v1/projects/${f.projectId}/events?once=1`,headers:auth});expect(first.statusCode).toBe(200);
 const events=sseEvents(first.body);
 expect(events.map(event=>event.id)).toEqual(['1']);
 expect(events[0]).toMatchObject({kind:'tool.finished',data:{legacy:false}});
 expect(events[0]!.data.data).toMatchObject({tool:'propose_operation',outcome:'confirmed',tool_call_id:'call-1',workitem_id:'work'});
 for(const leaked of ['sk-super-secret-value','ghp_AAAAAAAAAAAAAAAAAAAAAAAA','sha256:deadbeef','/Users/alice']) expect(first.body).not.toContain(leaked);
 expect(first.body).toContain('job.yaml');

 await append({tool:'propose_operation',outcome:'failed',reason_code:'tool_error'});
 const resumed=await api.inject({url:`/v1/projects/${f.projectId}/events?once=1`,headers:{...auth,'last-event-id':events.at(-1)!.id}});
 const tail=sseEvents(resumed.body);
 expect(tail.map(event=>event.id)).toEqual(['2']);
 expect(tail[0]!.data.data).toMatchObject({outcome:'failed',reason_code:'tool_error'});
 // Reconnect with the highest id yields nothing: a cursor is never re-delivered.
 const idle=await api.inject({url:`/v1/projects/${f.projectId}/events?once=1`,headers:{...auth,'last-event-id':'2'}});
 expect(sseEvents(idle.body)).toEqual([]);
 const expired=await api.inject({url:`/v1/projects/${f.projectId}/events?once=1`,headers:{...auth,'last-event-id':'999'}});
 expect(expired.statusCode).toBe(409);expect(expired.json()).toEqual({error:'invalid_cursor',reload_snapshot:true});
});

test('WBS-6.2 legacy fallback marks events legacy:true and keeps the old envelope when the public stream is empty',async()=>{
 await f.command({kind:'Message',payload:{text:'legacy-fallback'}});
 expect(Number((await f.db.query('SELECT count(*)::int AS n FROM public_stream_events')).rows[0]?.n)).toBe(0);
 const response=await api.inject({url:`/v1/projects/${f.projectId}/events?once=1`,headers:auth});expect(response.statusCode).toBe(200);
 const events=sseEvents(response.body),legacyIds=(await f.db.query('SELECT seq FROM project_events WHERE tenant_id=$1 AND project_id=$2 ORDER BY seq',[f.actor.tenant,f.projectId])).rows.map(row=>String(row.seq));
 expect(events.length).toBeGreaterThan(0);
 expect(events.map(event=>event.id)).toEqual(legacyIds);
 expect(events.every(event=>event.data.legacy===true)).toBe(true);
 expect(Object.keys(events[0]!.data).sort()).toEqual(['data','legacy','observed_at']);
});

test('WBS-6.3 run-summary and workitem run derive counts from one snapshot and gate delivery_ready on release proof',async()=>{
 await plan('ready');await f.assigned();
 const unreleased=await summary();
 const runResponse=await api.inject({url:`/v1/projects/${f.projectId}/workitems/work/run`,headers:auth});expect(runResponse.statusCode).toBe(200);
 const run=runResponse.json() as {counts:Record<string,number>;delivery_ready:boolean;blocked:{workitem_id:string;reason:string}[];phase:string;last_event_at:string};
 expect(unreleased).toMatchObject({delivery_ready:false,release_proof:'unreleased_attempts',counts:{workitems_total:1,workitems_accepted:0,active_attempts:1,writable_attempts:1,released_attempts:0}});
 expect(run.counts).toEqual(unreleased.counts);
 expect(run.delivery_ready).toBe(unreleased.delivery_ready);expect(run.phase).toBe(unreleased.phase);
 expect(run.blocked).toEqual((unreleased as unknown as {blocked:{workitem_id:string;reason:string}[]}).blocked);
 expect(run.last_event_at).toBe((unreleased as unknown as {last_event_at:string}).last_event_at);
 expect((unreleased as unknown as {delivery_blockers:{code:string}[]}).delivery_blockers.map(item=>item.code)).toEqual(expect.arrayContaining(['workitems_incomplete','unreleased_attempt','writable_attempt']));
 const request=await f.service.repo.recordApprovalRequest(f.a,{projectId:f.projectId,workitemId:'work',planDigest:'sha256:plan',actions:['save'],targets:['job1'],expiresAt:Date.now()+600000});
 await f.service.repo.presentApprovalRequest(f.a,String(request.id),{summary:'save job1'});
 const withApproval=await api.inject({url:`/v1/projects/${f.projectId}/workitems/work/run`,headers:auth});expect(withApproval.statusCode).toBe(200);
 expect((withApproval.json() as {approvals:{approval_id:string;workitem_id:string;state:string}[]}).approvals).toEqual([{approval_id:String(request.id),workitem_id:'work',state:'presented',decided_by:null,reason:null,at:expect.any(String)}]);
 // Accepting every workitem is not delivery: the writable attempt still owns the workspace.
 await plan('done',true);
 const acceptedButOwned=await summary();
 expect(acceptedButOwned.progress).toMatchObject({done:1,total:1});
 expect(acceptedButOwned.delivery_ready).toBe(false);
 expect(acceptedButOwned.phase).toBe('executing');
 expect((acceptedButOwned as unknown as {release_proof:string;delivery_blockers:{code:string}[]}).release_proof).toBe('unreleased_attempts');
 expect((acceptedButOwned as unknown as {delivery_blockers:{code:string}[]}).delivery_blockers.map(item=>item.code)).toContain('unreleased_attempt');
});

test('WBS-6.3 run-view stays at three queries with a hundred workitems',async()=>{
 await plan('ready');
 await f.plan(Array.from({length:100},(_,index)=>({...fixtureWork,id:`bulk-${String(index)}`,title:`Bulk ${String(index)}`,revision:1,state:'ready' as const})));
 const calls:string[]=[];
 const counted={query:async(sql:string,values?:unknown[])=>{calls.push(sql);return f.db.query(sql,values??[]);}} as unknown as Database;
 const snapshot=await readRunView(counted,f.actor.tenant,f.projectId);
 expect(snapshot.counts.workitems_total).toBe(100);
 expect(calls).toHaveLength(3);
 expect(calls.filter(sql=>/FROM attempts/i.test(sql))).toHaveLength(1);
 expect(calls.filter(sql=>/FROM project_events/i.test(sql))).toHaveLength(1);
});
