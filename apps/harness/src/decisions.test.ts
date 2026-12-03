import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createHarnessFixture, settle } from './testing.js';
import { buildHarnessApp } from './app.js';
import { buildApiApp } from '../../api/src/app.js';
import { HarnessService } from './gateway.js';
import { createConversation, appendMessage } from './conversations.js';
import { inspectProjectsStatus, isPureStatusInquiry, processConversationDecision, type DecisionRuntime } from './decisions.js';
import type { SuperagentRunner } from './superagent.js';
import { StaticTokenAuthenticator } from '../../api/src/auth.js';
import { HarnessHttpError, type HarnessClient } from '../../api/src/client.js';
let f:Awaited<ReturnType<typeof createHarnessFixture>>,internal:ReturnType<typeof buildHarnessApp>,api:ReturnType<typeof buildApiApp>;
const auth={authorization:'Bearer user'},json={...auth,'content-type':'application/json'};
beforeEach(async()=>{
 f=await createHarnessFixture();internal=buildHarnessApp(f.service,{internal:{kind:'api',tenant:f.actor.tenant,id:'api'}});
 const client:HarnessClient={async request<T>(method:'GET'|'POST',path:string,body?:unknown){const response=await internal.inject({method,url:path,headers:body===undefined?{authorization:'Bearer internal'}:{authorization:'Bearer internal','content-type':'application/json'},...(body===undefined?{}:{payload:JSON.stringify(body)})});const data=response.json();if(response.statusCode>=400)throw new HarnessHttpError(response.statusCode,data);return data as T;}};
 api=buildApiApp({harness:{tenant:client},auth:new StaticTokenAuthenticator({user:f.actor,other:{...f.actor,id:'other'},foreign:{...f.actor,tenant:'foreign'}}),webhooks:{},ssePollMs:20});
});
afterEach(async()=>{await api.close();await internal.close();await f.close();});
function headers(key=randomUUID()){return {...json,'idempotency-key':key};}
async function create(title='新会话'){const response=await api.inject({method:'POST',url:'/v1/conversations',headers:headers(),payload:{title}});expect(response.statusCode).toBe(201);return response.json() as {id:string};}
async function send(cid:string,text:string,clientMessageId=randomUUID(),key=randomUUID()){return api.inject({method:'POST',url:`/v1/conversations/${cid}/messages`,headers:headers(key),payload:{client_message_id:clientMessageId,text}});}
async function dispatch(){await settle(f.service,'decision-test');}
async function conversation(cid:string){return (await api.inject({url:`/v1/conversations/${cid}`,headers:auth})).json() as {messages:{items:{id:string;role:string;content:string;decision_id:string|null;project_ref:string|null}[]}};}
async function decisions(cid:string){return (await api.inject({url:`/v1/conversations/${cid}/decisions`,headers:auth})).json() as {items:Record<string,unknown>[]};}

