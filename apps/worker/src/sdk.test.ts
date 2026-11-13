import { expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Type } from 'typebox';
import { type AgentSession, type AgentSessionEvent, type ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ContextManifest } from '@harness/contracts';
import { DEFAULT_EXTENSION_REGISTRY, ExtensionRegistry, roleResourceLoader } from '@harness/role-extensions';
import { createHarnessFixture, fixtureWork } from '../../harness/src/testing.js';
import { buildRoleHost } from './role-host.js';
import { workerIdentity } from './role-identity.js';
import { PiSdkAdapter, resolveEffectiveModelAndThinking, type RoleModelRouting, type SessionFactory } from './sdk.js';
import { digest } from '@harness/domain';

test('TA-15 Pi SDK 1.4 explicit factory boundary suppresses discovery and subscribes before prompt without real inference',async()=>{
 const f=await createHarnessFixture(),root=resolve('.data/test-sdk');
 try {
  await f.plan([fixtureWork]);await f.assigned();const lease=await f.lease(),manifest=lease.manifest;
  const host=buildRoleHost(manifest);
  const routed=await roleResourceLoader({identity:workerIdentity(manifest,host.role),registry:DEFAULT_EXTENSION_REGISTRY,cwd:root,agentDir:resolve(root,'agent'),systemPrompt:host.systemPrompt});
  const loader=routed.loader;
  expect(loader.getAgentsFiles().agentsFiles).toEqual([]);expect(loader.getSkills().skills).toEqual([]);expect(loader.getExtensions().extensions).toEqual([]);expect(routed.extensions).toEqual([]);
  const prompt=loader.getSystemPrompt() as string;expect(prompt).toBe(host.systemPrompt);expect(prompt.startsWith('# 你的角色')).toBe(true);expect(prompt).toContain('# 规则');expect(prompt).toContain('# 项目');expect(prompt).toContain('# 当前工作项');expect(prompt).toContain(manifest.workitem.title);expect(prompt).not.toContain('reconciled_effects_highwater');expect(prompt).not.toContain('"action_slots"');
  let subscribed=false,bound=false,disposed=false;let listener:(e:AgentSessionEvent)=>void=()=>{};
  const model={id:manifest.model.id,provider:manifest.model.provider};
  const runtime={getModel:()=>model} as unknown as ModelRuntime;
  const factory:SessionFactory=async options=>{
   expect(options.modelRuntime).toBe(runtime);expect(options.cwd?.startsWith(root+'/')).toBe(true);expect(options.agentDir?.startsWith(root+'/')).toBe(true);expect(options.tools).toEqual(['propose_operation']);expect(options.customTools).toHaveLength(1);
   expect(options.resourceLoader?.getAgentsFiles()).toEqual({agentsFiles:[]});expect(options.resourceLoader?.getExtensions().extensions).toEqual([]);expect(options.settingsManager?.getCacheWarmingMode()).toBe('off');
   const fake={model,isIdle:true,subscribe(callback:(e:AgentSessionEvent)=>void){subscribed=true;listener=callback;return ()=>{subscribed=false;};},async bindExtensions(){bound=true;},async prompt(){expect(subscribed&&bound).toBe(true);listener({type:'agent_settled',aborted:false});},async abort(){},async waitForIdle(){},dispose(){disposed=true;}};
   return {session:fake as unknown as AgentSession};
  };
  const events:unknown[]=[];const engine=new PiSdkAdapter(root,async()=>runtime,factory);
  const result=await engine.run({manifest,restore:null,signal:new AbortController().signal,emit:e=>events.push(e),propose:async()=>({disposition:'confirmed',receipt:{}})});
  expect(result.aborted).toBe(false);expect(result.tree.header.type).toBe('session');const settledEvent=events.find(e=>(e as {kind:string}).kind==='agent_settled') as {payload:Record<string,unknown>};expect(settledEvent.payload).toMatchObject({aborted:false,stop_reason:'stop',role:'workitem_execution',tools:['propose_operation']});expect(disposed).toBe(true);expect(subscribed).toBe(false);expect(digest(manifest)).toBe(lease.manifest_digest);
 } finally {await f.close();await rm(root,{recursive:true,force:true});}
});
test('a role registry reaches the session loader while the host allowlist stays authoritative',async()=>{
 const f=await createHarnessFixture(),root=resolve('.data/test-sdk-role-registry');
 try{
  await f.plan([fixtureWork]);await f.assigned();const {manifest}=await f.lease();
  const model={...manifest.model},runtime={getModel:()=>model} as unknown as ModelRuntime;
  const registry=new ExtensionRegistry([{name:'worker-probe',version:'1',roles:['workitem_execution'],build:identity=>pi=>{
   pi.registerTool({name:'worker_probe',label:'worker probe',description:'routed probe',parameters:Type.Object({},{additionalProperties:false}),execute:async()=>({content:[{type:'text',text:identity.instance_id}],details:{}})});
  }}]);
  let seen:null|{extensions:string[];tools:readonly string[];registered:boolean;identity:string}=null;
  let listener:(e:AgentSessionEvent)=>void=()=>{};
  const factory:SessionFactory=async options=>{
   const loaded=options.resourceLoader?.getExtensions().extensions??[];
   const extension=loaded[0];
   const probe=extension?.tools.get('worker_probe');
   seen={extensions:loaded.map(e=>e.path),tools:options.tools??[],registered:probe!==undefined,identity:String(manifest.member_id)};
   const fake={model,isIdle:true,subscribe(callback:(e:AgentSessionEvent)=>void){listener=callback;return ()=>{};},async bindExtensions(){},async prompt(){listener({type:'agent_settled',aborted:false});},async abort(){},async waitForIdle(){},dispose(){}};
   return {session:fake as unknown as AgentSession};
  };
  const result=await new PiSdkAdapter(root,async()=>runtime,factory,120000,registry).run({manifest,restore:null,signal:new AbortController().signal,emit:()=>{},propose:async()=>({disposition:'confirmed',receipt:{}})});
  expect(result.stopReason).toBe('stop');
  expect(seen).not.toBeNull();const captured=seen as unknown as {extensions:string[];tools:readonly string[];registered:boolean;identity:string};
  expect(captured.extensions).toEqual(['<inline:worker-probe>']);expect(captured.registered).toBe(true);
  // 扩展工具已注册，但不在宿主白名单里：模型看不到、也调用不到。
  expect(captured.tools).toEqual(['propose_operation']);
 }finally{await f.close();await rm(root,{recursive:true,force:true});}
});
test.each(['fallback notice','different model'])('Pi SDK rejects %s and disposes the session',async reason=>{
 const f=await createHarnessFixture(),root=resolve('.data/test-sdk-fallback');
 try{
  await f.plan([fixtureWork]);await f.assigned();const {manifest}=await f.lease();let disposed=false;
  const model={...manifest.model},runtime={getModel:()=>model} as unknown as ModelRuntime;
  const factory:SessionFactory=async()=>({session:{model:reason==='different model'?{...model,id:'other'}:model,dispose(){disposed=true;},abort:async()=>{}} as unknown as AgentSession,...(reason==='fallback notice'?{modelFallbackMessage:'fallback'}:{})});
  await expect(new PiSdkAdapter(root,async()=>runtime,factory).run({manifest,restore:null,signal:new AbortController().signal,emit:()=>{},propose:async()=>({disposition:'confirmed',receipt:{}})})).rejects.toThrow('model_fallback_rejected');
  expect(disposed).toBe(true);
 }finally{await f.close();await rm(root,{recursive:true,force:true});}
});
/**
 * 输出截断（stop_reason='length'）不再是致命错误：reasoning 与答案共享 max_tokens，
 * 顶满上限的回复通常一个工具调用都没有。宿主补一次有界续跑，逼模型把已想好的内容落盘。
 */
