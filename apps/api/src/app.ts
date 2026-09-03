import Fastify, { type FastifyRequest } from 'fastify';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z, ZodError } from 'zod';
import { commandSchema, type Actor, type ProjectProjection } from '@harness/contracts';
import { DomainError, requireRule } from '@harness/domain';
import type { Authenticator } from './auth.js';
import { HarnessHttpError, type HarnessClient } from './client.js';
import { registerBff, type BffOptions } from './bff/index.js';
import { registerQuerySurfaces } from './surfaces.js';
import { createHarnessPublicStream, openProjectEventStream } from './streams/public.js';
const string=z.string().min(1).max(300),keySchema=z.string().min(1).max(200),seq=z.string().regex(/^\d+$/);
export interface WebhookSource { tenant:string;secret:string;actor_id:string }
export type InferenceStatus={engine:'fixture'|'pi'|'unknown';model:{provider:string;id:string}|null};
export interface ApiOptions { harness:Readonly<Record<string,HarnessClient>>;auth:Authenticator;webhooks:Readonly<Record<string,WebhookSource>>;ssePollMs?:number;sseHeartbeatMs?:number;workerHealth?:()=>Promise<InferenceStatus>;bff?:BffOptions }
interface Snapshot {project:{data:ProjectProjection;source_revision:number};snapshot_at:string;source_observed_at:string;stale_reason:string|null;[key:string]:unknown}
interface PersistentEvent {seq:string;kind:string;data:unknown;created_at:string}
export interface ConversationMessage {
 seq:number;
 role:'user'|'superagent'|'leader'|'system';
 content:string;
 status?:'streaming'|'complete';
 decision_id:string|null;
 project_ref:string|null;
 command_id:string;
 handoff_id?:string|null;
 speaker_member_id?:string|null;
 source_attempt_id?:string|null;
 metadata?:Record<string,unknown>;
 created_at:string;
}
interface StoredConversationMessage extends ConversationMessage {client_message_id:string}
export type ConversationEventKind='message.created'|'message.delta'|'message.completed'|'decision.recorded'|'decision.updated'|'handoff.started'|'handoff.updated'|'handoff.ended';
export interface ConversationEvent {seq:number;kind:ConversationEventKind;data:Record<string,unknown>;created_at:string}
interface ConversationEventPage {max_seq:number;items:ConversationEvent[]}
interface ConversationMessagePage {max_seq:number;items:StoredConversationMessage[]}
export function formatSse(events:PersistentEvent[]):string {return events.map(e=>`id: ${e.seq}\nevent: ${e.kind}\ndata: ${JSON.stringify({data:e.data,observed_at:e.created_at})}\n\n`).join('');}
/** Event payload stays flat (`{...data, observed_at}`) so `message.created` keeps its pre-streaming wire shape. */
export function formatConversationSse(items:ConversationEvent[]):string {return items.map(e=>`id: ${e.seq}\nevent: ${e.kind}\ndata: ${JSON.stringify({...(e.data as Record<string,unknown>),observed_at:e.created_at})}\n\n`).join('');}
export function buildApiApp(options:ApiOptions) {
 const {auth}=options,app=Fastify({logger:false,bodyLimit:64*1024*1024}),actors=new WeakMap<FastifyRequest,Actor>(),rawBodies=new WeakMap<FastifyRequest,Buffer>();
 const streams=new Set<()=>void>();let draining=false;
 if(options.bff)registerBff(app,options.bff);
 app.removeContentTypeParser('application/json');app.addContentTypeParser('application/json',{parseAs:'buffer'},(request,body,done)=>{const bytes=body as Buffer;rawBodies.set(request,bytes);try{done(null,JSON.parse(bytes.toString('utf8')));}catch{done(Object.assign(new Error('invalid_json'),{statusCode:400}));}});
 app.addContentTypeParser('application/octet-stream',{parseAs:'buffer'},(_request,body,done)=>{done(null,body);});
 app.setErrorHandler((error,_request,reply)=>{
  if(error instanceof ZodError)return reply.code(400).send({error:'invalid_request',issues:error.issues.map(i=>({path:i.path,message:i.message}))});
  if(error instanceof HarnessHttpError)return reply.code(error.status).send(error.body);
  if(error instanceof DomainError){const status=error.code==='auth_required'?401:/not_found/.test(error.code)?404:/forbidden|signature|approver/.test(error.code)?403:/expired|invalid_cursor/.test(error.code)?409:400;return reply.code(status).send({error:error.code});}
  const e=error as {statusCode?:number};return reply.code(e.statusCode===400?400:503).send({error:e.statusCode===400?'invalid_json':'harness_unavailable'});
 });
 app.addHook('preHandler',async r=>{if(!r.url.startsWith('/v1/')||r.url.startsWith('/v1/webhooks/pm/'))return;const token=r.headers.authorization?.replace(/^Bearer /,'')??'';const actor=await auth.authenticate(token);requireRule(actor&&actor.role!=='worker','auth_required');requireRule(options.harness[actor.tenant],'tenant_forbidden');actors.set(r,actor);});
 const actor=(r:FastifyRequest):Actor=>{const a=actors.get(r);requireRule(a,'auth_required');return a;};
 const harness=(r:FastifyRequest):HarnessClient=>{const client=options.harness[actor(r).tenant];requireRule(client,'tenant_forbidden');return client;};
 const authorizeProject=(r:FastifyRequest,projectId:string):Actor=>{const a=actor(r);requireRule(a.projects.includes('*')||a.projects.includes(projectId),'project_forbidden');return a;};
 const requestKey=(r:FastifyRequest)=>keySchema.parse(r.headers['idempotency-key']);
 // `HarnessClient.request` is typed GET|POST only; conversation attachments need a real DELETE verb on the
 // same JSON transport, so widen the method at this single call boundary instead of touching the client.
 const forwardInternal=<T=unknown>(r:FastifyRequest,method:'GET'|'POST'|'PUT'|'DELETE',path:string,body?:unknown):Promise<T>=>
  (harness(r).request as unknown as (method:'GET'|'POST'|'PUT'|'DELETE',path:string,body?:unknown)=>Promise<T>)(method,path,body);
 const projectParam=(r:FastifyRequest)=>z.object({id:string}).parse(r.params).id;
 const commandResponse=(projectId:string,row:Record<string,unknown>)=>({command_id:row.id,status:row.status,status_url:`/v1/projects/${encodeURIComponent(projectId)}/commands/${row.id}`,events_url:`/v1/projects/${encodeURIComponent(projectId)}/events`});
 app.get('/health',async()=>({ok:true}));
 app.get('/v1/capabilities',async r=>{actor(r);const capabilities=await harness(r).request<Record<string,unknown>>('GET','/internal/capabilities');const inference=await options.workerHealth?.().catch(()=>({engine:'unknown' as const,model:null}))??{engine:'unknown' as const,model:null};return {...capabilities,inference};});
 app.get('/v1/me',async r=>{const a=actor(r);return {actor_id:a.id,tenant_id:a.tenant,can_approve:a.canApprove};});
 app.get('/v1/projects',async r=>{const a=actor(r),rows=await harness(r).request<{id:string}[]>('GET','/internal/projects');return rows.filter(p=>a.projects.includes('*')||a.projects.includes(p.id));});
 app.get('/v1/teams',async r=>{const a=actor(r),teams=await harness(r).request<{id:string}[]>('GET','/internal/teams');if(a.projects.includes('*'))return teams;const projects=await harness(r).request<{id:string;team_id:string}[]>('GET','/internal/projects');const allowed=new Set(projects.filter(p=>a.projects.includes(p.id)).map(p=>p.team_id));return teams.filter(t=>allowed.has(t.id));});
 app.post('/v1/teams',async(r,reply)=>{const a=actor(r);requireRule(a.projects.includes('*'),'project_creation_forbidden');const b=z.object({name:string}).strict().parse(r.body);return reply.code(201).send(await harness(r).request('POST','/internal/teams',{actor:a,name:b.name}));});
 app.post('/v1/conversations',async(r,reply)=>{const a=actor(r),b=z.object({title:string.optional(),client_conversation_id:keySchema.optional()}).strict().parse(r.body??{}),key=requestKey(r);const row=await harness(r).request<Record<string,unknown>>('POST','/internal/conversations',{actor:a,idempotency_key:key,title:b.title??'新会话',client_conversation_id:b.client_conversation_id??key});return reply.code(201).send({id:row.id,title:row.title,created_at:row.created_at});});
 app.get('/v1/conversations',async r=>{const a=actor(r),q=z.object({cursor:z.string().max(500).optional(),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict().parse(r.query),search=new URLSearchParams({actor_id:a.id,limit:String(q.limit)});if(q.cursor)search.set('cursor',q.cursor);return harness(r).request('GET',`/internal/conversations?${search}`);});
 app.get('/v1/conversations/:id',async r=>{const a=actor(r),{id:conversationId}=z.object({id:string}).parse(r.params),q=z.object({limit:z.coerce.number().int().min(1).max(100).default(50),before:z.string().regex(/^\d+$/).optional()}).strict().parse(r.query),search=new URLSearchParams({actor_id:a.id,limit:String(q.limit)});if(q.before)search.set('before',q.before);return harness(r).request('GET',`/internal/conversations/${encodeURIComponent(conversationId)}?${search}`);});
 app.post('/v1/conversations/:id/messages',async(r,reply)=>{const a=actor(r),{id:conversationId}=z.object({id:string}).parse(r.params),b=z.object({client_message_id:keySchema,text:z.string().min(1).max(8000),project_ref:string.nullable().optional(),attachment_ids:z.array(string).max(10).optional()}).strict().parse(r.body);if(b.project_ref)authorizeProject(r,b.project_ref);const row=await harness(r).request<Record<string,unknown>>('POST',`/internal/conversations/${encodeURIComponent(conversationId)}/messages`,{actor:a,idempotency_key:requestKey(r),client_message_id:b.client_message_id,text:b.text,project_ref:b.project_ref??null,...(b.attachment_ids?{attachment_ids:b.attachment_ids}:{})});return reply.code(202).send({command_id:row.command_id,status_url:row.status_url,message_id:row.message_id,seq:row.seq,routed_to:row.routed_to??null,handoff_id:row.handoff_id??null});});
 app.get('/v1/conversations/:id/messages',async r=>{
  const a=actor(r),{id:conversationId}=z.object({id:string}).parse(r.params),q=z.object({after:seq.default('0'),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict().parse(r.query);
  const result=await harness(r).request<ConversationMessagePage>('GET',`/internal/conversations/${encodeURIComponent(conversationId)}/messages?actor_id=${encodeURIComponent(a.id)}&after=${q.after}&limit=${q.limit+1}`);
  const hasMore=result.items.length>q.limit,items=result.items.slice(0,q.limit).map(({client_message_id:_client,...rest})=>rest as ConversationMessage),last=items.at(-1);
  return {items,next_cursor:hasMore&&last?String(last.seq):null,has_more:hasMore,max_seq:result.max_seq};
 });
 app.get('/v1/conversations/:id/events',async(r,reply)=>{
  const a=actor(r),{id:conversationId}=z.object({id:string}).parse(r.params),q=z.object({once:z.enum(['0','1']).default('0'),after:seq.optional()}).parse(r.query);
  let cursor=seq.parse(r.headers['last-event-id']??q.after??'0');
  const path=()=>`/internal/conversations/${encodeURIComponent(conversationId)}/events?actor_id=${encodeURIComponent(a.id)}&after=${cursor}`,heartbeatMs=options.sseHeartbeatMs??15000;
  let lastWrite=Date.now();
  const poll=async()=>{const result=await harness(r).request<ConversationEventPage>('GET',path());if(result.items.length)cursor=String(result.items.at(-1)!.seq);return formatConversationSse(result.items);};
  const initial=await poll();
  if(draining)return reply.code(503).send({error:'server_draining'});
  if(q.once==='1')return reply.header('content-type','text/event-stream; charset=utf-8').header('cache-control','no-cache').send(initial||': heartbeat\n\n');
  reply.hijack();reply.raw.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache','Connection':'keep-alive','X-Accel-Buffering':'no'});
  reply.raw.write(initial||': connected\n\n');lastWrite=Date.now();let closed=false,busy=false;
  const close=()=>{if(closed)return;closed=true;clearInterval(timer);streams.delete(close);reply.raw.end();};
  const timer=setInterval(()=>{if(busy||closed)return;busy=true;void(async()=>{
   try {const token=r.headers.authorization?.replace(/^Bearer /,'')??'',current=await auth.authenticate(token);if(!current||current.role==='worker'||current.id!==a.id||current.tenant!==a.tenant){close();return;}const text=await poll();if(closed)return;
    const chunk=text||(Date.now()-lastWrite>=heartbeatMs?':hb\n\n':'');if(chunk){if(!reply.raw.write(chunk)){close();return;}lastWrite=Date.now();}}
   catch{close();}finally{busy=false;}
  })();},options.ssePollMs??150);
  streams.add(close);reply.raw.on('close',close);return reply;
 });
 app.get('/v1/conversations/:id/decisions',async r=>{const a=actor(r),{id:conversationId}=z.object({id:string}).parse(r.params),q=z.object({limit:z.coerce.number().int().min(1).max(100).default(50)}).strict().parse(r.query),search=new URLSearchParams({actor_id:a.id,limit:String(q.limit)});return harness(r).request('GET',`/internal/conversations/${encodeURIComponent(conversationId)}/decisions?${search}`);});
 app.get('/v1/decisions/:id',async r=>{const a=actor(r),{id:decisionId}=z.object({id:string}).parse(r.params),search=new URLSearchParams({actor_id:a.id});return harness(r).request('GET',`/internal/decisions/${encodeURIComponent(decisionId)}?${search}`);});
 app.post('/v1/conversations/:id/attachments',async(r,reply)=>{
  const a=actor(r),{id:conversationId}=z.object({id:string}).parse(r.params);
  const b=z.object({name:z.string().min(1).max(500),content_type:z.string().max(200).nullable().optional(),byte_length:z.number().int().nonnegative(),digest:z.string().min(1).max(200)}).strict().parse(r.body);
  const created=await harness(r).request<Record<string,unknown>>('POST',`/internal/conversations/${encodeURIComponent(conversationId)}/attachments`,{actor:a,...b});
  return reply.code(201).send(created);
 });
 app.put('/v1/conversations/:id/attachments/:attachmentId/content',async(r,reply)=>{
  const a=actor(r),{id:conversationId,attachmentId}=z.object({id:string,attachmentId:string}).parse(r.params);
  requireRule(Buffer.isBuffer(r.body),'invalid_request');
  const client=harness(r);requireRule(client.raw,'harness_unavailable');
  // Reuse the verified-bytes pattern from `/v1/assets/:intentId/chunks/:index` (surfaces.ts): raw buffer, no UTF-8 decode.
  const res=await client.raw('PUT',`/internal/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}/content?actor_id=${encodeURIComponent(a.id)}`,r.body as Buffer,'application/octet-stream');
  let parsed:unknown={};
  try{parsed=JSON.parse(res.body.toString('utf8'));}catch{parsed={error:'upload_failed'};}
  return reply.code(res.status).send(parsed);
 });
 app.delete('/v1/conversations/:id/attachments/:attachmentId',async r=>{
  const a=actor(r),{id:conversationId,attachmentId}=z.object({id:string,attachmentId:string}).parse(r.params);
  return forwardInternal(r,'DELETE',`/internal/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}?actor_id=${encodeURIComponent(a.id)}`);
 });
 app.post('/v1/decisions/:id/confirm',async r=>{
  const a=actor(r),{id:decisionId}=z.object({id:string}).parse(r.params);
  const b=z.object({project_name:z.string().min(1).max(300).optional()}).strict().parse(r.body??{});
  return harness(r).request('POST',`/internal/decisions/${encodeURIComponent(decisionId)}/confirm`,{actor:a,idempotency_key:requestKey(r),...(b.project_name?{project_name:b.project_name}:{})});
 });
 app.post('/v1/decisions/:id/override',async r=>{const a=actor(r),{id:decisionId}=z.object({id:string}).parse(r.params),b=z.object({choice:z.enum(['new_project','attach_to_existing','ask_user']),project_id:string.optional(),team_id:string.optional(),reason:z.string().min(1).max(2000),project_name:z.string().min(1).max(300).optional(),confirm_immediately:z.boolean().optional()}).strict().parse(r.body);if(b.choice==='attach_to_existing'&&!b.project_id)throw new DomainError('invalid_request');if(b.choice==='attach_to_existing')authorizeProject(r,b.project_id!);return harness(r).request('POST',`/internal/decisions/${encodeURIComponent(decisionId)}/override`,{actor:a,idempotency_key:requestKey(r),choice:b.choice,project_id:b.project_id,team_id:b.team_id,reason:b.reason,...(b.project_name?{project_name:b.project_name}:{}),...(b.confirm_immediately!==undefined?{confirm_immediately:b.confirm_immediately}:{})});});
 app.post('/v1/conversations/:id/handoff/exit',async r=>{
  const a=actor(r),{id:conversationId}=z.object({id:string}).parse(r.params);
  z.object({}).strict().parse(r.body??{});
  return harness(r).request('POST',`/internal/conversations/${encodeURIComponent(conversationId)}/handoff/exit`,{actor:a,idempotency_key:requestKey(r)});
 });
 app.get('/v1/projects/:id',async r=>{const projectId=projectParam(r);authorizeProject(r,projectId);return harness(r).request('GET',`/internal/projects/${encodeURIComponent(projectId)}`);});
 app.get('/v1/pm/links',async r=>{const a=actor(r),q=z.object({plane_project_id:string}).strict().parse(r.query);const link=await harness(r).request<{linked:false}|{linked:true;project_id:string;plane_project_id:string}>('GET',`/internal/pm/links?plane_project_id=${encodeURIComponent(q.plane_project_id)}`);if(!link.linked||!(a.projects.includes('*')||a.projects.includes(link.project_id)))return {linked:false};return {linked:true,project_id:link.project_id,plane_project_id:link.plane_project_id,run_summary_url:`/v1/projects/${encodeURIComponent(link.project_id)}/run-summary`};});
 app.get('/v1/pm/links/:projectId',async r=>{const a=actor(r),{projectId}=z.object({projectId:string}).parse(r.params);const link=await harness(r).request<{project_id:string;plane_project_id:string}>('GET',`/internal/pm/links/${encodeURIComponent(projectId)}`);requireRule(a.projects.includes('*')||a.projects.includes(link.project_id),'project_forbidden');return link;});
 app.get('/v1/projects/:id/run-summary',async r=>{const projectId=projectParam(r);authorizeProject(r,projectId);return harness(r).request('GET',`/internal/projects/${encodeURIComponent(projectId)}/run-summary`);});
 app.get('/v1/projects/:id/workitems/:workitemId/run',async r=>{const b=z.object({id:string,workitemId:string}).parse(r.params);authorizeProject(r,b.id);return harness(r).request('GET',`/internal/projects/${encodeURIComponent(b.id)}/workitems/${encodeURIComponent(b.workitemId)}/run`);});
 app.post('/v1/projects/:id/commands',async(r,reply)=>{
  const projectId=projectParam(r),a=authorizeProject(r,projectId),input=commandSchema.parse(r.body);
  if(input.kind==='CreateProject')requireRule(a.projects.includes('*'),'project_creation_forbidden');
  const row=await harness(r).request<Record<string,unknown>>('POST',`/internal/projects/${encodeURIComponent(projectId)}/commands`,{actor:a,command:input,idempotency_key:requestKey(r)});return reply.code(202).send(commandResponse(projectId,row));
 });
 app.get('/v1/projects/:id/commands/:commandId',async r=>{const b=z.object({id:string,commandId:string}).parse(r.params);authorizeProject(r,b.id);return harness(r).request('GET',`/internal/projects/${encodeURIComponent(b.id)}/commands/${encodeURIComponent(b.commandId)}`);});
 app.get('/v1/projects/:id/events/history',async r=>{const projectId=projectParam(r);authorizeProject(r,projectId);const q=z.object({after:seq.default('0')}).parse(r.query);return harness(r).request('GET',`/internal/projects/${encodeURIComponent(projectId)}/events?after=${q.after}`);});
 app.get('/v1/projects/:id/events',async(r,reply)=>{
  const projectId=projectParam(r);authorizeProject(r,projectId);const q=z.object({once:z.enum(['0','1']).default('0'),after:seq.optional()}).parse(r.query);
  const cursor=seq.parse(r.headers['last-event-id']??q.after??'0'),heartbeatMs=options.sseHeartbeatMs??15000;
  const opened=await openProjectEventStream(createHarnessPublicStream(harness(r)),projectId,cursor,{heartbeatMs});
  if(opened.kind!=='stream')return reply.code(409).send({error:opened.kind,reload_snapshot:true});
  const initial=opened.initial,poll=opened.poll;
  if(draining)return reply.code(503).send({error:'server_draining'});
  if(q.once==='1')return reply.header('content-type','text/event-stream; charset=utf-8').header('cache-control','no-cache').send(initial||': heartbeat\n\n');
  reply.hijack();reply.raw.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache','Connection':'keep-alive','X-Accel-Buffering':'no'});
  reply.raw.write(initial||': connected\n\n');let closed=false,busy=false,lastWrite=Date.now();
  const close=()=>{if(closed)return;closed=true;clearInterval(timer);streams.delete(close);reply.raw.end();};
  const timer=setInterval(()=>{if(busy||closed)return;busy=true;void(async()=>{
   try {const token=r.headers.authorization?.replace(/^Bearer /,'')??'',current=await auth.authenticate(token);if(!current||current.role==='worker'||current.id!==actor(r).id||current.tenant!==actor(r).tenant||!current.projects.includes('*')&&!current.projects.includes(projectId)){close();return;}const text=await poll();if(closed)return;
    const chunk=text||(Date.now()-lastWrite>=heartbeatMs?':hb\n\n':'');if(chunk&&!reply.raw.write(chunk)){close();return;}if(chunk)lastWrite=Date.now();}
   catch{close();}finally{busy=false;}
  })();},options.ssePollMs??1000);
  streams.add(close);reply.raw.on('close',close);return reply;
 });
 app.post('/v1/projects/:id/side-chat',async r=>{
  const projectId=projectParam(r);authorizeProject(r,projectId);
  const b=z.object({question:z.string().min(1).max(4000),workitem_id:string.optional(),attempt_id:string.optional(),history:z.array(z.object({role:z.enum(['user','assistant']),text:z.string().min(1).max(4000)})).max(12).optional()}).strict().parse(r.body);
  return harness(r).request<Record<string,unknown>>('POST',`/internal/projects/${encodeURIComponent(projectId)}/side-chat`,b);
 });
 app.post('/v1/projects/:id/approvals',async r=>{
  const projectId=projectParam(r),a=authorizeProject(r,projectId);requireRule(a.canApprove,'approver_forbidden');
  const b=z.object({plan_digest:string,policy_version:z.number().int().positive(),decision:z.enum(['approved','rejected']),expires_at:z.number().int().positive(),actions:z.array(string).min(1),targets:z.array(string).min(1)}).strict().parse(r.body);requireRule(b.expires_at>Date.now(),'approval_expired');
  const key=requestKey(r),approvalId=`approval-${createHash('sha256').update(JSON.stringify([a.tenant,a.id,projectId,key])).digest('hex')}`;
  return harness(r).request('POST',`/internal/projects/${encodeURIComponent(projectId)}/approvals`,{actor:a,idempotency_key:key,approval:{id:approvalId,decision:b.decision,actorType:'user',authorizedApprover:true,planDigest:b.plan_digest,policyVersion:b.policy_version,expiresAt:b.expires_at,actions:b.actions,targets:b.targets}});
 });
 app.get('/v1/projects/:id/approval-requests',async r=>{
  const projectId=projectParam(r),a=authorizeProject(r,projectId);
  const states=String((r.query as {state?:string}).state??'').trim();
  const response=await harness(r).request<{requests:unknown[]}>('GET',`/internal/projects/${encodeURIComponent(projectId)}/approval-requests${states?`?state=${encodeURIComponent(states)}`:''}`);
  return {items:response.requests??[]};
 });
 app.post('/v1/approval-requests/:id/present',async r=>{
  const requestId=String((r.params as {id:string}).id),a=actor(r);requireRule(a.canApprove,'approver_forbidden');
  const b=z.object({summary:z.string().min(1).max(2000)}).strict().parse(r.body??{});
  return harness(r).request('POST',`/internal/approval-requests/${encodeURIComponent(requestId)}/present`,{actor:a,presentation:{summary:b.summary}});
 });
 app.post('/v1/approval-requests/:id/decide',async r=>{
  const requestId=String((r.params as {id:string}).id),a=actor(r);requireRule(a.canApprove,'approver_forbidden');
  const b=z.object({decision:z.enum(['approved','rejected']),reason:z.string().min(1).max(4000).optional()}).strict().parse(r.body);
  return harness(r).request('POST',`/internal/approval-requests/${encodeURIComponent(requestId)}/decide`,{actor:a,decision:b.decision,...(b.reason!==undefined?{reason:b.reason}:{})});
 });
 app.post('/v1/projects/:id/revoke',async r=>{const projectId=projectParam(r),a=authorizeProject(r,projectId);requireRule(a.canApprove,'approver_forbidden');z.object({}).strict().parse(r.body??{});const barrier=await harness(r).request<{id:string;epoch:number;state:string}>('POST',`/internal/policies/${encodeURIComponent(projectId)}/revoke`,{actor:a,idempotency_key:requestKey(r)});return {frozen:true,barrier_id:barrier.id,epoch:barrier.epoch,pm_sync:barrier.state};});
 app.post('/v1/policies/:id',async r=>{const scope=projectParam(r),a=scope==='*'?actor(r):authorizeProject(r,scope);requireRule(a.canApprove&&(scope!=='*'||a.projects.includes('*')),'approver_forbidden');const b=z.object({mode:z.enum(['request_approval','full_access']).nullable(),expected_version:z.number().int().nonnegative(),lift_barrier:z.boolean().optional(),expected_epoch:z.number().int().nonnegative().optional()}).strict().parse(r.body);return harness(r).request('POST',`/internal/policies/${encodeURIComponent(scope)}`,{actor:a,...b,idempotency_key:requestKey(r)});});
 app.post('/v1/superagent/route',async(r,reply)=>{
  const a=actor(r),b=z.object({choice:z.enum(['undecided','new','existing']),project_id:string.optional(),team_id:string.optional(),name:string.optional(),message:z.string().min(1).max(8000)}).strict().parse(r.body);
  if(b.choice==='undecided'){const rows=await harness(r).request<{id:string;data:{name:string}}[]>('GET','/internal/projects');return {status:'routing_pending',candidates:rows.filter(p=>a.projects.includes('*')||a.projects.includes(p.id)).map(p=>({project_id:p.id,name:p.data.name})),requires_user_choice:true};}
  const projectId=b.project_id;requireRule(projectId,'project_id_required');authorizeProject(r,projectId);
  if(b.choice==='new')requireRule(a.projects.includes('*')&&b.team_id&&b.name,'project_creation_forbidden');
  const command=b.choice==='new'?{kind:'CreateProject',payload:{user_choice:'new',team_id:b.team_id,name:b.name,initial_message:b.message}}:{kind:'Message',payload:{text:b.message}};
  const row=await harness(r).request<Record<string,unknown>>('POST',`/internal/projects/${encodeURIComponent(projectId)}/commands`,{actor:a,command,idempotency_key:requestKey(r)});return reply.code(202).send(commandResponse(projectId,row));
 });
 app.post('/v1/webhooks/pm/:source',async(r,reply)=>{
  const source=z.object({source:string}).parse(r.params).source,config=options.webhooks[source];requireRule(config,'webhook_source_forbidden');
  const timestamp=z.string().regex(/^\d+$/).parse(r.headers['x-webhook-timestamp']);requireRule(Math.abs(Date.now()-Number(timestamp)*1000)<=300000,'webhook_signature_expired');
  const received=z.string().regex(/^sha256=[a-f0-9]{64}$/).parse(r.headers['x-webhook-signature']);
  const expected=`sha256=${createHmac('sha256',config.secret).update(timestamp+'.').update(rawBodies.get(r)??Buffer.alloc(0)).digest('hex')}`;requireRule(timingSafeEqual(Buffer.from(received),Buffer.from(expected)),'webhook_signature_forbidden');
  const b=z.object({event_id:string,project_id:string,source_revision:z.number().int().nonnegative().nullable(),payload:z.record(z.string(),z.unknown())}).strict().parse(r.body);
  const sourceClient=options.harness[config.tenant];requireRule(sourceClient,'webhook_source_forbidden');
  const result=await sourceClient.request('POST','/internal/webhooks/pm',{actor:{tenant:config.tenant,id:config.actor_id,role:'operator',projects:[b.project_id],canApprove:false},source,message_id:b.event_id,project_id:b.project_id,payload:b.payload,source_revision:b.source_revision});return reply.code(202).send(result);
 });
 // WBS-6.4 member, experience and asset surfaces; the harness owns every scope decision.
 registerQuerySurfaces(app,{actor,harness,requestKey});
 app.addHook('preClose',async()=>{draining=true;for(const close of streams)close();app.server.closeIdleConnections();});return app;
}