test('new target records a proposed decision and provisions only after the user confirms',async()=>{
 const c=await create();const sent=await send(c.id,'请帮我分析这批实验，给我复现实验报告');expect(sent.statusCode).toBe(202);
 await dispatch();
 const list=await decisions(c.id);expect(list.items).toHaveLength(1);const decision=list.items[0]!;
 // Option C: the proposal is the whole outcome of the turn; nothing is created or applied yet.
 expect(decision).toMatchObject({decision:'new_project',status:'proposed',requires_user_confirm:true,project_id:null});
 expect(decision.project_brief).toMatchObject({name:expect.any(String),description:expect.stringContaining('请帮我分析这批实验')});
 expect(decision.rationale).toMatch(/[\u4e00-\u9fff]/);expect(String(decision.rationale)).not.toContain('请帮我分析这批实验，给我复现实验报告');
 expect(Number((await f.db.query('SELECT count(*)::int AS n FROM project_projections WHERE tenant_id=$1',[f.actor.tenant])).rows[0]?.n)).toBe(1);
 expect((await f.db.query('SELECT applied_at FROM decisions WHERE tenant_id=$1 AND id=$2',[f.actor.tenant,String(decision.id)])).rows[0]?.applied_at).toBeNull();
 const detail=await conversation(c.id);const reply=detail.messages.items.find(m=>m.role==='superagent');
 expect(reply).toMatchObject({decision_id:decision.id,project_ref:null});expect(reply?.content).toContain(String(decision.rationale));expect(reply?.content).toContain('确认');
 expect((await f.db.query("SELECT 1 FROM project_events WHERE tenant_id=$1 AND kind='decision.recorded' AND data->>'decision_id'=$2",[f.actor.tenant,String(decision.id)])).rowCount).toBe(1);
 // Confirming is what provisions the sandbox_v1 project and starts the Leader handoff.
 const key=randomUUID();
 const confirmed=await api.inject({method:'POST',url:`/v1/decisions/${String(decision.id)}/confirm`,headers:headers(key),payload:{}});
 expect(confirmed.statusCode).toBe(200);
 const body=confirmed.json() as {decision:{id:string;status:string;project_id:string;confirm_key:string};handoff:{id:string;mode:string;state:string;idle_timeout_at:string|null;project_id:string};project_id:string;plane_project_id:string|null;idempotent_replay:boolean};
 expect(body.idempotent_replay).toBe(false);
 expect(body.project_id).toEqual(expect.any(String));expect(body.plane_project_id).toBeNull();
 expect(body.decision).toMatchObject({id:decision.id,status:'accepted',project_id:body.project_id,confirm_key:key});
 expect(body.handoff).toMatchObject({mode:'planning',state:'active',idle_timeout_at:null,project_id:body.project_id});
 const row=(await f.db.query('SELECT data,team_id FROM project_projections WHERE tenant_id=$1 AND id=$2',[f.actor.tenant,body.project_id])).rows[0]!;
 expect((row.data as {workspace_mode?:string}).workspace_mode).toBe('sandbox_v1');
 expect((await f.db.query('SELECT mode FROM policy_projections WHERE tenant_id=$1 AND scope=$2',[f.actor.tenant,body.project_id])).rows[0]?.mode).toBe('request_approval');
 expect(Number((await f.db.query('SELECT count(*)::int AS n FROM members WHERE tenant_id=$1 AND team_id=$2 AND role=\'member\' AND lifecycle=\'active\'',[f.actor.tenant,String(row.team_id)])).rows[0]?.n)).toBeGreaterThanOrEqual(3);
 expect((await f.db.query('SELECT project_ref FROM conversation_messages WHERE tenant_id=$1 AND id=$2',[f.actor.tenant,String(decision.message_id)])).rows[0]?.project_ref).toBe(body.project_id);
 expect((await f.db.query("SELECT 1 FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='system' AND metadata->>'kind'='handoff_started'",[f.actor.tenant,c.id])).rowCount).toBe(1);
 expect((await f.db.query("SELECT 1 FROM conversation_events WHERE tenant_id=$1 AND conversation_id=$2 AND kind='handoff.started'",[f.actor.tenant,c.id])).rowCount).toBe(1);
 // Replaying the same confirm key returns the same project and never opens a second handoff.
 const replay=await api.inject({method:'POST',url:`/v1/decisions/${String(decision.id)}/confirm`,headers:headers(key),payload:{}});
 expect(replay.statusCode).toBe(200);expect(replay.json()).toMatchObject({idempotent_replay:true,project_id:body.project_id,handoff:{id:body.handoff.id}});
 expect(Number((await f.db.query('SELECT count(*)::int AS n FROM conversation_handoffs WHERE tenant_id=$1',[f.actor.tenant])).rows[0]?.n)).toBe(1);
 const one=await api.inject({url:`/v1/decisions/${String(decision.id)}`,headers:auth});expect(one.statusCode).toBe(200);expect(one.json()).toMatchObject({id:decision.id,decision:'new_project',status:'accepted'});
});

test('continuation attaches to the single existing project as a proposal and override persists idempotently',async()=>{
 const c=await create();expect((await send(c.id,'继续上次那个实验复现项目，补充对照组')).statusCode).toBe(202);await dispatch();
 const list=await decisions(c.id);const decision=list.items[0]!;
 expect(decision).toMatchObject({decision:'attach_to_existing',project_id:f.projectId,team_id:f.team.teamId,status:'proposed',requires_user_confirm:true});
 expect(Number((await f.db.query('SELECT count(*)::int AS n FROM project_projections')).rows[0]?.n)).toBe(1);
 const before=(await conversation(c.id)).messages.items.find(m=>m.role==='superagent');expect(before?.project_ref).toBeNull();
 expect((await api.inject({method:'POST',url:`/v1/decisions/${String(decision.id)}/override`,headers:headers(),payload:{choice:'attach_to_existing',reason:'缺少项目'}})).statusCode).toBe(400);
 const key=randomUUID(),body={choice:'attach_to_existing',project_id:f.projectId,reason:'确认附加到这个项目'};
 const first=await api.inject({method:'POST',url:`/v1/decisions/${String(decision.id)}/override`,headers:headers(key),payload:body});
 expect(first.statusCode).toBe(200);expect(first.json()).toMatchObject({id:decision.id,status:'overridden',decision:'attach_to_existing',project_id:f.projectId,override_reason:'确认附加到这个项目',idempotent_replay:false});
 const overridden=first.json() as {rationale:string};expect(overridden.rationale).toContain('按你的要求改为附加到现有项目');expect(overridden.rationale).toContain('确认附加到这个项目');expect(overridden.rationale).not.toBe(String(decision.rationale));
 const after=(await conversation(c.id)).messages.items;expect(after.find(m=>m.role==='superagent')?.project_ref).toBe(f.projectId);
 // Option C: the user turn is bound to the project by the confirmation, not by a proposal revision.
 expect(after.find(m=>m.role==='user')?.project_ref).toBeNull();
 const replay=await api.inject({method:'POST',url:`/v1/decisions/${String(decision.id)}/override`,headers:headers(key),payload:body});
 expect(replay.statusCode).toBe(200);expect(replay.json()).toMatchObject({id:decision.id,status:'overridden',idempotent_replay:true});
 expect(Number((await f.db.query('SELECT count(*)::int AS n FROM decisions')).rows[0]?.n)).toBe(1);
 expect((await api.inject({method:'POST',url:`/v1/decisions/${String(decision.id)}/override`,headers:headers(key),payload:{...body,reason:'换一个原因'}})).statusCode).toBe(409);
 const replayNewKey=await api.inject({method:'POST',url:`/v1/decisions/${String(decision.id)}/override`,headers:headers(),payload:body});expect(replayNewKey.statusCode).toBe(200);expect(replayNewKey.json()).toMatchObject({id:decision.id,status:'overridden',idempotent_replay:true});
 // Nothing has been executed yet (no command, no project), so the user may still revise the arrangement.
 const revised=await api.inject({method:'POST',url:`/v1/decisions/${String(decision.id)}/override`,headers:headers(),payload:{...body,choice:'new_project',project_id:'another-project',reason:'改为新建项目'}});
 expect(revised.statusCode).toBe(200);expect(revised.json()).toMatchObject({id:decision.id,status:'overridden',decision:'new_project',project_id:'another-project',idempotent_replay:false});
 expect((await f.db.query('SELECT 1 FROM project_projections WHERE tenant_id=$1 AND id=$2',[f.actor.tenant,'another-project'])).rowCount).toBe(0);
});