test('a truncated response gets one bounded continuation instead of failing the attempt',async()=>{
 const f=await createHarnessFixture(),root=resolve('.data/test-sdk-length');
 try {
  await f.plan([fixtureWork]);await f.assigned();const {manifest}=await f.lease();
  const model={...manifest.model},runtime={getModel:()=>model} as unknown as ModelRuntime;
  let listener:(e:AgentSessionEvent)=>void=()=>{},prompts=0;
  const factory:SessionFactory=async()=>{
   const fake={model,isIdle:true,subscribe(callback:(e:AgentSessionEvent)=>void){listener=callback;return ()=>{};},async bindExtensions(){},
    async prompt(){
     prompts+=1;
     // 第一次：thinking 吃满输出预算，finish_reason=length，没有工具调用
     // 第二次（续跑）：正常收尾
     listener({type:'message_end',message:{role:'assistant',stopReason:prompts===1?'length':'toolUse',content:[]}} as unknown as AgentSessionEvent);
     listener({type:'agent_settled',aborted:false} as unknown as AgentSessionEvent);
    },async abort(){},async waitForIdle(){},dispose(){}};
   return {session:fake as unknown as AgentSession};
  };
  const events:{kind:string;payload?:Record<string,unknown>}[]=[];
  const result=await new PiSdkAdapter(root,async()=>runtime,factory).run({manifest,restore:null,signal:new AbortController().signal,emit:e=>events.push(e as {kind:string}),propose:async()=>({disposition:'confirmed',receipt:{}})});
  expect(prompts).toBe(2);
  expect(events.filter(e=>e.kind==='agent.length_continuation')).toHaveLength(1);
  expect(result.stopReason).toBe('stop');
  const contract=events.find(e=>e.kind==='role_contract_unmet');
  expect((contract?.payload as {reason_code?:string}|undefined)?.reason_code).not.toBe('output_truncated');
 } finally {await f.close();await rm(root,{recursive:true,force:true});}
});

