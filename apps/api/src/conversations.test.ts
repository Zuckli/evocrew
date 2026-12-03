import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createHarnessFixture } from '../../harness/src/testing.js';
import { buildHarnessApp } from '../../harness/src/app.js';
import { buildApiApp } from './app.js';
import { StaticTokenAuthenticator } from './auth.js';
import { HarnessHttpError, type HarnessClient } from './client.js';
let f:Awaited<ReturnType<typeof createHarnessFixture>>,internal:ReturnType<typeof buildHarnessApp>,api:ReturnType<typeof buildApiApp>;
const auth={authorization:'Bearer user'},json={...auth,'content-type':'application/json'};
beforeEach(async()=>{
 f=await createHarnessFixture();internal=buildHarnessApp(f.service,{internal:{kind:'api',tenant:f.actor.tenant,id:'api'}});
 const client:HarnessClient={async request<T>(method:'GET'|'POST',path:string,body?:unknown){const response=await internal.inject({method,url:path,headers:body===undefined?{authorization:'Bearer internal'}:{authorization:'Bearer internal','content-type':'application/json'},...(body===undefined?{}:{payload:JSON.stringify(body)})});const data=response.json();if(response.statusCode>=400)throw new HarnessHttpError(response.statusCode,data);return data as T;}};
 api=buildApiApp({harness:{tenant:client},auth:new StaticTokenAuthenticator({user:f.actor,other:{...f.actor,id:'other'},foreign:{...f.actor,tenant:'foreign'}}),webhooks:{},ssePollMs:20});
});
afterEach(async()=>{await api.close();await internal.close();await f.close();});
function headers(key=randomUUID()){return {...json,'idempotency-key':key};}
async function create(title='新会话',key=randomUUID(),clientConversationId?:string){
 const response=await api.inject({method:'POST',url:'/v1/conversations',headers:headers(key),payload:{title,...(clientConversationId?{client_conversation_id:clientConversationId}:{})}});
 expect(response.statusCode).toBe(201);return response.json() as {id:string;title:string;created_at:string};
}
async function send(cid:string,clientMessageId:string,text:string,key=randomUUID(),projectRef:string|null=null){
 return api.inject({method:'POST',url:`/v1/conversations/${cid}/messages`,headers:headers(key),payload:{client_message_id:clientMessageId,text,project_ref:projectRef}});
}
async function count(table:'conversations'|'conversation_messages'|'conversation_commands'){return Number((await f.db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n);}

test('conversation create/list/get paginates conversations and recent messages',async()=>{
 const created=await create('第一个会话');
 expect(created).toMatchObject({id:expect.any(String),title:'第一个会话',created_at:expect.any(String)});
 for(const text of ['消息一','消息二','消息三'])expect((await send(created.id,randomUUID(),text)).statusCode).toBe(202);

 const latest=await api.inject({url:`/v1/conversations/${created.id}?limit=2`,headers:auth});
 expect(latest.statusCode).toBe(200);const latestBody=latest.json();
 expect(latestBody.conversation).toMatchObject({id:created.id,title:'第一个会话'});
 expect(latestBody.messages.items.map((m:{seq:number;content:string})=>[m.seq,m.content])).toEqual([[2,'消息二'],[3,'消息三']]);
 expect(latestBody.messages).toMatchObject({has_more:true,next_cursor:'2'});

 const older=await api.inject({url:`/v1/conversations/${created.id}?limit=2&before=${latestBody.messages.next_cursor}`,headers:auth});
 expect(older.json().messages.items.map((m:{seq:number;content:string})=>[m.seq,m.content])).toEqual([[1,'消息一']]);
 expect(older.json().messages).toMatchObject({has_more:false,next_cursor:null});

 await create('第二个会话');await create('第三个会话');
 const firstPage=await api.inject({url:'/v1/conversations?limit=2',headers:auth});
 expect(firstPage.statusCode).toBe(200);const page=firstPage.json();
 expect(page.items).toHaveLength(2);expect(page.has_more).toBe(true);expect(page.next_cursor).toEqual(expect.any(String));
 const secondPage=await api.inject({url:`/v1/conversations?limit=2&cursor=${encodeURIComponent(page.next_cursor)}`,headers:auth});
 expect(secondPage.statusCode).toBe(200);expect(secondPage.json().items).toHaveLength(1);expect(secondPage.json().has_more).toBe(false);
 expect(new Set([...page.items,...secondPage.json().items].map((c:{id:string})=>c.id)).size).toBe(3);
 expect((await api.inject({url:'/v1/conversations?cursor=not-a-cursor',headers:auth})).statusCode).toBe(409);
});

test('message send is idempotent by client_message_id and idempotency key; changed payload conflicts',async()=>{
 const conversation=await create();
 const key=randomUUID(),clientMessageId=randomUUID();
 const request={method:'POST' as const,url:`/v1/conversations/${conversation.id}/messages`,headers:headers(key),payload:{client_message_id:clientMessageId,text:'分析实验'}};
 const first=await api.inject(request);expect(first.statusCode).toBe(202);
 expect(first.json()).toMatchObject({command_id:expect.any(String),message_id:expect.any(String),seq:1,status_url:`/v1/conversations/${conversation.id}`});
 expect(await count('conversation_messages')).toBe(1);expect(await count('conversation_commands')).toBe(1);

 const replay=await api.inject(request);expect(replay.statusCode).toBe(202);
 expect(replay.json()).toMatchObject({command_id:first.json().command_id,message_id:first.json().message_id,seq:1});
 expect(await count('conversation_messages')).toBe(1);expect(await count('conversation_commands')).toBe(1);

 const sameClient=await api.inject({...request,headers:headers(randomUUID()),payload:{client_message_id:clientMessageId,text:'分析实验'}});
 expect(sameClient.statusCode).toBe(202);expect(sameClient.json().message_id).toBe(first.json().message_id);
 expect(await count('conversation_messages')).toBe(1);

 const changedText=await api.inject({...request,headers:headers(randomUUID()),payload:{client_message_id:clientMessageId,text:'换个目标'}});
 expect(changedText.statusCode).toBe(409);expect(changedText.json()).toMatchObject({error:'idempotency_payload_conflict'});
 const reusedKey=await api.inject({...request,payload:{client_message_id:randomUUID(),text:'另一个目标'}});
 expect(reusedKey.statusCode).toBe(409);expect(reusedKey.json()).toMatchObject({error:'idempotency_payload_conflict'});
 const sameTextNewClient=await api.inject({...request,payload:{client_message_id:randomUUID(),text:'分析实验'}});
 expect(sameTextNewClient.statusCode).toBe(409);expect(sameTextNewClient.json()).toMatchObject({error:'idempotency_payload_conflict'});
 expect(await count('conversation_messages')).toBe(1);

 expect((await api.inject({...request,headers:{...json}})).statusCode).toBe(400);
 expect((await send(conversation.id,randomUUID(),'引用缺失项目',randomUUID(),'missing-project')).statusCode).toBe(404);
 expect(await count('conversation_messages')).toBe(1);
});

test('conversation and message access is scoped to tenant and actor without existence leaks',async()=>{
 const conversation=await create();
 const otherRead=await api.inject({url:`/v1/conversations/${conversation.id}`,headers:{authorization:'Bearer other'}});
 expect(otherRead.statusCode).toBe(404);expect(otherRead.json()).toEqual({error:'conversation_not_found'});
 const otherSend=await api.inject({method:'POST',url:`/v1/conversations/${conversation.id}/messages`,headers:{authorization:'Bearer other','content-type':'application/json','idempotency-key':randomUUID()},payload:{client_message_id:randomUUID(),text:'越权'}});
 expect(otherSend.statusCode).toBe(404);expect(otherSend.json()).toEqual({error:'conversation_not_found'});
 const foreignRead=await api.inject({url:`/v1/conversations/${conversation.id}`,headers:{authorization:'Bearer foreign'}});
 expect(foreignRead.statusCode).toBe(403);expect(foreignRead.json()).toEqual({error:'tenant_forbidden'});
 expect((await api.inject({url:'/v1/conversations',headers:{authorization:'Bearer other'}})).json().items).toEqual([]);
 expect((await api.inject({url:'/v1/conversations',headers:auth})).json().items).toHaveLength(1);
 expect((await api.inject({url:`/v1/conversations/${conversation.id}`})).statusCode).toBe(401);
 expect(await count('conversation_messages')).toBe(0);
});

test('concurrent writes allocate unique conversation sequence and identical sends collapse to one message',async()=>{
 const conversation=await create();
 const responses=await Promise.all(Array.from({length:5},(_,index)=>send(conversation.id,randomUUID(),`并发消息 ${index}`)));
 expect(responses.map(r=>r.statusCode)).toEqual([202,202,202,202,202]);
 const sequences=responses.map(r=>(r.json() as {seq:number}).seq).sort((a,b)=>a-b);
 expect(sequences).toEqual([1,2,3,4,5]);

 const key=randomUUID(),clientMessageId=randomUUID();
 const duplicate=await Promise.all([send(conversation.id,clientMessageId,'同一条',key),send(conversation.id,clientMessageId,'同一条',key)]);
 expect(duplicate.map(r=>r.statusCode)).toEqual([202,202]);
 expect(new Set(duplicate.map(r=>(r.json() as {message_id:string}).message_id)).size).toBe(1);
 expect(await count('conversation_messages')).toBe(6);

 const page=await api.inject({url:`/v1/conversations/${conversation.id}?limit=2`,headers:auth});
 expect(page.json().messages.items.map((m:{seq:number})=>m.seq)).toEqual([5,6]);
});
test('conversation creation is idempotent by key and client_conversation_id',async()=>{
 const key=randomUUID(),first=await create('同键会话',key);
 const replay=await api.inject({method:'POST',url:'/v1/conversations',headers:headers(key),payload:{title:'同键会话'}});
 expect(replay.statusCode).toBe(201);expect(replay.json().id).toBe(first.id);
 const conflict=await api.inject({method:'POST',url:'/v1/conversations',headers:headers(key),payload:{title:'不同标题'}});
 expect(conflict.statusCode).toBe(409);expect(conflict.json()).toMatchObject({error:'idempotency_payload_conflict'});
 const clientConversationId=randomUUID();
 const byClient=await create('客户端会话',randomUUID(),clientConversationId);
 const byClientAgain=await create('客户端会话',randomUUID(),clientConversationId);
 expect(byClientAgain.id).toBe(byClient.id);
 const keyedClient=randomUUID();
 expect((await api.inject({method:'POST',url:'/v1/conversations',headers:headers(keyedClient),payload:{title:'同键异客户端',client_conversation_id:randomUUID()}})).statusCode).toBe(201);
 const keyedConflict=await api.inject({method:'POST',url:'/v1/conversations',headers:headers(keyedClient),payload:{title:'同键异客户端',client_conversation_id:randomUUID()}});
 expect(keyedConflict.statusCode).toBe(409);expect(keyedConflict.json()).toMatchObject({error:'idempotency_payload_conflict'});
 expect(await count('conversations')).toBe(3);
});

async function readSse(reader:ReadableStreamDefaultReader<Uint8Array>,soFar:string,needle:string,timeoutMs=3000){
 const decoder=new TextDecoder();let text=soFar;const deadline=Date.now()+timeoutMs;
 while(!text.includes(needle)){
  const remaining=deadline-Date.now();if(remaining<=0)throw new Error(`sse timeout waiting for ${needle}: ${text}`);
  let timer:ReturnType<typeof setTimeout>|undefined;
  const timeout=new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error(`sse timeout waiting for ${needle}: ${text}`)),remaining);});
  const result=await Promise.race([reader.read(),timeout]);if(timer)clearTimeout(timer);
  if(result.done)break;
  text+=decoder.decode(result.value,{stream:true});
 }
 return text;
}
const sseIds=(text:string)=>[...text.matchAll(/^id: (\d+)$/gm)].map(match=>Number(match[1]));