test('ambiguous continuation asks the user and override can create the chosen project',async()=>{
 await f.command({kind:'CreateProject',payload:{name:'Another project',team_id:f.team.teamId,user_choice:'new'}},'second-project');
 const c=await create();await send(c.id,'继续上次那个实验复现项目，补充对照组');await dispatch();
 const list=await decisions(c.id);const decision=list.items[0]!;
 expect(decision).toMatchObject({decision:'ask_user',status:'proposed',requires_user_confirm:true});
 expect((decision.alternatives as unknown[]).length).toBeGreaterThanOrEqual(2);
 expect(String(decision.rationale)).toMatch(/[\u4e00-\u9fff]/);
 expect(Number((await f.db.query('SELECT count(*)::int AS n FROM project_projections')).rows[0]?.n)).toBe(2);
 const key=randomUUID(),body={choice:'new_project',project_id:'override-created',reason:'确认创建一个新项目'};
 const overridden=await api.inject({method:'POST',url:`/v1/decisions/${String(decision.id)}/override`,headers:headers(key),payload:body});
 expect(overridden.statusCode).toBe(200);expect(overridden.json()).toMatchObject({id:decision.id,status:'overridden',decision:'new_project',project_id:'override-created',override_reason:'确认创建一个新项目'});
 await dispatch();
 // Option C: revising the proposal still creates nothing; the project appears only on confirmation.
 expect((await f.db.query('SELECT 1 FROM project_projections WHERE tenant_id=$1 AND id=$2',[f.actor.tenant,'override-created'])).rowCount).toBe(0);
 const reply=(await conversation(c.id)).messages.items.find(m=>m.role==='superagent');expect(reply?.project_ref).toBe('override-created');
 const replay=await api.inject({method:'POST',url:`/v1/decisions/${String(decision.id)}/override`,headers:headers(key),payload:body});
 expect(replay.statusCode).toBe(200);expect(replay.json()).toMatchObject({id:decision.id,status:'overridden',idempotent_replay:true});
 const confirmed=await api.inject({method:'POST',url:`/v1/decisions/${String(decision.id)}/confirm`,headers:headers(),payload:{}});
 expect(confirmed.statusCode).toBe(200);expect(confirmed.json()).toMatchObject({project_id:'override-created',idempotent_replay:false});
 expect((await f.db.query('SELECT 1 FROM project_projections WHERE tenant_id=$1 AND id=$2',[f.actor.tenant,'override-created'])).rowCount).toBe(1);
 // Confirmation is the terminal state: no later override can rewrite an accepted arrangement.
 const late=await api.inject({method:'POST',url:`/v1/decisions/${String(decision.id)}/override`,headers:headers(),payload:{...body,project_id:'override-created-2'}});
 expect(late.statusCode).toBe(409);expect(late.json()).toMatchObject({error:'decision_already_accepted'});
});

test('an unconfirmed proposal never provisions a project, even for a narrowly scoped actor',async()=>{
 const createdConversation=await createConversation(f.db,{tenant:f.actor.tenant,id:f.actor.id},'conversation-key','降级会话',randomUUID());
 const sent=await appendMessage(f.db,{...f.actor,projects:[f.projectId]},createdConversation.conversation.id,{key:'message-key',clientMessageId:'limited-message',text:'请帮我分析这批实验，给我复现实验报告',projectRef:null});
 expect(sent.seq).toBe(1);await dispatch();
 const list=await decisions(createdConversation.conversation.id);const decision=list.items[0]!;
 // Option C removed the silent apply path: the proposal stands, unapplied, and no project row is written.
 expect(decision).toMatchObject({decision:'new_project',status:'proposed',requires_user_confirm:true,project_id:null,application_error:null});
 const stored=(await f.db.query('SELECT applied_at,unknown_state FROM decisions WHERE tenant_id=$1 AND id=$2',[f.actor.tenant,String(decision.id)])).rows[0]!;
 expect(stored).toMatchObject({applied_at:null,unknown_state:false});
 expect(Number((await f.db.query('SELECT count(*)::int AS n FROM project_projections WHERE tenant_id=$1',[f.actor.tenant])).rows[0]?.n)).toBe(1);
 expect((await conversation(createdConversation.conversation.id)).messages.items.map(m=>m.role)).toEqual(['user','superagent']);
});