test('submit_deliverable enforces sandbox verify_command shift-left gate and supports >=2 failure escape hatch',async()=>{
 const { writeFile, mkdir } = await import('node:fs/promises');
 const { ProjectWorkspaceVfs } = await import('@harness/adapters');
 const f=await createHarnessFixture(),root=resolve('.data/test-sdk-verify-cmd');
 try {
  const vfs=new ProjectWorkspaceVfs(root);
  await vfs.ensureProjectInitialized({tenantId:f.actor.tenant,projectId:f.projectId,projectName:'Verify Gate'});
  const workWithVerify={
   ...fixtureWork,
   actions:[],
   meta:{
    contract_refs:['shared/schema.json'],
    verify_command:'node -e "const fs=require(\'fs\'); const d=JSON.parse(fs.readFileSync(\'out.json\',\'utf8\')); if(d.tier!==\'A\') process.exit(2);"',
   },
  };
  await f.plan([workWithVerify]);await f.assigned();const {manifest}=await f.lease();
  const sandboxManifest={...manifest,workspace_mode:'sandbox_v1' as const,project_context:{team_playbook:'统一遵守 shared/schema.json'}};
  const model={...manifest.model},runtime={getModel:()=>model} as unknown as ModelRuntime;

  let listener:(e:AgentSessionEvent)=>void=()=>{};
  const factory:SessionFactory=async options=>{
   const sysPrompt=options.resourceLoader?.getSystemPrompt() as string;
   expect(sysPrompt).toContain('优先级：当前项目活契约 > 团队通用公约 > 个人 SKILL.md');
   expect(sysPrompt).toContain('shared/schema.json');
   expect(sysPrompt).toContain('统一遵守 shared/schema.json');

   const submitTool=options.customTools?.find(t=>t.name==='submit_deliverable')!;
   const cwd=options.cwd!;
   const fake={
    model,isIdle:true,
    subscribe(cb:(e:AgentSessionEvent)=>void){listener=cb;return()=>{};},
    async bindExtensions(){},
    async prompt(){
     await mkdir(cwd,{recursive:true});
     // 1. Write dialect output (`tier: "L1"`) -> verify_command fails and blocks submission!
     await writeFile(resolve(cwd,'out.json'),JSON.stringify({tier:'L1'}),'utf8');
     const r1=await submitTool.execute('c1',{files:['out.json'],summary:'first try'} as never,undefined,undefined,{} as never);
     expect(r1.details).toMatchObject({ok:false,status:'contract_verification_failed',exit_code:2,failures:1});

     // 2. Fix output to match project contract (`tier: "A"`) -> verify_command passes!
     await writeFile(resolve(cwd,'out.json'),JSON.stringify({tier:'A'}),'utf8');
     const r2=await submitTool.execute('c2',{files:['out.json'],summary:'fixed to contract'} as never,undefined,undefined,{} as never);
     expect(r2.details).toMatchObject({ok:true});
     listener({type:'agent_settled',aborted:false});
    },
    async abort(){},async waitForIdle(){},dispose(){},
   };
   return {session:fake as unknown as AgentSession};
  };

  const events:{kind:string;payload?:Record<string,unknown>}[]=[];
  const res=await new PiSdkAdapter(root,async()=>runtime,factory,120000,DEFAULT_EXTENSION_REGISTRY,vfs).run({
   manifest:sandboxManifest,restore:null,signal:new AbortController().signal,emit:e=>events.push(e),propose:async()=>({disposition:'confirmed',receipt:{}}),
  });
  expect(res.stopReason).toBe('stop');
  expect(res.evidence.some(e=>e.startsWith('deliverable:'))).toBe(true);
  const submitted=events.find(e=>e.kind==='deliverable.submitted');
  expect(submitted?.payload).toMatchObject({verification:expect.objectContaining({exit_code:0})});
 } finally {await f.close();await rm(root,{recursive:true,force:true});}
});