test('conversation SSE pushes message.created within a poll cycle and ids stay monotonic',async()=>{
 const conversation=await create();
 expect((await send(conversation.id,randomUUID(),'第一条')).statusCode).toBe(202);
 const address=await api.listen({host:'127.0.0.1',port:0}),abort=new AbortController();
 const response=await fetch(`${address}/v1/conversations/${conversation.id}/events`,{headers:auth,signal:abort.signal});
 expect(response.status).toBe(200);expect(response.headers.get('content-type')).toContain('text/event-stream');
 const reader=response.body!.getReader();
 let text=await readSse(reader,'','id: 1');
 expect(text).toContain('event: message.created');
 expect(JSON.parse(/^data: (.*)$/m.exec(text)![1]!)).toMatchObject({message:{seq:1,role:'user',content:'第一条',decision_id:null,project_ref:null,command_id:expect.any(String)},observed_at:expect.any(String)});
 expect((await send(conversation.id,randomUUID(),'第二条')).statusCode).toBe(202);
 text=await readSse(reader,text,'id: 2');
 expect(sseIds(text)).toEqual([1,2]);
 abort.abort();await reader.cancel().catch(()=>{});
});

test('conversation SSE reconnect with Last-Event-ID never repeats delivered sequences',async()=>{
 const conversation=await create();
 await send(conversation.id,randomUUID(),'第一条');await send(conversation.id,randomUUID(),'第二条');
 const first=await api.inject({url:`/v1/conversations/${conversation.id}/events?once=1`,headers:auth});
 expect(first.headers['content-type']).toContain('text/event-stream');expect(sseIds(first.body)).toEqual([1,2]);
 await send(conversation.id,randomUUID(),'第三条');
 const resumed=await api.inject({url:`/v1/conversations/${conversation.id}/events?once=1`,headers:{...auth,'last-event-id':'2'}});
 expect(sseIds(resumed.body)).toEqual([3]);expect(resumed.body).not.toContain('id: 1\n');expect(resumed.body).not.toContain('id: 2\n');
 const empty=await api.inject({url:`/v1/conversations/${conversation.id}/events?once=1`,headers:{...auth,'last-event-id':'3'}});
 expect(sseIds(empty.body)).toEqual([]);expect(empty.body).toBe(': heartbeat\n\n');
});