test('a workspace member without a wildcard scope may still open a project when the capability is granted',async()=>{
 const created=await createConversation(f.db,{tenant:f.actor.tenant,id:f.actor.id},'cap-key','能力会话',randomUUID());
 const scoped={...f.actor,projects:[f.projectId],canCreateProjects:true};
 const sent=await appendMessage(f.db,scoped,created.conversation.id,{key:'cap-message',clientMessageId:'cap-message',text:'开一个新项目：多模态评测基线',projectRef:null});
 expect(sent.seq).toBe(1);
 const svc=new HarnessService({db:f.db,pm:f.pm,tools:f.tools,objects:f.objects});
 await settle(svc,'capability-test');
 const decision=(await decisions(created.conversation.id)).items[0]!;
 expect(decision.application_error).not.toBe('project_creation_forbidden');
 expect(['new_project','attach_to_existing','ask_user']).toContain(decision.decision);
 expect(scoped.projects).toEqual([f.projectId]);
});

test('model rationale failure falls back to the rule rationale without losing the decision',async()=>{
 const enhanced=new HarnessService({db:f.db,pm:f.pm,tools:f.tools,objects:f.objects,rationaleEnhancer:async()=>{throw new Error('model unavailable');}});
 const c=await create();expect((await send(c.id,'请帮我分析这批实验，给我复现实验报告')).statusCode).toBe(202);
 await settle(enhanced,'enhanced-test');
 const list=await decisions(c.id);const decision=list.items[0]!;
 expect(decision).toMatchObject({decision:'new_project',status:'proposed',requires_user_confirm:true,project_id:null,application_error:null});
 expect(String(decision.rationale)).toMatch(/[\u4e00-\u9fff]/);expect(String(decision.rationale)).not.toContain('请帮我分析这批实验，给我复现实验报告');
});

test('an English new target is not mistaken for the existing project id and supersedes the older proposal',async()=>{
 const c=await create();await send(c.id,'Please start a new analytics dashboard project for the data team');await dispatch();
 const decision=(await decisions(c.id)).items[0]!;
 expect(decision).toMatchObject({decision:'new_project',status:'proposed',project_id:null});
 await send(c.id,'Please start a new Fixture project for the data team');await dispatch();
 const explicitNew=(await decisions(c.id)).items[0]!;
 expect(explicitNew).toMatchObject({decision:'new_project',status:'proposed',project_id:null});
 expect(explicitNew.project_id).not.toBe(f.projectId);
 // Only the newest proposal stays actionable; the earlier one is retired with a pointer to its replacement.
 const retired=(await f.db.query('SELECT status,superseded_by FROM decisions WHERE tenant_id=$1 AND id=$2',[f.actor.tenant,String(decision.id)])).rows[0]!;
 expect(retired).toEqual({status:'superseded',superseded_by:String(explicitNew.id)});
 expect((await f.db.query("SELECT 1 FROM conversation_events WHERE tenant_id=$1 AND conversation_id=$2 AND kind='decision.updated' AND data->>'decision_id'=$3 AND data->>'status'='superseded'",[f.actor.tenant,c.id,String(decision.id)])).rowCount).toBe(1);
 expect(Number((await f.db.query('SELECT count(*)::int AS n FROM project_projections WHERE tenant_id=$1',[f.actor.tenant])).rows[0]?.n)).toBe(1);
});

test('override with confirm_immediately provisions the chosen project and starts the Leader handoff',async()=>{
 const c=await create();await send(c.id,'请帮我分析这批实验，给我复现实验报告');await dispatch();
 const decision=(await decisions(c.id)).items[0]!;
 expect(decision).toMatchObject({decision:'new_project',status:'proposed'});
 const response=await api.inject({method:'POST',url:`/v1/decisions/${String(decision.id)}/override`,headers:headers(),payload:{choice:'new_project',project_id:'immediate-project',reason:'按你的要求直接确认新项目',confirm_immediately:true}});
 expect(response.statusCode).toBe(200);
 const body=response.json() as {id:string;status:string;project_id:string;handoff:{id:string;mode:string;state:string;project_id:string};decisions?:unknown;idempotent_replay:boolean};
 expect(body).toMatchObject({id:String(decision.id),status:'accepted',project_id:'immediate-project',idempotent_replay:false});
 expect(body.handoff).toMatchObject({mode:'planning',state:'active',project_id:'immediate-project'});
 expect((await f.db.query('SELECT 1 FROM project_projections WHERE tenant_id=$1 AND id=$2',[f.actor.tenant,'immediate-project'])).rowCount).toBe(1);
 const handoff=(await f.db.query('SELECT mode,state,decision_id,idle_timeout_at FROM conversation_handoffs WHERE tenant_id=$1 AND project_id=$2',[f.actor.tenant,'immediate-project'])).rows[0]!;
 expect(handoff).toMatchObject({mode:'planning',state:'active',decision_id:String(decision.id),idle_timeout_at:null});
 expect((await f.db.query("SELECT 1 FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='system' AND metadata->>'kind'='handoff_started'",[f.actor.tenant,c.id])).rowCount).toBe(1);
});