/**
 * Leader lane manifest: `workspace_sandbox: '1'` unlocks the sandbox Leader tool matrix, which is what
 * gives the model `reply_user` — the tool whose `message` argument is streamed character by character.
 */
function leaderManifest(attemptId: string): ContextManifest {
  return {
    schema_version: 1, id: `manifest-${attemptId}`, tenant_id: 'tenant', project_id: 'project', member_id: 'leader-1',
    binding_id: 'binding-leader-1', binding_generation: 1, attempt_id: attemptId,
    role: 'leader',
    workitem: { id: '__leader_plan__', title: 'Leader 规划', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false, actions: [] },
    authority_epoch: 'auth-1', leader_epoch: 1, attempt_epoch: 1, plan_digest: 'sha256:111', work_revision: 1,
    memory_ref: null, pi_version: '1.4.0', extension_versions: { controlled_tools: '1', workspace_sandbox: '1' },
    model: { provider: 'fixture', id: 'fixture-model' }, tools: [], action_slots: [],
    policy_version: 1, global_epoch: 1, project_epoch: 1, mailbox_inputs: [], reconciled_effects_highwater: '0',
    role_intent: 'leader_decision',
  };
}

type StreamEvent = { kind: string; payload?: Record<string, unknown> };

/** Runs one Leader turn whose fake session replays the given `message_update` frames before settling. */
async function runLeaderTurn(root: string, attemptId: string, pump: (emit: (event: unknown) => void) => Promise<void>, options: { replyMessage?: string } = {}): Promise<{ events: StreamEvent[]; result: Awaited<ReturnType<PiSdkAdapter['run']>> }> {
  const manifest = leaderManifest(attemptId);
  const model = { ...manifest.model }, runtime = { getModel: () => model } as unknown as ModelRuntime;
  let listener: (event: AgentSessionEvent) => void = () => {};
  const factory: SessionFactory = async sessionOptions => {
    const replyTool = sessionOptions.customTools?.find(tool => tool.name === 'reply_user');
    // The sandbox Leader matrix is what exposes `reply_user` to the model in the first place.
    expect(sessionOptions.tools).toContain('reply_user');
    expect(replyTool).toBeDefined();
    const fake = {
      model, isIdle: true,
      subscribe(callback: (event: AgentSessionEvent) => void) { listener = callback; return () => {}; },
      async bindExtensions() {},
      async prompt() {
        const emit = (event: unknown): void => listener(event as AgentSessionEvent);
        await pump(emit);
        if (options.replyMessage !== undefined) {
          await replyTool!.execute('call-reply', { mode: 'discussion', message: options.replyMessage } as never, undefined, undefined, {} as never);
        }
        emit({ type: 'agent_settled', aborted: false });
      },
      async abort() {}, async waitForIdle() {}, dispose() {},
    };
    return { session: fake as unknown as AgentSession };
  };
  const events: StreamEvent[] = [];
  const result = await new PiSdkAdapter(root, async () => runtime, factory).run({
    manifest, restore: null, signal: new AbortController().signal, emit: event => events.push(event as StreamEvent), propose: async () => ({ disposition: 'confirmed', receipt: {} }),
  });
  return { events, result };
}

