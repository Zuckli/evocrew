import { afterEach, beforeEach, expect, test } from 'vitest';
import { createHmac } from 'node:crypto';
import { createHarnessFixture } from '../../harness/src/testing.js';
import { buildHarnessApp } from '../../harness/src/app.js';
import { buildApiApp } from './app.js';
import { StaticTokenAuthenticator } from './auth.js';
import { HarnessHttpError, type HarnessClient } from './client.js';
let f:Awaited<ReturnType<typeof createHarnessFixture>>,internal:ReturnType<typeof buildHarnessApp>,api:ReturnType<typeof buildApiApp>;
let client:HarnessClient;
const authHeaders={authorization:'Bearer user'};
beforeEach(async()=>{
 f=await createHarnessFixture();internal=buildHarnessApp(f.service,{internal:{kind:'api',tenant:f.actor.tenant,id:'api'}});
 client={async request<T>(method:'GET'|'POST',path:string,body?:unknown){const response=await internal.inject({method,url:path,headers:{authorization:'Bearer internal'},...(body===undefined?{}:{payload:JSON.stringify(body),headers:{authorization:'Bearer internal','content-type':'application/json'}})});const data=response.json();if(response.statusCode>=400)throw new HarnessHttpError(response.statusCode,data);return data as T;}};
 api=buildApiApp({harness:{tenant:client},auth:new StaticTokenAuthenticator({user:f.actor,limited:{...f.actor,id:'limited',projects:['project'],canApprove:false},other:{...f.actor,id:'other',projects:[]},worker:{...f.actor,role:'worker'},foreign:{...f.actor,tenant:'foreign'}}),webhooks:{plane:{tenant:f.actor.tenant,actor_id:'webhook',secret:'fixture-webhook-secret'}},ssePollMs:20});
});
afterEach(async()=>{await api.close();await internal.close();await f.close();});
test('TA-17 authentication and explicit project scope enforced on every public read/write',async()=>{
 expect((await api.inject('/v1/projects')).statusCode).toBe(401);
 expect((await api.inject({url:'/v1/projects',headers:{authorization:'Bearer foreign'}})).statusCode).toBe(403);
 expect((await api.inject({url:'/v1/teams',headers:{authorization:'Bearer other'}})).json()).toEqual([]);
 expect((await api.inject({url:'/v1/projects',headers:{authorization:'Bearer worker'}})).statusCode).toBe(401);
 expect((await api.inject({url:'/v1/projects/project',headers:{authorization:'Bearer other'}})).statusCode).toBe(403);
 expect((await api.inject({url:'/v1/projects',headers:{authorization:'Bearer other'}})).json()).toEqual([]);
 expect((await api.inject({url:'/v1/me',headers:authHeaders})).json()).toMatchObject({actor_id:'user',tenant_id:'tenant',can_approve:true});
});
test('TA-05 202 means only persisted acceptance, same key returns original command, different payload conflicts',async()=>{
 const request={method:'POST' as const,url:'/v1/projects/project/commands',headers:{...authHeaders,'idempotency-key':'message'},payload:{kind:'Message',payload:{text:'new requirement'}}};
 const first=await api.inject(request);expect(first.statusCode).toBe(202);expect(first.json()).toMatchObject({status:'accepted'});
 const row=await api.inject({url:first.json().status_url,headers:authHeaders});expect(row.json().status).toBe('accepted');
 const again=await api.inject(request);expect(again.json().command_id).toBe(first.json().command_id);
 expect((await api.inject({...request,payload:{kind:'Message',payload:{text:'different'}}})).statusCode).toBe(409);
 await f.service.processOne('dispatcher');expect((await api.inject({url:first.json().status_url,headers:authHeaders})).json().status).toBe('confirmed');
});
test('TA-05 malformed command and missing idempotency key rejected before persistence',async()=>{
 const count=(await f.db.query('SELECT count(*)::int AS n FROM commands')).rows[0]?.n;
 expect((await api.inject({method:'POST',url:'/v1/projects/project/commands',headers:authHeaders,payload:{kind:'Message',payload:{text:'x'}}})).statusCode).toBe(400);
 expect((await api.inject({method:'POST',url:'/v1/projects/project/commands',headers:{...authHeaders,'idempotency-key':'bad'},payload:{kind:'Message',payload:{},actor:{tenant:'victim'}}})).statusCode).toBe(400);
 expect((await f.db.query('SELECT count(*)::int AS n FROM commands')).rows[0]?.n).toBe(count);
});
test('TA-18 read-only side chat cannot submit stop requests or mutate mailbox',async()=>{
 const before=(await f.db.query('SELECT count(*)::int AS n FROM mailbox')).rows[0]?.n;
 const result=await api.inject({method:'POST',url:'/v1/projects/project/side-chat',headers:authHeaders,payload:{question:'停掉训练，改参数并重新分配资源'}});
 expect(result.statusCode).toBe(200);expect(result.json()).toMatchObject({read_only:true,stale_reason:null});expect(result.json().snapshot_at).toBeTruthy();expect(result.json().source_observed_at).toBeTruthy();
 expect((await f.db.query('SELECT count(*)::int AS n FROM mailbox')).rows[0]?.n).toBe(before);
});
test('TA-05 durable SSE Last-Event-ID replay excludes already delivered events',async()=>{
 const initial=await api.inject({url:'/v1/projects/project/events?once=1',headers:authHeaders});expect(initial.headers['content-type']).toContain('text/event-stream');
 const cursors=[...initial.body.matchAll(/^id: (\d+)$/gm)].map(m=>m[1]!);const last=cursors.at(-1)!;
 await f.command({kind:'Message',payload:{text:'later'}});
 const resumed=await api.inject({url:'/v1/projects/project/events?once=1',headers:{...authHeaders,'last-event-id':last}});
 const ids=[...resumed.body.matchAll(/^id: (\d+)$/gm)].map(m=>BigInt(m[1]!));expect(ids.length).toBeGreaterThan(0);expect(ids.every(v=>v>BigInt(last))).toBe(true);
});
test('TA-05 expired SSE cursor returns explicit snapshot reload instruction',async()=>{
 await f.command({kind:'Message',payload:{text:'one'}});await f.command({kind:'Message',payload:{text:'two'}});
 const first=(await f.db.query('SELECT min(seq) AS seq FROM project_events')).rows[0]!.seq;
 await f.db.query('DELETE FROM project_events WHERE seq<(SELECT max(seq) FROM project_events)');
 const response=await api.inject({url:'/v1/projects/project/events?once=1',headers:{...authHeaders,'last-event-id':String(first)}});expect(response.statusCode).toBe(409);expect(response.json()).toEqual({error:'cursor_expired',reload_snapshot:true});
});
test('TA-14 structured approval checks authorized user and binds displayed plan digest',async()=>{
 const payload={plan_digest:'plan-1',policy_version:1,decision:'approved',expires_at:Date.now()+60000,actions:['execute'],targets:['work']};
 expect((await api.inject({method:'POST',url:'/v1/projects/project/approvals',headers:{authorization:'Bearer limited','idempotency-key':'approval'},payload})).statusCode).toBe(403);
 const allowed=await api.inject({method:'POST',url:'/v1/projects/project/approvals',headers:{...authHeaders,'idempotency-key':'approval'},payload});expect(allowed.statusCode).toBe(200);
 const again=await api.inject({method:'POST',url:'/v1/projects/project/approvals',headers:{...authHeaders,'idempotency-key':'approval'},payload});expect(again.json().approval_id).toBe(allowed.json().approval_id);
 expect((await f.db.query('SELECT * FROM approvals')).rowCount).toBe(1);
});
test('TA-11 revocation response proves durable barrier while PM sync is pending',async()=>{
 const response=await api.inject({method:'POST',url:'/v1/projects/project/revoke',headers:{...authHeaders,'idempotency-key':'revoke'},payload:{}});
 expect(response.statusCode).toBe(200);expect(response.json()).toMatchObject({frozen:true,pm_sync:'revocation_pending'});
 expect((await f.db.query('SELECT * FROM barriers WHERE id=$1',[response.json().barrier_id])).rowCount).toBe(1);
});
test('TA-01 Superagent requires user routing choice and never creates project while undecided',async()=>{
 const before=(await f.db.query('SELECT count(*)::int AS n FROM commands')).rows[0]?.n;
 const result=await api.inject({method:'POST',url:'/v1/superagent/route',headers:authHeaders,payload:{choice:'undecided',message:'新的想法'}});expect(result.json()).toMatchObject({status:'routing_pending',requires_user_choice:true});
 expect((await f.db.query('SELECT count(*)::int AS n FROM commands')).rows[0]?.n).toBe(before);
 const chosen=await api.inject({method:'POST',url:'/v1/superagent/route',headers:{...authHeaders,'idempotency-key':'route'},payload:{choice:'existing',project_id:'project',message:'补充此项目'}});expect(chosen.statusCode).toBe(202);
});
test('TA-05 PM webhook authenticates exact bytes and deduplicates only after inbox persistence',async()=>{
 const payload=JSON.stringify({event_id:'external1',project_id:'project',source_revision:1,payload:{text:'comment'}}),timestamp=String(Math.floor(Date.now()/1000));
 const signature='sha256='+createHmac('sha256','fixture-webhook-secret').update(timestamp+'.'+payload).digest('hex');
 const request={method:'POST' as const,url:'/v1/webhooks/pm/plane',headers:{'content-type':'application/json','x-webhook-timestamp':timestamp,'x-webhook-signature':signature},payload};
 const first=await api.inject(request);expect(first.statusCode).toBe(202);expect(first.json().accepted).toBe(true);
 expect((await api.inject(request)).json().accepted).toBe(false);
 expect((await api.inject({...request,payload:payload.replace('comment','tampered')})).statusCode).toBe(403);
 expect((await f.db.query("SELECT * FROM inbox WHERE message_id='external1'")).rowCount).toBe(1);
});
test('TA-05 expired webhook signature and malformed JSON are rejected without ACK',async()=>{
 const response=await api.inject({method:'POST',url:'/v1/webhooks/pm/plane',headers:{'x-webhook-timestamp':'1','x-webhook-signature':'sha256='+'0'.repeat(64)},payload:{}});expect(response.statusCode).toBe(403);
 expect((await api.inject({method:'POST',url:'/v1/projects/project/commands',headers:{...authHeaders,'content-type':'application/json'},payload:'{broken'})).statusCode).toBe(400);
});
test('TA-05 real HTTP SSE stream sends persisted event and closes cleanly on client abort',async()=>{
 const address=await api.listen({host:'127.0.0.1',port:0}),abort=new AbortController();
 const response=await fetch(`${address}/v1/projects/project/events`,{headers:authHeaders,signal:abort.signal});expect(response.status).toBe(200);
 const reader=response.body!.getReader();const first=await reader.read();expect(new TextDecoder().decode(first.value)).toContain('id: ');abort.abort();await reader.cancel().catch(()=>{});
});
test('TA-11 unavailable Harness cannot claim revocation has frozen execution',async()=>{
 const unavailable:HarnessClient={async request<T>():Promise<T>{throw new Error('transport timeout');}};
 const isolated=buildApiApp({harness:{tenant:unavailable},auth:new StaticTokenAuthenticator({user:f.actor}),webhooks:{}});
 const response=await isolated.inject({method:'POST',url:'/v1/projects/project/revoke',headers:{...authHeaders,'idempotency-key':'revocation'},payload:{}});
 expect(response.statusCode).toBe(503);expect(response.json().frozen).not.toBe(true);await isolated.close();
});
test('TA-05 completely pruned event history also expires an old SSE cursor',async()=>{
 const first=(await f.db.query('SELECT min(seq) AS seq FROM project_events')).rows[0]!.seq;await f.db.query('DELETE FROM project_events');
 const response=await api.inject({url:'/v1/projects/project/events?once=1',headers:{...authHeaders,'last-event-id':String(first)}});expect(response.statusCode).toBe(409);expect(response.json().reload_snapshot).toBe(true);
});
test('TA-05 kind-specific invalid payload is rejected before durable acceptance',async()=>{
 for(const body of [{kind:'Message',payload:{text:7}},{kind:'AssignWorkItem',payload:{workitem_id:'w'}},{kind:'RevisePlan',payload:{workitems:[{id:'w',revision:0}]}}]) {
  const result=await api.inject({method:'POST',url:'/v1/projects/project/commands',headers:{...authHeaders,'idempotency-key':JSON.stringify(body)},payload:body});expect(result.statusCode).toBe(400);
 }
 expect((await f.db.query("SELECT * FROM commands WHERE kind IN ('Message','AssignWorkItem','RevisePlan')")).rowCount).toBe(0);
});
test('TA-19 user-provided verified flag cannot register an object without host integrity evidence',async()=>{
 const response=await api.inject({method:'POST',url:'/v1/projects/project/commands',headers:{...authHeaders,'idempotency-key':'fake-asset'},payload:{kind:'RegisterAsset',payload:{asset_id:'asset',name:'Invented',version:'v1',validation:'V1',verified:true,object_ref:'unknown/object'}}});
 expect(response.statusCode).toBe(403);expect(response.json().error).toBe('asset_verification_required');expect((await f.db.query("SELECT * FROM commands WHERE kind='RegisterAsset'")).rowCount).toBe(0);
});

test('TA-40 approval requests are listable and decidable through the public surface',async()=>{
 const list=await api.inject({url:`/v1/projects/${f.projectId}/approval-requests`,headers:authHeaders});
 expect(list.statusCode).toBe(200);
 expect(Array.isArray(list.json().items)).toBe(true);
 const decided=await api.inject({method:'POST',url:'/v1/approval-requests/00000000-0000-4000-8000-000000000000/decide',headers:{...authHeaders,'content-type':'application/json'},payload:JSON.stringify({decision:'approved'})});
 expect(decided.statusCode).toBeGreaterThanOrEqual(400);
 expect(decided.statusCode).toBeLessThan(500);
});