test('decision reads and overrides are scoped to the conversation owner and tenant',async()=>{
 const c=await create();await send(c.id,'请帮我分析这批实验，给我复现实验报告');await dispatch();const decision=(await decisions(c.id)).items[0]!;
 const url=`/v1/decisions/${String(decision.id)}`,listUrl=`/v1/conversations/${c.id}/decisions`;
 expect((await api.inject({url,headers:{authorization:'Bearer other'}})).statusCode).toBe(404);
 expect((await api.inject({url,headers:{authorization:'Bearer foreign'}})).statusCode).toBe(403);
 expect((await api.inject({url:listUrl,headers:{authorization:'Bearer other'}})).statusCode).toBe(404);
 expect((await api.inject({url:listUrl,headers:{authorization:'Bearer foreign'}})).statusCode).toBe(403);
 const override={method:'POST' as const,url:`${url}/override`,headers:{authorization:'Bearer other','content-type':'application/json','idempotency-key':randomUUID()},payload:{choice:'ask_user',reason:'越权'}};
 expect((await api.inject(override)).statusCode).toBe(404);
 expect((await api.inject({...override,headers:{authorization:'Bearer foreign','content-type':'application/json','idempotency-key':randomUUID()}})).statusCode).toBe(403);
});

const SHA = `sha256:${'a'.repeat(64)}`;

/**
 * Seeds a project with live business workitems, one writable worker attempt, one finished attempt,
 * two verified deliverables plus an unverified one, and a recent plan event. `inspectProjectsStatus`
 * must derive every number below from those rows, not from a cached summary.
 */
async function seedLiveProject(): Promise<void> {
  const workitems = [
    { id: 'w-done', title: '数据清洗', revision: 1, state: 'done', dependencies: [], evidence: [], accepted: true },
    { id: 'w-run', title: '复现实验脚本', revision: 1, state: 'in_progress', dependencies: [], evidence: [], accepted: false },
    { id: 'w-review', title: '等待统筹官复核', revision: 1, state: 'awaiting_leader_review', dependencies: [], evidence: [], accepted: false },
    { id: 'w-failed', title: '对照组实验', revision: 1, state: 'failed', dependencies: [], evidence: [], accepted: false },
    { id: 'w-ready', title: '撰写报告', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false },
    { id: '__leader_plan__', title: 'Leader 规划', revision: 1, state: 'in_progress', dependencies: [], evidence: [], accepted: false },
    { id: 'w-cancelled', title: '废弃任务', revision: 1, state: 'cancelled', dependencies: [], evidence: [], accepted: false },
    { id: 'w-superseded', title: '已被取代的任务', revision: 1, state: 'superseded', dependencies: [], evidence: [], accepted: false },
  ];
  await f.db.query(
    'UPDATE project_projections SET plane_project_id=$3, data = data || $4::jsonb WHERE tenant_id=$1 AND id=$2',
    [f.actor.tenant, f.projectId, 'plane-42', JSON.stringify({ workitems, workspace_mode: 'sandbox_v1', plan_revision: 1, plan_confirmed_revision: 1, description: '实验复现基线' })],
  );
  const bindingId = `bind-${randomUUID()}`;
  await f.db.query(
    `INSERT INTO bindings(tenant_id,id,generation,member_id,project_id,workitem_id,work_revision,role,state,actor_id,correlation_id)
     VALUES($1,$2,1,$3,$4,'w-run',1,'member','active','test','test')`,
    [f.actor.tenant, bindingId, f.team.memberId, f.projectId],
  );
  await f.db.query(
    `INSERT INTO attempts(tenant_id,id,binding_id,binding_generation,epoch,authority_epoch,assigned_by_leader_epoch,phase,writable,actor_id,correlation_id)
     VALUES($1,$2,$3,1,1,'1',1,'running',true,'test','test')`,
    [f.actor.tenant, `att-${randomUUID()}`, bindingId],
  );
  // A finished attempt is not a live worker, and a released binding is not occupancy either.
  await f.db.query(
    `INSERT INTO attempts(tenant_id,id,binding_id,binding_generation,epoch,authority_epoch,assigned_by_leader_epoch,phase,writable,actor_id,correlation_id)
     VALUES($1,$2,$3,1,2,'1',2,'succeeded',false,'test','test')`,
    [f.actor.tenant, `att-${randomUUID()}`, bindingId],
  );
  const releasedBinding = `bind-${randomUUID()}`;
  await f.db.query(
    `INSERT INTO bindings(tenant_id,id,generation,member_id,project_id,workitem_id,work_revision,role,state,actor_id,correlation_id)
     VALUES($1,$2,1,$3,$4,'w-ready',1,'member','released','test','test')`,
    [f.actor.tenant, releasedBinding, f.team.memberId, f.projectId],
  );
  await f.db.query(
    `INSERT INTO attempts(tenant_id,id,binding_id,binding_generation,epoch,authority_epoch,assigned_by_leader_epoch,phase,writable,actor_id,correlation_id)
     VALUES($1,$2,$3,1,1,'1',1,'running',true,'test','test')`,
    [f.actor.tenant, `att-${randomUUID()}`, releasedBinding],
  );
  for (const [index, entry] of ([['report.md', 'verified'], ['figures.zip', 'verified'], ['draft.md', 'uploaded_unverified']] as const).entries()) {
    const intentId = `intent-${index}-${randomUUID()}`;
    await f.db.query(
      `INSERT INTO asset_intents(tenant_id,id,project_id,workitem_id,attempted_by,declared_name,declared_bytes,declared_sha256,state,expires_at)
       VALUES($1,$2,$3,'w-done','test',$4,12,$5,$6,clock_timestamp()+interval '1 day')`,
      [f.actor.tenant, intentId, f.projectId, entry[0], SHA, entry[1] === 'verified' ? 'verified' : 'pending'],
    );
    await f.db.query(
      `INSERT INTO asset_transfers(tenant_id,id,project_id,intent_id,object_ref,state,data,actor_id,correlation_id,verified_at)
       VALUES($1,$2,$3,$4,$6::jsonb,$5,'{}','test','test',clock_timestamp())`,
      [f.actor.tenant, `transfer-${index}-${randomUUID()}`, f.projectId, intentId, entry[1], JSON.stringify({ key: `assets/tenant/project/${intentId}/v1` })],
    );
  }
  await f.db.query(
    `INSERT INTO project_events(tenant_id,project_id,kind,data,actor_id,correlation_id)
     VALUES($1,$2,'plan_proposed',$3,'test','test')`,
    [f.actor.tenant, f.projectId, JSON.stringify({ title: '执行计划 v1' })],
  );
}