test('reply_user 的参数增量实时转成 assistant.text_delta，toolcall_end 不再重复推送',async()=>{
 const root=resolve('.data/test-sdk-reply-user-stream');
 try{
  const messages=['你好','你好，项目','你好，项目正在推进中。'];
  const {events,result}=await runLeaderTurn(root,`att-${randomUUID()}`,async emit=>{
   for(const message of messages){
    // `partial.content[idx].arguments.message` grows monotonically while the model writes the reply.
    emit({type:'message_update',assistantMessageEvent:{type:'toolcall_delta',contentIndex:0,delta:'…',partial:{content:[{type:'toolCall',name:'reply_user',arguments:{message}}]}}});
   }
   // The final block arrives again on `toolcall_end`: it must not repeat the characters already sent.
   emit({type:'message_update',assistantMessageEvent:{type:'toolcall_end',contentIndex:0,toolCall:{type:'toolCall',name:'reply_user',arguments:{message:messages.at(-1)}}}});
  },{replyMessage:messages.at(-1)!});
  const deltas=events.filter(event=>event.kind==='assistant.text_delta');
  expect(deltas.map(event=>String(event.payload?.delta))).toEqual(['你好','，项目','正在推进中。']);
  expect(deltas.every(event=>event.payload?.source==='reply_user')).toBe(true);
  // Zero duplication: the whole reply is streamed exactly once, and only one leader reply is recorded.
  expect(deltas.map(event=>String(event.payload?.delta)).join('')).toBe('你好，项目正在推进中。');
  expect(events.filter(event=>event.kind==='leader.replied')).toHaveLength(1);
  expect(result.stopReason).toBe('stop');
 }finally{await rm(root,{recursive:true,force:true});}
});

test('reply_user 定稿后的收尾正文会打上 post_reply_wrapup，不会覆盖用户答复',async()=>{
 const root=resolve('.data/test-sdk-post-reply-wrapup');
 try{
  const reply='已收到，按你的要求停止推进。';
  const wrapup=['本轮不再改动计划，','保持现有分工与进度。'];
  const {events,result}=await runLeaderTurn(root,`att-${randomUUID()}`,async emit=>{
   emit({type:'message_update',assistantMessageEvent:{type:'toolcall_delta',contentIndex:0,delta:'…',partial:{content:[{type:'toolCall',name:'reply_user',arguments:{message:reply}}]}}});
   // `toolcall_end` 是 reply_user 正文定稿的时刻：从这一刻开始，正文只能是模型自己的收尾语。
   emit({type:'message_update',assistantMessageEvent:{type:'toolcall_end',contentIndex:0,toolCall:{type:'toolCall',name:'reply_user',arguments:{message:reply}}}});
   for(const delta of wrapup) emit({type:'message_update',assistantMessageEvent:{type:'text_delta',delta}});
  },{replyMessage:reply});
  const deltas=events.filter(event=>event.kind==='assistant.text_delta');
  // 用户可见答复只来自 reply_user。
  expect(deltas.filter(event=>event.payload?.source==='reply_user').map(event=>String(event.payload?.delta))).toEqual([reply]);
  // 收尾正文带独立 source，宿主/UI 据此不把它当成用户可见答案。
  expect(deltas.filter(event=>event.payload?.source==='post_reply_wrapup').map(event=>String(event.payload?.delta))).toEqual(wrapup);
  // 没有任何一个 text_delta 是“无标记”的：否则收尾语会被当成正文覆盖掉真正的答复。
  expect(deltas.filter(event=>event.payload?.source===undefined)).toEqual([]);
  expect(deltas).toHaveLength(1+wrapup.length);
  expect(events.filter(event=>event.kind==='leader.replied')).toHaveLength(1);
  expect(result.stopReason).toBe('stop');
 }finally{await rm(root,{recursive:true,force:true});}
});