test('conversation SSE emits periodic :hb heartbeat comments while idle',async()=>{
 const isolated=buildApiApp({harness:{tenant:{async request<T>(method:'GET'|'POST',path:string,body?:unknown){const response=await internal.inject({method,url:path,headers:body===undefined?{authorization:'Bearer internal'}:{authorization:'Bearer internal','content-type':'application/json'},...(body===undefined?{}:{payload:JSON.stringify(body)})});const data=response.json();if(response.statusCode>=400)throw new HarnessHttpError(response.statusCode,data);return data as T;}}},auth:new StaticTokenAuthenticator({user:f.actor}),webhooks:{},ssePollMs:10,sseHeartbeatMs:30});
 const conversation=await create();
 const address=await isolated.listen({host:'127.0.0.1',port:0}),abort=new AbortController();
 const response=await fetch(`${address}/v1/conversations/${conversation.id}/events`,{headers:auth,signal:abort.signal});
 const reader=response.body!.getReader();const text=await readSse(reader,'',':hb',2000);
 expect(text).toContain(': connected\n\n');expect(text).toContain(':hb\n\n');
 abort.abort();await reader.cancel().catch(()=>{});await isolated.close();
});

test('messages?after= returns incremental pages and enforces limit plus tenant scope',async()=>{
 const conversation=await create();
 for(const text of ['一','二','三','四','五'])expect((await send(conversation.id,randomUUID(),text)).statusCode).toBe(202);
 const pageOne=await api.inject({url:`/v1/conversations/${conversation.id}/messages?after=0&limit=2`,headers:auth});
 expect(pageOne.statusCode).toBe(200);
 expect(pageOne.json()).toMatchObject({has_more:true,next_cursor:'2',max_seq:5});
 expect(pageOne.json().items.map((m:{seq:number;content:string})=>[m.seq,m.content])).toEqual([[1,'一'],[2,'二']]);
 expect(pageOne.json().items[0]).not.toHaveProperty('client_message_id');
 const pageTwo=await api.inject({url:`/v1/conversations/${conversation.id}/messages?after=2&limit=30`,headers:auth});
 expect(pageTwo.json().items.map((m:{seq:number})=>m.seq)).toEqual([3,4,5]);
 expect(pageTwo.json()).toMatchObject({has_more:false,next_cursor:null,max_seq:5});
 expect((await api.inject({url:`/v1/conversations/${conversation.id}/messages`,headers:{authorization:'Bearer other'}})).statusCode).toBe(404);
 expect((await api.inject({url:`/v1/conversations/${conversation.id}/messages`,headers:{authorization:'Bearer foreign'}})).statusCode).toBe(403);
 expect((await api.inject({url:`/v1/conversations/${conversation.id}/messages`})).statusCode).toBe(401);
 expect((await api.inject({url:`/v1/conversations/${conversation.id}/messages?limit=0`,headers:auth})).statusCode).toBe(400);
 const unknown=await api.inject({url:'/v1/conversations/missing-conversation/messages',headers:auth});
 expect(unknown.statusCode).toBe(404);expect(unknown.json()).toEqual({error:'conversation_not_found'});
 expect((await api.inject({url:'/v1/conversations/missing-conversation/events?once=1',headers:auth})).statusCode).toBe(404);
 expect((await api.inject({url:`/v1/conversations/${conversation.id}/events?once=1`,headers:{authorization:'Bearer other'}})).statusCode).toBe(404);
 expect((await api.inject({url:'/v1/conversations/missing-conversation/events'})).statusCode).toBe(401);
 expect((await api.inject({url:`/v1/conversations/${conversation.id}/events?once=1`,headers:{authorization:'Bearer foreign'}})).statusCode).toBe(403);
});