const liveRuntime = (runner?: SuperagentRunner): DecisionRuntime => ({
  db: f.db,
  submit: (actor, projectId, input, key) => f.service.submit(actor, projectId, input, key),
  repo: f.service.repo,
  rationaleEnhancer: undefined,
  superagent: runner ? { engine: 'pi', runner } : { engine: 'rules', fallbackReason: null },
});

async function userTurn(text: string): Promise<{ conversationId: string; messageId: string }> {
  const conversation = await createConversation(f.db, { tenant: f.actor.tenant, id: f.actor.id }, `conversation-${randomUUID()}`, '状态会话', randomUUID());
  const sent = await appendMessage(f.db, f.actor, conversation.conversation.id, { key: `message-${randomUUID()}`, clientMessageId: randomUUID(), text, projectRef: null });
  return { conversationId: conversation.conversation.id, messageId: sent.message_id };
}

async function superagentReply(conversationId: string): Promise<Record<string, unknown>> {
  return (await f.db.query("SELECT * FROM conversation_messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='superagent'", [f.actor.tenant, conversationId])).rows[0]!;
}

test('inspectProjectsStatus reports the live phase, workitem counts, workers and verified deliverables', async () => {
  await seedLiveProject();
  const [status, ...rest] = await inspectProjectsStatus(f.db, f.actor, { project_id: f.projectId });
  expect(rest).toEqual([]);
  expect(status).toMatchObject({
    project_id: f.projectId, plane_project_id: 'plane-42', name: 'Fixture project', phase: 'running', lifecycle: 'active',
    team_id: f.team.teamId, team_name: 'Fixture team',
    // 8 declared items, but `__leader_plan__`, cancelled and superseded ones are not business work.
    total_workitems: 5, done_workitems: 1, in_progress_workitems: 2, failed_workitems: 1, ready_workitems: 1,
    active_workers: 1, deliverables_count: 2,
  });
  expect(status!.leader_name).toEqual(expect.any(String));
  expect(status!.deliverables).toEqual(expect.arrayContaining(['report.md', 'figures.zip']));
  expect(status!.deliverables).not.toContain('draft.md');
  expect(status!.workitems.map(item => item.id)).toEqual(['w-done', 'w-run', 'w-review', 'w-failed', 'w-ready']);
  expect(status!.workitems.find(item => item.id === 'w-done')).toMatchObject({ state: 'done', accepted: true });
  expect(status!.recent_events[0]).toMatchObject({ kind: 'plan_proposed', summary: '提交执行计划：执行计划 v1' });

  // A fuzzy query is literal: `%` never becomes a wildcard, and ACL scoping still applies.
  expect((await inspectProjectsStatus(f.db, f.actor, { query: 'Fixture' })).map(item => item.project_id)).toEqual([f.projectId]);
  expect(await inspectProjectsStatus(f.db, f.actor, { query: '%' })).toEqual([]);
  expect(await inspectProjectsStatus(f.db, { ...f.actor, projects: [] })).toEqual([]);
});