test('非 reply_user 工具的参数增量不会产生 assistant.text_delta',async()=>{
 const root=resolve('.data/test-sdk-non-reply-tools');
 try{
  const {events,result}=await runLeaderTurn(root,`att-${randomUUID()}`,async emit=>{
   // `read` / `propose_plan` also carry arguments, but only `reply_user.message` is user-facing prose.
   emit({type:'message_update',assistantMessageEvent:{type:'toolcall_delta',contentIndex:0,delta:'{"path":"PROJECT_BRIEF.md"}',partial:{content:[{type:'toolCall',name:'read',arguments:{path:'PROJECT_BRIEF.md',message:'不该被流式的说明'}}]}}});
   emit({type:'message_update',assistantMessageEvent:{type:'toolcall_end',contentIndex:0,toolCall:{type:'toolCall',name:'read',arguments:{path:'PROJECT_BRIEF.md',message:'不该被流式的说明'}}}});
   emit({type:'message_update',assistantMessageEvent:{type:'toolcall_delta',contentIndex:1,delta:'{"rationale":"…"}',partial:{content:[{type:'toolCall',name:'read',arguments:{}},{type:'toolCall',name:'propose_plan',arguments:{rationale:'规划说明',message:'同样不该流式'}}]}}});
   emit({type:'message_update',assistantMessageEvent:{type:'toolcall_end',contentIndex:1,toolCall:{type:'toolCall',name:'propose_plan',arguments:{rationale:'规划说明',message:'同样不该流式'}}}});
  },{replyMessage:'我已读过简报。'});
  expect(events.filter(event=>event.kind==='assistant.text_delta')).toEqual([]);
  // The turn still settles through `reply_user`, proving the assertion above is not vacuous.
  expect(events.filter(event=>event.kind==='leader.replied')).toHaveLength(1);
  expect(result.stopReason).toBe('stop');
 }finally{await rm(root,{recursive:true,force:true});}
});

test('resolveEffectiveModelAndThinking routes leader/dream and final-delivery editor to configured specialist models while keeping regular workers on default model', () => {
 const baseManifest = {
  pi_version: '1.4.0',
  tenant_id: 'demo',
  project_id: 'p1',
  attempt_id: 'att-1',
  member_id: 'm1',
  plan_digest: 'sha256:abc',
  work_revision: 1,
  policy_version: 1,
  global_epoch: 0,
  project_epoch: 0,
  model: { provider: 'litellm', id: 'deepseek-v4.1-flash' },
  workitem: { id: 'w1', title: '调研分支', revision: 1, state: 'in_progress', dependencies: [], evidence: [], accepted: false },
  mailbox_inputs: [],
 } as unknown as ContextManifest;

 const routing: RoleModelRouting = {
  leader: { provider: 'litellm', id: 'kimi-k3.1-pro' },
  editor: { provider: 'litellm', id: 'kimi-k3.1-pro' },
  leaderThinkingLevel: 'max',
  editorThinkingLevel: 'max',
 };
 const env = { PI_DEFAULT_THINKING_LEVEL: 'max' };

 // Regular research worker stays on deepseek-v4.1-flash
 expect(resolveEffectiveModelAndThinking(baseManifest, 'workitem_execution', routing, env)).toEqual({
  modelRef: { provider: 'litellm', id: 'deepseek-v4.1-flash' },
  thinkingLevel: 'max',
  routeSource: 'default_manifest',
 });

 // Worker reflection stays on deepseek-v4.1-flash
 expect(resolveEffectiveModelAndThinking(baseManifest, 'worker_reflection', routing, env)).toEqual({
  modelRef: { provider: 'litellm', id: 'deepseek-v4.1-flash' },
  thinkingLevel: 'max',
  routeSource: 'default_manifest',
 });

 // Leader planning, leader delivery, and team dream route to kimi-k3.1-pro
 for (const role of ['leader_decision', 'leader_delivery', 'team_dream'] as const) {
  expect(resolveEffectiveModelAndThinking(baseManifest, role, routing, env)).toEqual({
   modelRef: { provider: 'litellm', id: 'kimi-k3.1-pro' },
   thinkingLevel: 'max',
   routeSource: 'leader_route',
  });
 }

 // Final-delivery workitem routes to editor model (kimi-k3.1-pro)
 const finalManifest = {
  ...baseManifest,
  workitem: { ...baseManifest.workitem, meta: { is_final_delivery: true } },
 } as unknown as ContextManifest;
 expect(resolveEffectiveModelAndThinking(finalManifest, 'workitem_execution', routing, env)).toEqual({
  modelRef: { provider: 'litellm', id: 'kimi-k3.1-pro' },
  thinkingLevel: 'max',
  routeSource: 'editor_route',
 });

 // Explicit persona runner_config overrides route
 const personaManifest = {
  ...finalManifest,
  persona_snapshot: {
   display_name: '定制专才',
   bio: '',
   is_blank_slate: false,
   specialty_tags: [],
   bounded_memory: '',
   skills_catalog: [],
   runner_config: { model_provider: 'litellm', model_id: 'deepseek-v4.1-flash', thinking_level: 'high' as const },
  },
 } as unknown as ContextManifest;
 expect(resolveEffectiveModelAndThinking(personaManifest, 'workitem_execution', routing, env)).toEqual({
  modelRef: { provider: 'litellm', id: 'deepseek-v4.1-flash' },
  thinkingLevel: 'high',
  routeSource: 'persona_override',
 });
});

