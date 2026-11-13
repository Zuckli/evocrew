import Fastify, { type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { DomainError, publicEventData, requireRule, type Approval, type Fence } from '@harness/domain';
import { commandSchema, type Actor } from '@harness/contracts';
import { id } from '@harness/db';
import { audit } from './core.js';
import { appendMessage, createConversation, getConversation, listConversationEvents, listConversationMessages, listConversations } from './conversations.js';
import { ConversationStreamHub, defaultConversationStreamHub, formatConversationSseFrames } from './conversation-events.js';
import { getDecision, listConversationDecisions, overrideDecision } from './decisions.js';
import { exitConversationHandoff } from './handoff.js';
import {
  createConversationAttachmentIntent,
  deleteConversationAttachment,
  uploadConversationAttachmentBytes,
} from './conversation-attachments.js';
import { runSummary, workitemRun } from './runs.js';
import { linkByPlaneProjectId, linkByProjectId } from './pm-links.js';
import { HarnessService } from './gateway.js';
import { recordDecisionApplication } from './decision-application.js';
import { AssetUploadService, registerAssetRoutes, type ChunkStore } from './assets/upload.js';
import { registerMemberSurfaces } from './members/surface.js';
import { registerMemorySurfaces } from './memory/surface.js';
import { registerAssetSurfaces } from './assets/surface.js';
import { registerLeasePersonaRoutes, registerPersonaSurfaces } from './persona/surface.js';
import { registerLeaseSteerRoutes } from './leader/steering.js';
import { registerProductExperienceSurfaces } from './product-experience/surface.js';
import { AttemptStreamHub, defaultAttemptStreamHub, registerAgentStreamRoutes } from './stream-hub.js';
import { registerPlaneIntakeRoutes } from './plane-intake.js';
export interface ServiceIdentity { kind:'api'|'scheduler'|'worker'; tenant:string; id:string }
const actorSchema=z.object({tenant:z.string().min(1),id:z.string().min(1),role:z.enum(['user','operator']),projects:z.array(z.string()),canApprove:z.boolean(),canCreateProjects:z.boolean().optional()}).strict();
const string=z.string().min(1).max(300),int=z.number().int().nonnegative();
const fenceSchema=z.object({authorityEpoch:string,leaderEpoch:int,attemptEpoch:int,bindingGeneration:int}).strict();
const approvalSchema=z.object({id:string,decision:z.enum(['approved','rejected','revoked']),actorType:z.literal('user'),authorizedApprover:z.literal(true),planDigest:string,policyVersion:int,expiresAt:z.number(),actions:z.array(string),targets:z.array(string)}).strict();
const paramsSchema=z.object({id:string});
export type EphemeralSideChatModelRunner = (input: {
  systemPrompt: string;
  turns: { role: 'user' | 'assistant'; text: string }[];
}) => Promise<string>;

export function buildHarnessApp(service:HarnessService,tokens:Readonly<Record<string,ServiceIdentity>>,options:{job?:{adapter:string;runner:string|null;dry_run:boolean};sideChatModelRunner?:EphemeralSideChatModelRunner;/** Wakes the outbox pump the moment a user turn or decision confirmation is committed. */onWorkEnqueued?:()=>void;/** Wakes the leader-settle pump the moment a Leader attempt is durably settled. */onAttemptSettled?:()=>void}={}) {
 const app=Fastify({logger:false,bodyLimit:64*1024*1024});const principals=new WeakMap<FastifyRequest,ServiceIdentity>();
 app.setErrorHandler((error,_request,reply)=>{
  if(error instanceof ZodError)return reply.code(400).send({error:'invalid_request',issues:error.issues.map(i=>({path:i.path,message:i.message}))});
  if(error instanceof DomainError){const code=/not_found|missing/.test(error.code)?404:/forbidden/.test(error.code)&&error.code!=='service_role_forbidden'||/approver|required|unproven|barrier|outside|fenced|capability/.test(error.code)?403:409;return reply.code(code).send({error:error.code});}
  const e=error as {code?:string;statusCode?:number};if(e.code==='23505')return reply.code(409).send({error:'uniqueness_conflict'});
  return reply.code(e.statusCode&&e.statusCode<500?e.statusCode:500).send({error:e.statusCode===400?'invalid_request':'internal_error'});
 });
 app.addHook('preHandler',async request=>{
  if(request.url==='/health'||request.url==='/ready')return;
  const auth=request.headers.authorization;const token=auth?.startsWith('Bearer ')?auth.slice(7):'';const principal=tokens[token];
  requireRule(principal,'service_auth_required');principals.set(request,principal);
 });
 const identity=(r:FastifyRequest,...roles:ServiceIdentity['kind'][]):ServiceIdentity=>{const p=principals.get(r);requireRule(p&&roles.includes(p.kind),'service_role_forbidden');return p;};
 const delegated=(r:FastifyRequest,body:unknown):Actor=>{const p=identity(r,'api');const a=actorSchema.parse(body);requireRule(p.tenant===a.tenant,'tenant_forbidden');return a;};
 const execution=(r:FastifyRequest)=>identity(r,'worker');
 // One hub per app instance: LISTEN/NOTIFY fans out across pods, the in-process emitter handles same-pod wakeups.
 const convStreamHub=new ConversationStreamHub(service.db);
 const detachConversationGlobal=defaultConversationStreamHub.onAny(sig=>convStreamHub.publishLocal(sig));
 app.addHook('onClose',async()=>{detachConversationGlobal();await convStreamHub.stop();});
 app.get('/health',async()=>({ok:true}));
 app.get('/internal/capabilities',async r=>{identity(r,'api','scheduler');return {fixture:service.pm.profile.fixture||service.tools.profile.fixture,pm:service.pm.profile,tools:service.tools.profile,job:{...(options.job??{adapter:service.tools.profile.fixture?'fixture':'unknown',runner:null,dry_run:false}),backend:service.tools.profile.backend}};});
 app.get('/internal/model-queue',async r=>{identity(r,'api','scheduler');return service.modelQueue.stats;});
 app.post('/internal/teams',async r=>{const b=z.object({actor:actorSchema,name:string,seed_default_member:z.boolean().optional()}).parse(r.body);const a=delegated(r,b.actor);return service.repo.createTeam(audit(a),b.name,{seedDefaultMember:b.seed_default_member===true});});
 app.post('/internal/conversations',async(r,reply)=>{const b=z.object({actor:actorSchema,idempotency_key:string,title:string.optional(),client_conversation_id:string.optional()}).strict().parse(r.body);const a=delegated(r,b.actor);const result=await createConversation(service.db,{tenant:a.tenant,id:a.id},b.idempotency_key,b.title??'新会话',b.client_conversation_id??b.idempotency_key);return reply.code(201).send({...result.conversation,idempotent_replay:result.idempotent_replay});});
 app.get('/internal/conversations',async r=>{const p=identity(r,'api','scheduler'),q=z.object({actor_id:string,cursor:z.string().max(500).optional(),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict().parse(r.query);return listConversations(service.db,{tenant:p.tenant,id:q.actor_id},q.cursor??null,q.limit);});
 app.get('/internal/conversations/:id',async r=>{const p=identity(r,'api','scheduler'),{id:conversationId}=paramsSchema.parse(r.params),q=z.object({actor_id:string,limit:z.coerce.number().int().min(1).max(100).default(50),before:z.string().regex(/^\d+$/).optional()}).strict().parse(r.query);return getConversation(service.db,{tenant:p.tenant,id:q.actor_id},conversationId,q.limit,q.before??null);});
 app.get('/internal/conversations/:id/decisions',async r=>{const p=identity(r,'api','scheduler'),{id:conversationId}=paramsSchema.parse(r.params),q=z.object({actor_id:string,limit:z.coerce.number().int().min(1).max(100).default(50)}).strict().parse(r.query);return listConversationDecisions(service.db,{tenant:p.tenant,id:q.actor_id},conversationId,q.limit);});
 app.get('/internal/conversations/:id/events',async r=>{const p=identity(r,'api','scheduler'),{id:conversationId}=paramsSchema.parse(r.params),q=z.object({actor_id:string,after:z.string().regex(/^\d+$/).default('0'),limit:z.coerce.number().int().min(1).max(400).default(200)}).strict().parse(r.query);return listConversationEvents(service.db,{tenant:p.tenant,id:q.actor_id},conversationId,q.after,q.limit);});
 app.get('/internal/conversations/:id/messages',async r=>{const p=identity(r,'api','scheduler'),{id:conversationId}=paramsSchema.parse(r.params),q=z.object({actor_id:string,after:z.string().regex(/^\d+$/).default('0'),limit:z.coerce.number().int().min(1).max(400).default(200)}).strict().parse(r.query);return listConversationMessages(service.db,{tenant:p.tenant,id:q.actor_id},conversationId,q.after,q.limit);});
 // Zero-delay conversation streaming: the initial page comes from committed rows, then every
 // pg_notify wake-up (message.delta / decision.recorded / handoff.*) pumps the next page in <1ms.
 app.get('/internal/conversations/:id/events/stream',async(r,reply)=>{const p=identity(r,'api','scheduler'),{id:conversationId}=paramsSchema.parse(r.params),q=z.object({actor_id:string,after:z.string().regex(/^\d+$/).default('0'),once:z.enum(['0','1']).default('0')}).strict().parse(r.query);const headerCursor=String(r.headers['last-event-id']??'').trim();let cursor=headerCursor&&/^\d+$/.test(headerCursor)?headerCursor:q.after;
  const firstPage=await listConversationEvents(service.db,{tenant:p.tenant,id:q.actor_id},conversationId,cursor,400);
  cursor=firstPage.items.length?String(firstPage.items[firstPage.items.length-1]!.seq):cursor;
  const initialText=formatConversationSseFrames(firstPage.items);
  if(q.once==='1')return reply.header('content-type','text/event-stream; charset=utf-8').header('cache-control','no-cache').send(initialText||': connected\n\n');
  await convStreamHub.startPgListener();
  reply.hijack();
  reply.raw.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache, no-store',Connection:'keep-alive','X-Accel-Buffering':'no'});
  reply.raw.write(initialText||': connected\n\n');
  let closed=false,pumping=false,pendingWake=false,lastWrite=Date.now();
  const pump=async():Promise<void>=>{
   if(closed)return;
   if(pumping){pendingWake=true;return;}
   pumping=true;
   try{
    let hitLimit=false;
    do{
     pendingWake=false;
     const next=await listConversationEvents(service.db,{tenant:p.tenant,id:q.actor_id},conversationId,cursor,400);
     if(closed)return;
     hitLimit=next.items.length>=400;
     if(next.items.length>0){cursor=String(next.items[next.items.length-1]!.seq);reply.raw.write(formatConversationSseFrames(next.items));lastWrite=Date.now();}
     else if(Date.now()-lastWrite>=15000){reply.raw.write(':hb\n\n');lastWrite=Date.now();}
    }while((pendingWake||hitLimit)&&!closed);
   }catch{close();}
   finally{pumping=false;}
  };
  const unsub=convStreamHub.subscribeConversation(p.tenant,conversationId,()=>{void pump();});
  // EventEmitter + PG LISTEN/NOTIFY delivers live wakeups in <1ms; 5s is a light safety net only.
  const timer=setInterval(()=>{void pump();},5000);timer.unref?.();
  const close=():void=>{if(closed)return;closed=true;unsub();clearInterval(timer);reply.raw.end();};
  r.raw.on('close',close);
  return reply;
 });
 app.get('/internal/decisions/:id',async r=>{const p=identity(r,'api','scheduler'),{id:decisionId}=paramsSchema.parse(r.params),q=z.object({actor_id:string}).strict().parse(r.query);return getDecision(service.db,{tenant:p.tenant,id:q.actor_id},decisionId);});
 app.post('/internal/decisions/:id/override',async r=>{const p=identity(r,'api'),{id:decisionId}=paramsSchema.parse(r.params),b=z.object({actor:actorSchema,idempotency_key:string,choice:z.enum(['new_project','attach_to_existing','ask_user']),project_id:string.optional(),team_id:string.optional(),project_name:z.string().min(1).max(200).optional(),confirm_immediately:z.boolean().optional(),reason:z.string().min(1).max(2000)}).strict().parse(r.body);const a=delegated(r,b.actor);const result=await overrideDecision(service,a,decisionId,{choice:b.choice,reason:b.reason,...(b.project_id!==undefined?{project_id:b.project_id}:{}),...(b.team_id!==undefined?{team_id:b.team_id}:{}),...(b.project_name!==undefined?{project_name:b.project_name}:{}),...(b.confirm_immediately!==undefined?{confirm_immediately:b.confirm_immediately}:{})},b.idempotency_key);
  // WBS-1.2: persist the application outcome plus one public stream row; response and SSE stay unchanged.
  await recordDecisionApplication(service.db,service.repo,audit(a),result.decision).catch(error=>console.error('decision application write failed:',error instanceof Error?error.message:'unknown'));
  options.onWorkEnqueued?.();
  return {...result.decision,...(result.handoff!==undefined?{handoff:result.handoff}:{}),...(result.plane_project_id!==undefined?{plane_project_id:result.plane_project_id}:{}),idempotent_replay:result.idempotent_replay};});
 // Option C: the user accepted the Superagent's arrangement — provision/attach, then hand the floor to the Leader.
 app.post('/internal/decisions/:id/confirm',async r=>{const p=identity(r,'api'),{id:decisionId}=paramsSchema.parse(r.params),b=z.object({actor:actorSchema,idempotency_key:string,project_name:z.string().min(1).max(200).optional()}).strict().parse(r.body);const a=delegated(r,b.actor);const result=await service.confirmDecision(a,decisionId,b.idempotency_key,{projectName:b.project_name??null});await recordDecisionApplication(service.db,service.repo,audit(a),result.decision).catch(error=>console.error('decision application write failed:',error instanceof Error?error.message:'unknown'));options.onWorkEnqueued?.();return {decision:result.decision,handoff:result.handoff,project_id:result.project_id,plane_project_id:result.plane_project_id,idempotent_replay:result.idempotent_replay};});
 app.post('/internal/conversations/:id/handoff/exit',async r=>{identity(r,'api');const {id:conversationId}=paramsSchema.parse(r.params),b=z.object({actor:actorSchema,idempotency_key:string}).strict().parse(r.body);const a=delegated(r,b.actor);return exitConversationHandoff(service,a,conversationId,b.idempotency_key);});
 app.post('/internal/conversations/:id/attachments',async(r,reply)=>{identity(r,'api');const {id:conversationId}=paramsSchema.parse(r.params),b=z.object({actor:actorSchema,name:z.string().min(1).max(500),content_type:z.string().max(200).nullable().optional(),byte_length:z.number().int().nonnegative(),digest:z.string().min(1).max(200)}).strict().parse(r.body);const a=delegated(r,b.actor);const result=await createConversationAttachmentIntent(service.db,{tenant:a.tenant,id:a.id},conversationId,{name:b.name,content_type:b.content_type??null,byte_length:b.byte_length,digest:b.digest});return reply.code(201).send(result);});
 // Conversation attachments stream in as raw bytes (2-step upload, SHA-256 verified by the handler).
 // The buffer parser lives in an encapsulated scope so it never collides with the streaming
 // `application/octet-stream` parser that registerAssetRoutes installs in its own scope.
 app.register(async scope=>{
  scope.addContentTypeParser('application/octet-stream',{parseAs:'buffer'},(_req,body,done)=>done(null,body));
  scope.put('/internal/conversations/:id/attachments/:attachmentId/content',async(r,reply)=>{const p=identity(r,'api'),{id:conversationId,attachmentId}=z.object({id:string,attachmentId:string}).parse(r.params),q=z.object({actor_id:string}).strict().parse(r.query);if(!Buffer.isBuffer(r.body))return reply.code(400).send({error:'invalid_request'});return uploadConversationAttachmentBytes(service.db,service.objects,{tenant:p.tenant,id:q.actor_id},conversationId,attachmentId,r.body);});
 });
 app.delete('/internal/conversations/:id/attachments/:attachmentId',async r=>{const p=identity(r,'api'),{id:conversationId,attachmentId}=z.object({id:string,attachmentId:string}).parse(r.params),q=z.object({actor_id:string}).strict().parse(r.query);return deleteConversationAttachment(service.db,{tenant:p.tenant,id:q.actor_id},conversationId,attachmentId);});
 app.post('/internal/conversations/:id/messages',async(r,reply)=>{const p=identity(r,'api'),{id:conversationId}=paramsSchema.parse(r.params),b=z.object({actor:actorSchema,idempotency_key:string,client_message_id:string,text:z.string().min(1).max(8000),project_ref:string.nullable().optional(),attachment_ids:z.array(string).max(10).optional()}).strict().parse(r.body);const a=delegated(r,b.actor);const result=await appendMessage(service.db,a,conversationId,{key:b.idempotency_key,clientMessageId:b.client_message_id,text:b.text,projectRef:b.project_ref??null,...(b.attachment_ids!==undefined?{attachmentIds:b.attachment_ids}:{})});options.onWorkEnqueued?.();return reply.code(202).send(result);});
 app.post('/internal/projects/:id/commands',async(r,reply)=>{
  const {id:projectId}=paramsSchema.parse(r.params);const b=z.object({actor:actorSchema,command:commandSchema,idempotency_key:string}).parse(r.body);const a=delegated(r,b.actor);const result=await service.submit(a,projectId,b.command,b.idempotency_key);return reply.code(202).send(result);
 });
 app.get('/internal/projects',async r=>{const p=identity(r,'api','scheduler');return (await service.db.query('SELECT id,team_id,data,source_revision,observed_at,stale_reason FROM project_projections WHERE tenant_id=$1 ORDER BY observed_at DESC',[p.tenant])).rows;});
 app.get('/internal/teams',async r=>{const p=identity(r,'api','scheduler');return (await service.db.query('SELECT * FROM teams WHERE tenant_id=$1 ORDER BY created_at',[p.tenant])).rows;});
 app.get('/internal/projects/:id',async r=>{
  const p=identity(r,'api','scheduler'),{id:projectId}=paramsSchema.parse(r.params);
  const adapterView='viewStatus' in service.pm&&typeof service.pm.viewStatus==='function'?await service.pm.viewStatus(p.tenant,projectId):null;
  return service.db.transaction(async c=>{
   const project=await service.project(c,p.tenant,projectId);
   const planeProjectId=typeof project.plane_project_id==='string'&&project.plane_project_id?(project.plane_project_id as string):typeof adapterView?.plane_project_id==='string'?adapterView.plane_project_id:null;
   const planeView=planeProjectId?{...(adapterView??{}),plane_project_id:planeProjectId,url:`/projects/${encodeURIComponent(planeProjectId)}/agent/`}:adapterView;
   const members=(await c.query('SELECT * FROM members WHERE tenant_id=$1 AND team_id=$2 ORDER BY created_at',[p.tenant,project.team_id])).rows;
   const bindings=(await c.query('SELECT * FROM bindings WHERE tenant_id=$1 AND project_id=$2 ORDER BY created_at',[p.tenant,projectId])).rows;
   const attempts=(await c.query('SELECT a.* FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation WHERE b.tenant_id=$1 AND b.project_id=$2 ORDER BY a.created_at',[p.tenant,projectId])).rows;
   const jobs=(await c.query('SELECT * FROM job_handles WHERE tenant_id=$1 AND project_id=$2 ORDER BY created_at',[p.tenant,projectId])).rows;
   const approvals=(await c.query('SELECT * FROM approvals WHERE tenant_id=$1 AND project_id=$2 ORDER BY created_at',[p.tenant,projectId])).rows;
   const policies=(await c.query('SELECT * FROM policy_projections WHERE tenant_id=$1 AND scope=ANY($2)',[p.tenant,['*',projectId]])).rows;
   const commands=(await c.query('SELECT * FROM commands WHERE tenant_id=$1 AND project_id=$2 ORDER BY created_at DESC LIMIT 100',[p.tenant,projectId])).rows;
   const barriers=(await c.query('SELECT * FROM barriers WHERE tenant_id=$1 AND scope=ANY($2)',[p.tenant,['*',projectId]])).rows;
   return {project,members,bindings,attempts,jobs,approvals,policies,commands,barriers,plane_view:planeView,snapshot_at:new Date().toISOString(),source_observed_at:project.observed_at,stale_reason:project.stale_reason??(Date.now()-new Date(String(project.observed_at)).getTime()>service.policyFreshnessMs?'source_observation_expired':null)};
  });
 });
 app.get('/internal/projects/:id/run-summary',async r=>{const p=identity(r,'api','scheduler'),{id:projectId}=paramsSchema.parse(r.params);return runSummary(service.db,p.tenant,projectId,service.policyFreshnessMs);});
 app.get('/internal/pm/links',async r=>{const p=identity(r,'api','scheduler'),q=z.object({plane_project_id:string}).strict().parse(r.query);const link=await linkByPlaneProjectId(service.db,p.tenant,q.plane_project_id);return link?{linked:true,...link}:{linked:false};});
 app.get('/internal/pm/links/:projectId',async r=>{const p=identity(r,'api','scheduler'),{projectId}=z.object({projectId:string}).parse(r.params);const link=await linkByProjectId(service.db,p.tenant,projectId);requireRule(link,'pm_link_not_found');return link;});
 app.get('/internal/projects/:id/workitems/:workitemId/run',async r=>{const p=identity(r,'api','scheduler'),b=z.object({id:string,workitemId:string}).parse(r.params);return workitemRun(service.db,p.tenant,b.id,b.workitemId,service.policyFreshnessMs);});
 app.get('/internal/projects/:id/commands/:commandId',async r=>{const p=identity(r,'api','scheduler'),b=z.object({id:string,commandId:string}).parse(r.params);const row=(await service.db.query('SELECT * FROM commands WHERE tenant_id=$1 AND project_id=$2 AND id=$3',[p.tenant,b.id,b.commandId])).rows[0];requireRule(row,'command_not_found');return row;});
 app.get('/internal/projects/:id/events',async r=>{const p=identity(r,'api','scheduler'),{id:projectId}=paramsSchema.parse(r.params);const query=z.object({after:z.string().regex(/^\d+$/).default('0')}).parse(r.query);
  await service.db.transaction(c=>service.project(c,p.tenant,projectId));
  return (await service.db.query('SELECT * FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND seq>$3 ORDER BY seq LIMIT 500',[p.tenant,projectId,query.after])).rows.map(row=>({...row,data:publicEventData(row.data)}));
 });
 app.get('/internal/projects/:id/events/meta',async r=>{const p=identity(r,'api','scheduler'),{id:projectId}=paramsSchema.parse(r.params);await service.db.transaction(c=>service.project(c,p.tenant,projectId));return (await service.db.query('SELECT min(seq) AS min_seq,max(seq) AS max_seq FROM project_events WHERE tenant_id=$1 AND project_id=$2',[p.tenant,projectId])).rows[0];});
 app.post('/internal/projects/:id/leader/claim',async r=>{const p=identity(r,'scheduler'),{id:projectId}=paramsSchema.parse(r.params);const b=z.object({ttl_ms:int,slot:z.enum(['decision','direct_execution']).default('decision')}).parse(r.body);return service.claimLeader({tenant:p.tenant,actor:p.id,correlation:id()},projectId,p.id,b.ttl_ms,b.slot);});
 app.post('/internal/projects/:id/leader/finish',async r=>{const p=identity(r,'scheduler'),{id:projectId}=paramsSchema.parse(r.params);const b=z.object({epoch:int,cursor:z.string().regex(/^\d+$/)}).parse(r.body);await service.finishLeader({tenant:p.tenant,actor:p.id,correlation:id()},projectId,p.id,b.epoch,b.cursor);return {ok:true};});
 app.post('/internal/projects/:id/assign',async r=>{const p=identity(r,'scheduler'),{id:projectId}=paramsSchema.parse(r.params);const b=z.object({member_id:string,workitem_id:string,work_revision:int,leader_epoch:int,request_id:string}).strict().parse(r.body);return service.assign({tenant:p.tenant,actor:p.id,correlation:id()},projectId,{...b,holder:p.id});});
 app.post('/internal/leases/claim',async r=>{const p=execution(r),b=z.object({ttl_ms:int}).parse(r.body);return {lease:await service.claimExecution(p.tenant,p.id,b.ttl_ms)};});
 app.post('/internal/leases/:id/renew',async r=>{const p=execution(r),{id:leaseId}=paramsSchema.parse(r.params),b=z.object({claim_generation:int,ttl_ms:int}).parse(r.body);return {deadline:await service.renewExecution(p.tenant,p.id,leaseId,b.claim_generation,b.ttl_ms)};});
 app.post('/internal/leases/:id/events',async r=>{const p=execution(r),{id:leaseId}=paramsSchema.parse(r.params),b=z.object({claim_generation:int,batch_id:string,events:z.array(z.object({local_seq:int,kind:string,payload:z.record(z.string(),z.unknown())})).max(100)}).parse(r.body);return {highwater:await service.ingestEvents(p.tenant,p.id,leaseId,b.claim_generation,b.batch_id,b.events)};});
 app.post('/internal/leases/:id/snapshot',async r=>{const p=execution(r),{id:leaseId}=paramsSchema.parse(r.params),b=z.object({claim_generation:int,generation:int,bytes:z.string().max(7*1024*1024)}).parse(r.body);
  const owned=await service.db.transaction(c=>service.ownedLease(c,p.tenant,p.id,leaseId,b.claim_generation));requireRule(b.generation===Number(owned.attempt.snapshot_generation)+1,'snapshot_revision_conflict');
  const key=`${p.tenant}/${owned.binding.project_id}/${owned.attempt.id}/snapshot-${b.generation}`;
  return {...await service.objects.put(key,Buffer.from(b.bytes,'base64')),generation:b.generation};
 });
 app.post('/internal/leases/:id/restore',async r=>{const p=execution(r),{id:leaseId}=paramsSchema.parse(r.params),b=z.object({claim_generation:int}).parse(r.body);const owned=await service.db.transaction(c=>service.ownedLease(c,p.tenant,p.id,leaseId,b.claim_generation));requireRule(owned.attempt.snapshot_ref,'snapshot_not_found');return {bytes:Buffer.from(await service.objects.get(owned.attempt.snapshot_ref as import('@harness/contracts').SnapshotRef)).toString('base64')};});
 app.post('/internal/leases/:id/settle',async r=>{const p=execution(r),{id:leaseId}=paramsSchema.parse(r.params),b=z.object({claim_generation:int,snapshot:z.object({key:string,digest:string,byte_length:int,generation:int,object_version:string}),expected_snapshot_generation:int,aborted:z.boolean(),evidence:z.array(string),mailbox_highwater:z.string().regex(/^\d+$/)}).parse(r.body);await service.settle(p.tenant,p.id,leaseId,b.claim_generation,b);
  // Settling is only half the turn: the plan/reply must be applied immediately instead of waiting up to 10s
  // for the next control-cycle tick (which also queues behind slow outbox/plane work).
  options.onAttemptSettled?.();
  return {persisted:true};});
 app.post('/internal/gateway/propose',async r=>{const p=execution(r),b=z.object({lease_id:string,claim_generation:int,effect_id:string,tool_call_id:string,payload_digest:string,args:z.record(z.string(),z.unknown()),fence:fenceSchema}).strict().parse(r.body);return service.proposeOperation(p.tenant,p.id,b as typeof b&{fence:Fence});});
 app.post('/internal/policies/:id',async r=>{const {id:scope}=paramsSchema.parse(r.params),b=z.object({actor:actorSchema,mode:z.enum(['request_approval','full_access']).nullable(),expected_version:int,idempotency_key:string,lift_barrier:z.boolean().optional(),expected_epoch:int.optional()}).parse(r.body);const a=delegated(r,b.actor);if(b.lift_barrier)requireRule(b.expected_epoch!==undefined,'expected_epoch_required');return service.setPolicy(a,scope,b.mode,b.expected_version,b.idempotency_key,b.lift_barrier?{liftBarrier:true,expectedEpoch:b.expected_epoch!}:undefined);});
 app.post('/internal/projects/:id/approvals',async r=>{const {id:projectId}=paramsSchema.parse(r.params),b=z.object({actor:actorSchema,approval:approvalSchema,idempotency_key:string}).parse(r.body);const a=delegated(r,b.actor);await service.approve(a,projectId,b.approval as Approval,b.idempotency_key);return {confirmed:true,approval_id:b.approval.id};});
 // C-UI approval requests: ask (command) → present (UI) → decide (user). A request is only actionable
 // after it was presented, and never after `expires_at`; the decision wakes the blocked dispatch.
 app.post('/internal/projects/:id/approval-requests',async r=>{const {id:projectId}=paramsSchema.parse(r.params),b=z.object({actor:actorSchema,idempotency_key:string,request:z.object({workitem_id:string,actions:z.array(string).min(1).max(200),targets:z.array(string).min(1).max(200),ttl_seconds:int.positive().max(86400),reason:z.string().min(1).max(4000).optional()}).strict()}).strict().parse(r.body);const row=await service.requestApproval(delegated(r,b.actor),projectId,{workitem_id:b.request.workitem_id,actions:b.request.actions,targets:b.request.targets,ttl_seconds:b.request.ttl_seconds,...(b.request.reason!==undefined?{reason:b.request.reason}:{})},b.idempotency_key);return {command_id:String(row.id),status:String(row.status)};});
 app.get('/internal/projects/:id/approval-requests',async r=>{const p=identity(r,'api'),states=((r.query as {state?:string}).state??'').split(',').filter(Boolean);return {requests:await service.approvalRequests(p.tenant,paramsSchema.parse(r.params).id,states.length?states:undefined)};});
 app.post('/internal/approval-requests/:id/present',async r=>{const {id:requestId}=paramsSchema.parse(r.params),b=z.object({actor:actorSchema,presentation:z.record(z.string(),z.unknown())}).strict().parse(r.body);return service.presentApprovalRequest(delegated(r,b.actor),requestId,b.presentation);});
 app.post('/internal/approval-requests/:id/decide',async r=>{const {id:requestId}=paramsSchema.parse(r.params),b=z.object({actor:actorSchema,decision:z.enum(['approved','rejected']),reason:z.string().min(1).max(4000).optional()}).strict().parse(r.body);return service.decideApprovalRequest(delegated(r,b.actor),requestId,b.decision,{reason:b.reason??null});});
 app.post('/internal/policies/:id/revoke',async r=>{const {id:scope}=paramsSchema.parse(r.params),b=z.object({actor:actorSchema,idempotency_key:string}).parse(r.body);return service.revoke(delegated(r,b.actor),scope,b.idempotency_key);});
 app.post('/internal/webhooks/pm',async r=>{const b=z.object({actor:actorSchema,source:string,message_id:string,project_id:string,payload:z.record(z.string(),z.unknown()),source_revision:int.nullable()}).parse(r.body);return {accepted:await service.receiveWebhook(audit(delegated(r,b.actor)),b.source,b.message_id,b.project_id,b.payload,b.source_revision)};});
 app.post('/internal/dispatch',async r=>{const p=identity(r,'scheduler');return {processed:await service.processOne(p.id)};});
 app.post('/internal/reconcile',async r=>{identity(r,'scheduler');return {observed:await service.reconcileAll()};});
 // WBS-3.5/3.6 direct upload + verification; bytes stream to the object store, never through this process's memory.
 registerAssetRoutes(app,new AssetUploadService(service.db,service.objects as unknown as ChunkStore),(request)=>{const p=identity(request,'api');return {tenant:p.tenant,actor:p.id,correlation:id()};});
 // WBS-6.4 member query + lifecycle surface; the public /v1 layer proxies and adds project scope.
 registerMemberSurfaces(app,service.db,(request)=>{const p=identity(request,'api','scheduler');return {tenant:p.tenant,actor:p.id,correlation:id()};});
 // WBS-6.4 experience surface: version chains and single versions, ACL first, sources never leak.
 registerMemorySurfaces(app,service.db,(request)=>{const p=identity(request,'api','scheduler');return {tenant:p.tenant,actor:p.id,correlation:id()};});
 // WBS-6.4 asset query surface: project lists, version history and one-time download tickets.
 registerAssetSurfaces(app,service.db,(request)=>{const p=identity(request,'api','scheduler');return {tenant:p.tenant,actor:p.id,correlation:id()};},
  {readObject:(ref)=>service.objects.get(ref)});
 // WBS-7.1/7.2 worker persona/Hermes skill surfaces + live attempt streaming.
 registerLeasePersonaRoutes(app,service,execution);
 registerLeaseSteerRoutes(app,service,execution);
 registerPersonaSurfaces(app,service.db,(request)=>{const p=identity(request,'api','scheduler');return {tenant:p.tenant,actor:p.id,correlation:id()};});
 // Product-experience projections for Plane UI lineage overhaul (teams plaza / worker homepage / swimlanes / deliverables).
 registerProductExperienceSurfaces(app,service.db,(request)=>{const p=identity(request,'api','scheduler');return {tenant:p.tenant,actor:p.id,correlation:id()};},
  {readObject:(ref)=>service.objects.get(ref)});
 registerPlaneIntakeRoutes(app,service,delegated,(request)=>identity(request,'api','scheduler').tenant,options.sideChatModelRunner);
 const streamHub=new AttemptStreamHub(service.db);
 const detachGlobal=defaultAttemptStreamHub.onAny(sig=>streamHub.publishLocal(sig));
 registerAgentStreamRoutes(app,service.db,streamHub,(request)=>identity(request,'api','scheduler').tenant);
 app.addHook('onClose',async()=>{detachGlobal();await streamHub.stop();});
 return app;
}