test('a greeting answered with `project_ids: []` records no decision and attaches no unrelated project cards', async () => {
  await seedLiveProject();
  const turn = await userTurn('你好');
  // A capability question is answered in prose with an empty inquiry: it named no project, so it owns no cards.
  const runner: SuperagentRunner = {
    async decide() {
      return {
        proposal: null,
        assistantText: '你好！我是你的项目统筹助手，可以帮你立项、拆解任务、跟进执行，也可以随时汇报项目进展。',
        traces: [{ tool: 'answer_inquiry', call: 1, outcome: 'ok', reason: null }],
        degradeReason: null, inquiryAnswer: { project_ids: [] }, attempts: 1,
      };
    },
  };
  const result = await processConversationDecision(liveRuntime(runner), f.actor, turn);
  // Not a decision: no row, no card, just the greeting bubble.
  expect(result).toBeNull();
  expect(Number((await f.db.query('SELECT count(*)::int AS n FROM decisions WHERE tenant_id=$1 AND conversation_id=$2', [f.actor.tenant, turn.conversationId])).rows[0]?.n)).toBe(0);

  const reply = await superagentReply(turn.conversationId);
  expect(reply).toMatchObject({ status: 'complete', decision_id: null, project_ref: null });
  expect(String(reply.content)).toContain('你好');
  // The seeded project exists, but an empty inquiry must not drag it under the greeting bubble.
  const metadata = reply.metadata as { kind: string; project_cards?: unknown };
  expect(metadata.kind).toBe('status_inquiry');
  expect(metadata.project_cards).toBeUndefined();
});

test('a pure status inquiry through the Pi lane returns null and attaches live project cards', async () => {
  await seedLiveProject();
  const turn = await userTurn('当前正在跑的项目状态怎么样？');
  const seen: { steps: string[]; thinking: string[] } = { steps: [], thinking: [] };
  const runner: SuperagentRunner = {
    async decide(ctx, hooks) {
      hooks?.onThinkingDelta?.('用户想了解项目实时状态，');
      hooks?.onThinkingDelta?.('先查最新进度再回答。');
      const items = await ctx.inspectProjectStatus!({});
      hooks?.onToolStart?.({ toolCallId: 'call-status', tool: 'get_project_status', label: '查询项目实时进度', summary: '全部进行中的项目' });
      hooks?.onToolEnd?.({ toolCallId: 'call-status', tool: 'get_project_status', label: '查询项目实时进度', outcome: 'ok', durationMs: 7, summary: `${items.length} 个项目` });
      seen.steps.push('get_project_status');
      seen.thinking.push('查完');
      return {
        proposal: null, assistantText: '项目「Fixture project」正在执行中，进度 1/5，已有 2 份产物。',
        traces: [{ tool: 'get_project_status', call: 1, outcome: 'ok', reason: null }, { tool: 'answer_inquiry', call: 1, outcome: 'ok', reason: null }],
        degradeReason: null, inquiryAnswer: { project_ids: items.map(item => item.project_id) }, attempts: 1,
      };
    },
  };
  const result = await processConversationDecision(liveRuntime(runner), f.actor, turn);
  // A read-only answer is not a decision: null, and no noisy DecisionRecord is written.
  expect(result).toBeNull();
  expect(seen.steps).toEqual(['get_project_status']);
  expect(Number((await f.db.query('SELECT count(*)::int AS n FROM decisions WHERE tenant_id=$1 AND conversation_id=$2', [f.actor.tenant, turn.conversationId])).rows[0]?.n)).toBe(0);

  const reply = await superagentReply(turn.conversationId);
  expect(reply).toMatchObject({ status: 'complete', decision_id: null });
  expect(String(reply.content)).toBe('项目「Fixture project」正在执行中，进度 1/5，已有 2 份产物。');
  const metadata = reply.metadata as {
    kind: string; thinking_summary: string; process_steps: { tool: string; label: string; outcome: string; duration_ms: number; summary: string }[];
    project_cards: { project_id: string; plane_project_id: string | null; phase: string; total_workitems: number; done_workitems: number; in_progress_workitems: number; failed_workitems: number; active_workers: number; deliverables_count: number; team_name: string; leader_name: string }[];
  };
  expect(metadata.kind).toBe('status_inquiry');
  expect(metadata.thinking_summary).toContain('用户想了解项目实时状态');
  expect(metadata.process_steps).toEqual([{ id: 'call-status', tool: 'get_project_status', label: '查询项目实时进度', outcome: 'ok', duration_ms: 7, summary: '1 个项目' }]);
  expect(metadata.project_cards).toHaveLength(1);
  expect(metadata.project_cards[0]).toMatchObject({
    project_id: f.projectId, plane_project_id: 'plane-42', phase: 'running', team_name: 'Fixture team',
    total_workitems: 5, done_workitems: 1, in_progress_workitems: 2, failed_workitems: 1, active_workers: 1, deliverables_count: 2,
  });
  expect(metadata.project_cards[0]!.leader_name).toEqual(expect.any(String));
});