test('pruned conversation history rejects stale cursors with 409 cursor_expired',async()=>{
 const conversation=await create();
 for(const text of ['一','二','三'])await send(conversation.id,randomUUID(),text);
 await f.db.query('DELETE FROM conversation_messages WHERE seq<=2');
 const pruned=await api.inject({url:`/v1/conversations/${conversation.id}/messages?after=1`,headers:auth});
 expect(pruned.statusCode).toBe(409);expect(pruned.json()).toEqual({error:'cursor_expired'});
 const events=await api.inject({url:`/v1/conversations/${conversation.id}/events?once=1`,headers:{...auth,'last-event-id':'1'}});
 expect(events.statusCode).toBe(200);expect(sseIds(events.body)).toEqual([2,3]);
 await f.db.query('DELETE FROM conversation_events WHERE seq<=2');
 const prunedEvents=await api.inject({url:`/v1/conversations/${conversation.id}/events?once=1`,headers:{...auth,'last-event-id':'1'}});
 expect(prunedEvents.statusCode).toBe(409);expect(prunedEvents.json()).toEqual({error:'cursor_expired'});
 const fresh=await api.inject({url:`/v1/conversations/${conversation.id}/messages?after=0`,headers:auth});
 expect(fresh.statusCode).toBe(200);expect(fresh.json().items.map((m:{seq:number})=>m.seq)).toEqual([3]);
 const freshEvents=await api.inject({url:`/v1/conversations/${conversation.id}/events?once=1`,headers:auth});
 expect(sseIds(freshEvents.body)).toEqual([3]);
 expect(freshEvents.body).toContain('event: message.created');
});