test('sandbox workitem_execution gets one in-session reminder when stopping without submit_deliverable', async () => {
 const f = await createHarnessFixture();
 const root = resolve(`.data/test-sdk-deliv-cont-${randomUUID()}`);
 try {
  await f.plan([fixtureWork]);
  await f.assigned();
  const { manifest: baseManifest } = await f.lease();
  const manifest: ContextManifest = {
   ...baseManifest,
   workspace_mode: 'sandbox_v1',
   role_intent: 'workitem_execution',
   action_slots: [],
  };
  const model = { ...manifest.model };
  const runtime = { getModel: () => model } as unknown as ModelRuntime;
  let listener: (e: AgentSessionEvent) => void = () => {};
  let prompts = 0;
  let submitTool: { execute: (id: string, args: Record<string, unknown>) => Promise<unknown> } | undefined;

  const factory: SessionFactory = async options => {
   submitTool = options.customTools?.find(t => t.name === 'submit_deliverable') as typeof submitTool;
   const fake = {
    model,
    isIdle: true,
    subscribe(callback: (e: AgentSessionEvent) => void) {
     listener = callback;
     return () => {};
    },
    async bindExtensions() {},
    async prompt(text: string) {
     prompts += 1;
     if (prompts === 1) {
      // Turn 1: worker forgets to call submit_deliverable and stops cleanly
      listener({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done!' }] } } as AgentSessionEvent);
      listener({ type: 'agent_settled', aborted: false } as AgentSessionEvent);
     } else {
      // Turn 2 (in-session reminder): worker calls submit_deliverable!
      expect(text).toContain('submit_deliverable');
      const { writeFile } = await import('node:fs/promises');
      await writeFile(resolve(options.cwd!, 'report.md'), '# Analysis\n\nComplete work output.\n', 'utf8');
      await submitTool!.execute('tc-sub-1', { files: ['report.md'], summary: 'Submitted after reminder' });
      listener({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Submitted.' }] } } as AgentSessionEvent);
      listener({ type: 'agent_settled', aborted: false } as AgentSessionEvent);
     }
    },
    async abort() {},
    async waitForIdle() {},
    dispose() {},
   };
   return { session: fake as unknown as AgentSession };
  };

  const events: { kind: string; payload: Record<string, unknown> }[] = [];
  const result = await new PiSdkAdapter(root, async () => runtime, factory).run({
   manifest,
   restore: null,
   signal: new AbortController().signal,
   emit: e => events.push(e),
   propose: async () => ({ disposition: 'confirmed', receipt: {} }),
  });

  expect(prompts).toBe(2);
  expect(result.stopReason).toBe('stop');
  expect(result.evidence.some(e => e.startsWith('deliverable:'))).toBe(true);
  expect(events.some(e => e.kind === 'agent.deliverable_continuation')).toBe(true);
  expect(events.some(e => e.kind === 'role_contract_unmet')).toBe(false);
 } finally {
  await f.close();
  await rm(root, { recursive: true, force: true });
 }
});

test('P1 fix: thinking-only / empty stop retries independently without consuming deliverable_continuation budget', async () => {
 const f = await createHarnessFixture();
 const root = resolve('.data/test-sdk-empty-stop-decoupled');
 try {
  await f.plan([{ ...fixtureWork, actions: [] }]);
  await f.assigned();
  const lease = await f.lease();
  const manifest = {
   ...lease.manifest,
   workspace_mode: 'sandbox_v1' as const,
   role_intent: 'workitem_execution' as const,
   extension_versions: { controlled_tools: '1', workspace_sandbox: '1' },
  };
  let listener: (e: AgentSessionEvent) => void = () => {};
  let prompts = 0;
  let submitTool: { execute: (id: string, args: unknown) => Promise<unknown> } | undefined;
  let workspaceDir = '';
  const model = { id: manifest.model.id, provider: manifest.model.provider };
  const runtime = { getModel: () => model } as unknown as ModelRuntime;
  const factory: SessionFactory = async options => {
   workspaceDir = options.cwd ?? '';
   submitTool = options.customTools?.find(t => t.name === 'submit_deliverable') as typeof submitTool;
   const fake = {
    model,
    isIdle: true,
    subscribe(cb: (e: AgentSessionEvent) => void) {
     listener = cb;
     return () => {};
    },
    async bindExtensions() {},
    async prompt(text: string) {
     prompts += 1;
     listener({ type: 'turn_start' } as AgentSessionEvent);
     if (prompts === 1) {
      // Upstream returns thinking-only stop early in execution
      listener({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'Planning next tool call...' }] } } as unknown as AgentSessionEvent);
     } else if (prompts === 2) {
      // Second empty stop glitch — still handled by independent empty_stop recovery
      expect(text).toContain('空响应停机');
      listener({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } } as unknown as AgentSessionEvent);
     } else if (prompts === 3) {
      // Worker writes output and finishes prose, forgetting to call submit_deliverable -> STILL gets business reminder!
      const { writeFile } = await import('node:fs/promises');
      await writeFile(resolve(workspaceDir, 'result.md'), '# Complete Result\n\nVerified payload.\n', 'utf8');
      listener({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Analysis finished.' }] } } as unknown as AgentSessionEvent);
     } else if (prompts === 4) {
      expect(text).toContain('submit_deliverable');
      await submitTool!.execute('call-submit-2', { summary: 'Submitted after recovery', files: ['result.md'] });
      listener({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Submitted.' }] } } as unknown as AgentSessionEvent);
     }
     listener({ type: 'agent_settled', aborted: false });
    },
    async abort() {},
    async waitForIdle() {},
    dispose() {},
   };
   return { session: fake as unknown as AgentSession };
  };

  const events: { kind: string; payload: Record<string, unknown> }[] = [];
  const result = await new PiSdkAdapter(root, async () => runtime, factory).run({
   manifest,
   restore: null,
   signal: new AbortController().signal,
   emit: e => events.push(e),
   propose: async () => ({ disposition: 'confirmed', receipt: {} }),
  });

  expect(prompts).toBe(4);
  expect(result.stopReason).toBe('stop');
  expect(result.evidence.some(e => e.startsWith('deliverable:'))).toBe(true);
  expect(events.filter(e => e.kind === 'agent.empty_stop_continuation')).toHaveLength(2);
  expect(events.filter(e => e.kind === 'agent.deliverable_continuation')).toHaveLength(1);
  expect(events.some(e => e.kind === 'role_contract_unmet')).toBe(false);
 } finally {
  await f.close();
  await rm(root, { recursive: true, force: true });
 }
});