test('the rules engine answers a pure status inquiry with live cards instead of recording a decision', async () => {
  await seedLiveProject();
  const turn = await userTurn('当前正在跑的项目状态怎么样？');
  expect(isPureStatusInquiry('当前正在跑的项目状态怎么样？')).toBe(true);
  const result = await processConversationDecision(liveRuntime(), f.actor, turn);
  expect(result).toBeNull();
  expect(Number((await f.db.query('SELECT count(*)::int AS n FROM decisions WHERE tenant_id=$1 AND conversation_id=$2', [f.actor.tenant, turn.conversationId])).rows[0]?.n)).toBe(0);
  const reply = await superagentReply(turn.conversationId);
  const content = String(reply.content);
  expect(content).toContain('我看了下现在的项目情况');
  expect(content).toContain('Fixture project');
  expect(content).toContain('进度 1/5');
  const metadata = reply.metadata as { kind: string; project_cards: { project_id: string; phase: string; total_workitems: number; done_workitems: number; active_workers: number; deliverables_count: number; team_name: string }[]; process_steps?: unknown; thinking_summary?: unknown };
  expect(metadata.kind).toBe('status_inquiry');
  expect(metadata.project_cards).toHaveLength(1);
  expect(metadata.project_cards[0]).toMatchObject({ project_id: f.projectId, phase: 'running', total_workitems: 5, done_workitems: 1, active_workers: 1, deliverables_count: 2, team_name: 'Fixture team' });
  // The rules engine never produced reasoning or tool steps, so neither key is invented.
  expect(metadata.process_steps).toBeUndefined();
  expect(metadata.thinking_summary).toBeUndefined();
});

test('a continuation request is never mistaken for a pure status inquiry', async () => {
  await seedLiveProject();
  expect(isPureStatusInquiry('继续上次那个项目，补充对照组')).toBe(false);
  expect(isPureStatusInquiry('补充对照组')).toBe(false);
  const turn = await userTurn('继续上次那个项目，补充对照组');
  const result = await processConversationDecision(liveRuntime(), f.actor, turn);
  // The decision lane still runs: attach_to_existing is proposed and a decision row is recorded.
  expect(result).not.toBeNull();
  expect(result).toMatchObject({ decision: 'attach_to_existing', project_id: f.projectId, status: 'proposed', requires_user_confirm: true });
  expect(Number((await f.db.query('SELECT count(*)::int AS n FROM decisions WHERE tenant_id=$1 AND conversation_id=$2', [f.actor.tenant, turn.conversationId])).rows[0]?.n)).toBe(1);
  const reply = await superagentReply(turn.conversationId);
  const metadata = reply.metadata as { kind?: string; project_cards?: { project_id: string }[]; process_steps?: unknown; thinking_summary?: unknown };
  expect(metadata.kind).toBeUndefined();
  expect(metadata.project_cards?.map(card => card.project_id)).toEqual([f.projectId]);
  expect(metadata.process_steps).toBeUndefined();
  expect(metadata.thinking_summary).toBeUndefined();
});

test('status inquiry surfaces Plane sync conflict honestly and getConversation hydrates cards once synced', async () => {
  await seedLiveProject();
  // Reset plane_project_id to NULL to simulate a project whose Plane creation hit a 409 name conflict.
  await f.db.query('UPDATE project_projections SET plane_project_id=NULL WHERE tenant_id=$1 AND id=$2', [f.actor.tenant, f.projectId]);
  const turn = await userTurn('项目进度怎么样？为什么左侧看不到？');
  const runtime: DecisionRuntime = {
    ...liveRuntime(),
    planeViewStatus: async () => ({
      status: 'conflict',
      reason: 'plane_project_name_conflict',
      pending: 3,
      plane_project_id: null,
    }),
  };
  const result = await processConversationDecision(runtime, f.actor, turn);
  expect(result).toBeNull();
  const reply = await superagentReply(turn.conversationId);
  expect(String(reply.content)).toContain('尚未同步到 Plane 左侧项目目录');
  expect(String(reply.content)).toContain('Plane 中已存在同名项目');
  const metadata = reply.metadata as { project_cards: { project_id: string; plane_project_id: string | null; plane_sync?: { status: string; reason: string | null; pending: number } }[] };
  expect(metadata.project_cards[0]).toMatchObject({
    project_id: f.projectId,
    plane_project_id: null,
    plane_sync: { status: 'conflict', reason: 'plane_project_name_conflict', pending: 3 },
  });

  // Once Plane sync later finishes and stamps plane_project_id, reading the conversation hydrates the old card.
  await f.db.query('UPDATE project_projections SET plane_project_id=$3 WHERE tenant_id=$1 AND id=$2', [f.actor.tenant, f.projectId, 'plane-recovered-99']);
  const { getConversation } = await import('./conversations.js');
  const conv = await getConversation(f.db, { tenant: f.actor.tenant, id: f.actor.id }, turn.conversationId, 20, null);
  const assistantMsg = conv.messages.items.find(m => m.role === 'superagent');
  const hydratedCards = (assistantMsg?.metadata?.project_cards ?? []) as { project_id: string; plane_project_id: string | null; plane_sync?: { status: string; reason: string | null; pending: number } }[];
  expect(hydratedCards[0]).toMatchObject({
    project_id: f.projectId,
    plane_project_id: 'plane-recovered-99',
    plane_sync: { status: 'synced', reason: null, pending: 0 },
  });
});

