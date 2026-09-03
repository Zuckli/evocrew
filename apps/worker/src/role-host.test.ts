import { expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { type AgentSession, type AgentSessionEvent, type CreateAgentSessionOptions, type ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ContextManifest } from '@harness/contracts';
import { buildTurnPrompt, PiSdkAdapter, type SessionFactory } from './sdk.js';
import { assertToolAllowed, buildRoleHost, createBudgetGuard, estimatePromptTokens, promptTokenBudget, ROLE_TOOL_MATRIX, toolViolation, validatePlan, type PlanWorkItemView, type RoleHost } from './role-host.js';

const manifest=(role:'leader'|'member',over:Partial<ContextManifest>={}):ContextManifest=>({
 schema_version:1,id:'manifest',tenant_id:'tenant',project_id:'project',member_id:role==='leader'?'leader':'member',binding_id:'binding',binding_generation:1,attempt_id:'attempt',
 role,workitem:{id:'work',title:'实现角色宿主',revision:3,state:'in_progress',dependencies:['dep-a','dep-b'],evidence:[],accepted:false,actions:[]},
 authority_epoch:'1',leader_epoch:1,attempt_epoch:1,plan_digest:'plan-digest',work_revision:3,memory_ref:null,pi_version:'1.4.0',extension_versions:{controlled_tools:'1'},
 model:{provider:'fixture',id:'fixture-model'},tools:['propose_operation'],action_slots:[],policy_version:1,global_epoch:1,project_epoch:1,
 mailbox_inputs:[],reconciled_effects_highwater:'0',...over});
const plan:PlanWorkItemView[]=[{id:'work',title:'实现角色宿主',state:'in_progress',accepted:false},{id:'dep-a',title:'依赖甲',state:'done',accepted:true},{id:'dep-b',title:'依赖乙',state:'ready',accepted:false}];
const criteria=['角色→工具矩阵被断言','裁剪顺序被记录'];
const details={description:'按 WBS-4.2 装配角色宿主',acceptance_criteria:criteria};
const mailbox=[{id:'m1',seq:'2',text:'较早的邮箱输入'},{id:'m2',seq:'10',text:'较新的邮箱输入'}];
const validPlan={workitems:[
 {title:'装配角色宿主',description:'实现 buildRoleHost',acceptance_criteria:['三角色工具矩阵'],depends_on:[]},
 {title:'接入 SDK',description:'提示与预算接入适配器',acceptance_criteria:['越权被拒'],depends_on:['装配角色宿主']},
],rationale:'先装配再接入'};
const model={provider:'fixture',id:'fixture-model'};

test('WB-4.2 role→tool matrix comes from the contract role, not from model self-description',()=>{
 expect(ROLE_TOOL_MATRIX.leader_decision).toEqual(['propose_plan']);
 expect(ROLE_TOOL_MATRIX.workitem_execution).toEqual(['propose_operation']);
 expect(ROLE_TOOL_MATRIX.direct_execution).toEqual(['propose_plan','propose_operation']);
 const leader=buildRoleHost(manifest('leader'),{intent:'decide'}),direct=buildRoleHost(manifest('leader'),{intent:'execute'}),member=buildRoleHost(manifest('member'));
 expect([leader.role,direct.role,member.role]).toEqual(['leader_decision','direct_execution','workitem_execution']);
 expect(leader.tools).toEqual(['propose_plan']);expect(member.tools).toEqual(['propose_operation']);expect(direct.tools).toEqual(['propose_plan','propose_operation']);
 // 宿主签发动作槽时 leader 默认亲自执行；没有动作槽默认规划决策，两者都不允许模型自述扩大白名单。
 expect(buildRoleHost(manifest('leader',{action_slots:[{effect_id:'e1',action:'save',target:'t',args:{},payload_digest:'d',state:'planned',receipt:null}]})).role).toBe('direct_execution');
 // 即使宿主签发了动作槽，显式决策意图也拿不到 propose_operation（白名单由角色决定，不由签发物放宽）。
 const decideWithSlots=buildRoleHost(manifest('leader',{action_slots:[{effect_id:'e1',action:'save',target:'t',args:{},payload_digest:'d',state:'planned',receipt:null}]}),{intent:'decide'});
 expect(decideWithSlots.role).toBe('leader_decision');expect(decideWithSlots.tools).toEqual(['propose_plan']);
 expect(assertToolAllowed.bind(null,leader,'propose_operation')).toThrow('role_tool_violation');
 expect(assertToolAllowed.bind(null,member,'propose_plan')).toThrow('role_tool_violation');
 expect(()=>assertToolAllowed(direct,'propose_plan')).not.toThrow();
 expect(toolViolation(leader,'propose_operation')).toMatchObject({code:'role_tool_violation',role:'leader_decision',tool:'propose_operation',allowed:'propose_plan'});
});

test('WB-4.2 prompt injects workitem title, acceptance criteria and dependency status item by item without the raw manifest JSON',()=>{
 const host=buildRoleHost(manifest('leader'),{plan,workitem_details:details,history:['上一轮完成了依赖甲']});
 const prompt=host.systemPrompt;
 expect(prompt.startsWith('# 项目')).toBe(true);
 for(const section of ['# 你的角色','# 当前工作项','# 邮箱','# 历史','# 其他工作项','# 规则'])expect(prompt).toContain(section);
 expect(prompt).toContain('- 标题：实现角色宿主');
 expect(prompt).toContain('- 描述：按 WBS-4.2 装配角色宿主');
 for(const item of criteria)expect(prompt).toContain(item);
 expect(prompt).toContain('- 依赖 dep-a：状态 done（已验收）');
 expect(prompt).toContain('- 依赖 dep-b：状态 ready（未验收）');
 expect(prompt).toContain('# 其他工作项');
 expect(prompt).toContain('dep-b｜依赖乙｜状态 ready｜未验收');
 expect(prompt).toContain('工具白名单：propose_plan');
 expect(prompt).toContain('输出语言：中文');
 expect(prompt).toContain('禁止 propose_operation');
 expect(prompt).not.toContain('"action_slots"');expect(prompt).not.toContain('reconciled_effects_highwater');expect(prompt).not.toContain('"mailbox_inputs"');
 const memberPrompt=buildRoleHost(manifest('member',{mailbox_inputs:mailbox})).systemPrompt;
 expect(memberPrompt).not.toContain('# 邮箱');expect(memberPrompt).toContain('禁止 propose_plan');
});

test('WB-4.2 mailbox is chronological, capped with an explicit marker and absent for members',()=>{
 const host=buildRoleHost(manifest('leader',{mailbox_inputs:[...mailbox,{id:'m3',seq:'11',text:'最新输入'}]}),{mailbox_limit:2});
 const prompt=host.systemPrompt;
 expect(host.context.mailbox).toEqual({total:3,included:2});expect(host.context.truncated).toBe(true);
 expect(prompt).toContain('已裁剪最早 1 条');
 expect(prompt).not.toContain('较早的邮箱输入');
 expect(prompt.indexOf('较新的邮箱输入')).toBeLessThan(prompt.indexOf('最新输入'));
 expect(buildRoleHost(manifest('leader',{mailbox_inputs:[{id:'a',seq:'10',text:'十'},{id:'b',seq:'2',text:'二'}]})).systemPrompt.indexOf('二')).toBeLessThan(buildRoleHost(manifest('leader',{mailbox_inputs:[{id:'a',seq:'10',text:'十'},{id:'b',seq:'2',text:'二'}]})).systemPrompt.indexOf('十'));
});

test('WB-4.2 over-budget context trims mailbox → history → other workitems, never the fixed sections, and records context_truncated',()=>{
 const full=buildRoleHost(manifest('leader',{mailbox_inputs:mailbox}),{plan,history:['历史一','历史二']});
 expect(full.context.truncated).toBe(false);expect(full.labels.context_truncated).toBe('false');
 const seen={mailbox:false,history:false,other_workitems:false};
 for(let budget=1;budget<=full.context.estimated_tokens;budget++){
  const host=buildRoleHost(manifest('leader',{mailbox_inputs:mailbox}),{plan,history:['历史一','历史二'],token_budget:budget});
  const dropped=host.context.dropped;
  if(dropped.history>0)expect(dropped.mailbox).toBe(mailbox.length);
  if(dropped.other_workitems>0)expect(dropped.history).toBe(2);
  if(dropped.mailbox>0)seen.mailbox=true;if(dropped.history>0)seen.history=true;if(dropped.other_workitems>0)seen.other_workitems=true;
  if(host.context.truncated){expect(host.labels.context_truncated).toBe('true');expect(host.systemPrompt).toContain('已裁剪');for(const section of ['# 项目','# 你的角色','# 当前工作项','# 规则'])expect(host.systemPrompt).toContain(section);}
  else expect(dropped).toEqual({mailbox:0,history:0,other_workitems:0});
 }
 expect(seen).toEqual({mailbox:true,history:true,other_workitems:true});
 const tiny=buildRoleHost(manifest('leader',{mailbox_inputs:mailbox}),{plan,history:['历史一','历史二'],token_budget:1});
 expect(tiny.context.dropped).toEqual({mailbox:2,history:2,other_workitems:2});
 expect(tiny.context.mailbox).toEqual({total:2,included:0});
});

test('WB-4.2 host plan validation rejects empty/oversized/cyclic/unknown-dependency plans and accepts the valid one',()=>{
 expect(validatePlan(validPlan).ok).toBe(true);
 const errors=(input:unknown)=>validatePlan(input).errors;
 expect(errors({workitems:[],rationale:'x'})).toContain('workitems_empty');
 expect(errors({workitems:Array.from({length:21},(_,i)=>({title:`t${i}`,description:'d',acceptance_criteria:['a'],depends_on:[]})),rationale:'x'}).join()).toContain('workitems_too_many:21>20');
 expect(errors({workitems:[{title:'a',description:'d',acceptance_criteria:['x'],depends_on:['b']},{title:'b',description:'d',acceptance_criteria:['x'],depends_on:['a']}],rationale:'x'}).join()).toContain('dependency_cycle');
 expect(errors({workitems:[{title:'a',description:'d',acceptance_criteria:['x'],depends_on:['a']}],rationale:'x'})).toContain('self_dependency:a');
 expect(errors({workitems:[{title:'a',description:'d',acceptance_criteria:['x'],depends_on:['ghost']}],rationale:'x'})).toContain('unknown_dependency:a->ghost');
 expect(errors({workitems:[{title:'a',description:'d',acceptance_criteria:[],depends_on:[]}],rationale:''})).toEqual(expect.arrayContaining(['workitems[0].acceptance_criteria_required','rationale_required']));
 expect(errors({workitems:[{title:'a',description:'',acceptance_criteria:['x'],depends_on:[]},{title:'a',description:'d',acceptance_criteria:['x'],depends_on:[]}],rationale:'x'})).toEqual(expect.arrayContaining(['workitems[0].description_required','duplicate_title:a']));
 expect(validatePlan(validPlan).plan?.workitems).toHaveLength(2);
});

test('WB-4.2 budget guard stops turns and tool calls with budget_exhausted',()=>{
 const turns=createBudgetGuard({maxTurns:2,maxToolCalls:4,timeoutMs:1000});turns.beginTurn();turns.beginTurn();
 expect(turns.exhausted).toBeNull();expect(()=>turns.beginTurn()).toThrow('budget_exhausted');expect(turns.exhausted).toEqual({limit:'max_turns',value:2});
 const calls=createBudgetGuard({maxTurns:4,maxToolCalls:1,timeoutMs:1000});calls.beginToolCall();
 expect(()=>calls.beginToolCall()).toThrow('budget_exhausted');expect(calls.exhausted).toEqual({limit:'max_tool_calls',value:1});expect(calls.used).toEqual({turns:0,tool_calls:2});
});

type ScriptInput={options:CreateAgentSessionOptions;listener:(event:AgentSessionEvent)=>void;call:(name:string,args:unknown)=>Promise<{details?:unknown;content?:{type:string;text?:string}[]}>};
function scripted(script:(input:ScriptInput)=>Promise<void>):SessionFactory{
 return async options=>{
  let listener:(event:AgentSessionEvent)=>void=()=>{};
  const session={model:options.model,isIdle:true,subscribe(callback:(event:AgentSessionEvent)=>void){listener=callback;return()=>{};},async bindExtensions(){},async prompt(){await script({options,listener,call:async(name,args)=>{const tool=options.customTools?.find(candidate=>candidate.name===name);if(!tool)throw new Error(`tool_not_registered:${name}`);return tool.execute('call-1',args as never,undefined,undefined,{} as never) as never;}});},async abort(){listener({type:'agent_settled',aborted:true});},async waitForIdle(){},dispose(){}};
  return {session:session as unknown as AgentSession};
 };
}
async function drive(m:ContextManifest,factory:SessionFactory){
 const events:{kind:string;payload:Record<string,unknown>}[]=[],root=resolve('.data/test-role-host');
 try{const result=await new PiSdkAdapter(root,async()=>({getModel:()=>model} as unknown as ModelRuntime),factory).run({manifest:m,restore:null,signal:new AbortController().signal,emit:event=>events.push(event),propose:async()=>({disposition:'confirmed',receipt:{}})});return {result,events};}
 finally{await rm(root,{recursive:true,force:true});}
}

test('WB-4.2 leader session only receives propose_plan and a host-validated plan is published as evidence',async()=>{
 let captured:CreateAgentSessionOptions|null=null;
 const {result,events}=await drive(manifest('leader'),scripted(async({options,listener,call})=>{
  captured=options;listener({type:'turn_start'} as AgentSessionEvent);
  const response=await call('propose_plan',validPlan);expect(response.details).toMatchObject({ok:true});
  listener({type:'agent_settled',aborted:false});
 }));
 const options=captured as unknown as CreateAgentSessionOptions;
 expect(options.tools).toEqual(['propose_plan']);expect(options.customTools?.map(tool=>tool.name)).toEqual(['propose_plan']);
 expect(result.stopReason).toBe('stop');expect(result.aborted).toBe(false);
 expect(result.evidence.some(entry=>entry.startsWith('plan:'))).toBe(true);
 expect(events.map(event=>event.kind)).toEqual(expect.arrayContaining(['plan.proposed','tool.started','tool.finished']));
 expect(events.find(event=>event.kind==='plan.proposed')?.payload).toMatchObject({role:'leader_decision',rationale:'先装配再接入'});
});

test('WB-4.2 member session only receives propose_operation and never propose_plan',async()=>{
 let captured:CreateAgentSessionOptions|null=null;
 const slot={effect_id:'effect-1',action:'save',target:'job1',args:{step:100},payload_digest:'payload-digest',state:'planned',receipt:null};
 const {result}=await drive(manifest('member',{action_slots:[slot]}),scripted(async({options,listener,call})=>{
  captured=options;listener({type:'turn_start'} as AgentSessionEvent);
  const response=await call('propose_operation',{effect_id:'effect-1',payload_digest:'payload-digest',args:{step:100}});expect(response.details).toMatchObject({disposition:'confirmed'});
  await expect(call('propose_plan',validPlan)).rejects.toThrow('tool_not_registered');
  listener({type:'agent_settled',aborted:false});
 }));
 const options=captured as unknown as CreateAgentSessionOptions;
 expect(options.tools).toEqual(['propose_operation']);expect(options.customTools?.map(tool=>tool.name)).toEqual(['propose_operation']);
 expect(JSON.stringify(options.resourceLoader?.getSystemPrompt())).toContain('effect-1');
 expect(result.stopReason).toBe('stop');expect(result.evidence).toEqual(['effect:effect-1']);
});

test('WB-4.2 invalid plan returns a structured error once, then the second failure aborts with plan_rejected',async()=>{
 const {result,events}=await drive(manifest('leader'),scripted(async({listener,call})=>{
  listener({type:'turn_start'} as AgentSessionEvent);
  const first=await call('propose_plan',{workitems:[],rationale:''});
  expect(first.details).toMatchObject({ok:false,attempts_left:1});expect(first.content?.[0]?.text).toContain('workitems_empty');
  await expect(call('propose_plan',{workitems:[],rationale:'again'})).rejects.toThrow('plan_rejected');
  listener({type:'agent_settled',aborted:true});
 }));
 expect(events.find(event=>event.kind==='plan_rejected')?.payload).toMatchObject({role:'leader_decision',reason_code:'plan_invalid',attempts:2});
 expect(result.stopReason).toBe('error');expect(result.aborted).toBe(false);expect(result.evidence).toEqual([]);
});

test('WB-4.2 exceeding max_turns emits budget_exhausted and fails the run',async()=>{
 const {result,events}=await drive(manifest('leader',{budget:{max_turns:2}} as unknown as Partial<ContextManifest>),scripted(async({listener})=>{
  listener({type:'turn_start'} as AgentSessionEvent);listener({type:'turn_start'} as AgentSessionEvent);listener({type:'turn_start'} as AgentSessionEvent);
  listener({type:'agent_settled',aborted:true});
 }));
 const exhausted=events.find(event=>event.kind==='budget_exhausted');expect(exhausted?.payload).toMatchObject({limit:'max_turns',value:2,used:{turns:3,tool_calls:0}});
 expect(result.stopReason).toBe('error');expect(result.aborted).toBe(false);
});

test('WB-4.2 exceeding max_tool_calls emits budget_exhausted instead of silently calling again',async()=>{
 const {result,events}=await drive(manifest('leader',{budget:{max_tool_calls:1}} as unknown as Partial<ContextManifest>),scripted(async({listener,call})=>{
  listener({type:'turn_start'} as AgentSessionEvent);
  await call('propose_plan',validPlan);
  await expect(call('propose_plan',validPlan)).rejects.toThrow('budget_exhausted');
  listener({type:'agent_settled',aborted:true});
 }));
 expect(events.find(event=>event.kind==='budget_exhausted')?.payload).toMatchObject({limit:'max_tool_calls',value:1,used:{turns:1,tool_calls:2}});
 expect(result.stopReason).toBe('error');
});

test('WB-4.2 leader_decision that never proposes a plan fails the role contract',async()=>{
 const {result,events}=await drive(manifest('leader'),scripted(async({listener})=>{listener({type:'turn_start'} as AgentSessionEvent);listener({type:'agent_settled',aborted:false});}));
 expect(events.find(event=>event.kind==='role_contract_unmet')?.payload).toMatchObject({role:'leader_decision',reason_code:'plan_required'});
 expect(result.stopReason).toBe('error');
});

test('WB-4.2 over-budget prompt emits context_truncated with dropped counts',async()=>{
 const big={id:'m',seq:'1',text:'x'.repeat(900)};
 const host:RoleHost=buildRoleHost(manifest('leader',{mailbox_inputs:Array.from({length:30},(_,index)=>({...big,id:`m${index}`,seq:String(index+1)}))}));
 expect(host.context.truncated).toBe(true);
 const {events}=await drive(manifest('leader',{mailbox_inputs:Array.from({length:30},(_,index)=>({...big,id:`m${index}`,seq:String(index+1)}))}),scripted(async({listener})=>{listener({type:'turn_start'} as AgentSessionEvent);listener({type:'agent_settled',aborted:true});}));
 const truncated=events.find(event=>event.kind==='context_truncated');
 expect(truncated?.payload).toMatchObject({role:'leader_decision',dropped:host.context.dropped,labels:expect.objectContaining({context_truncated:'true'})});
});

test('sandbox attempts inherit Pi defaults: no turn/tool-call cap, idle window instead of wall clock',()=>{
 const host=buildRoleHost(manifest('member',{workspace_mode:'sandbox_v1'}));
 expect(host.budget).toEqual({maxTurns:0,maxToolCalls:0,timeoutMs:600000});
 expect(host.labels).toMatchObject({max_turns:'unlimited',max_tool_calls:'unlimited',timeout_ms:'600000'});
 const guard=createBudgetGuard(host.budget);
 for(let index=0;index<500;index+=1){guard.beginTurn();guard.beginToolCall();}
 expect(guard.exhausted).toBeNull();
 expect(guard.used).toEqual({turns:500,tool_calls:500});
});

test('prompt budget is model-aware and the estimator counts CJK as tokens, not quarters',()=>{
 expect(estimatePromptTokens('中文十四个字')).toBe(6);
 expect(estimatePromptTokens('abcdefgh')).toBe(2);
 expect(estimatePromptTokens('中abcd')).toBe(2);
 expect(promptTokenBudget(128000)).toBe(57600);
 expect(promptTokenBudget(32000)).toBe(14400);
 expect(promptTokenBudget(8000)).toBe(4000);
 expect(promptTokenBudget(0)).toBe(12000);
});

test('WB-4.2 budget defaults follow the role and manifest overrides are bounded',()=>{
 expect(buildRoleHost(manifest('leader')).budget).toEqual({maxTurns:12,maxToolCalls:4,timeoutMs:180000});
 expect(buildRoleHost(manifest('member')).budget).toEqual({maxTurns:8,maxToolCalls:16,timeoutMs:120000});
 expect(buildRoleHost(manifest('leader',{budget:{max_turns:3,max_tool_calls:2,timeout_ms:5000}} as unknown as Partial<ContextManifest>)).budget).toEqual({maxTurns:3,maxToolCalls:2,timeoutMs:5000});
 // 0 = 显式不限制（Pi 默认），不是非法值；负数与 NaN 仍然回落到角色默认。
 expect(buildRoleHost(manifest('leader',{budget:{max_turns:0,max_tool_calls:-1,timeout_ms:Number.NaN}} as unknown as Partial<ContextManifest>)).budget).toEqual({maxTurns:0,maxToolCalls:4,timeoutMs:180000});
 expect(buildRoleHost(manifest('leader')).labels).toMatchObject({role:'leader_decision',tools:'propose_plan',max_turns:'12',context_truncated:'false'});
});

test('buildTurnPrompt feeds real user message into restored Leader session instead of repetitive boilerplate',()=>{
 const m=manifest('leader',{
  workspace_mode:'sandbox_v1',
  role_intent:'leader_decision',
  mailbox_inputs:[{id:'m9',seq:'648',text:JSON.stringify({command_id:'c1',kind:'Message',text:'工作项少一点，尽量一个员工多负责几件事'})}],
 });
 const host=buildRoleHost(m);
 const turnPrompt=buildTurnPrompt(host,m,true);
 expect(turnPrompt).toContain('工作项少一点，尽量一个员工多负责几件事');
 expect(turnPrompt).toContain('同一个连续对话中续聊');
 expect(turnPrompt).not.toContain('请依据系统提示中的「# 项目背景与工作区资产」');
});

test('validatePlan supports stable id, accepted historical dependencies, and rejects parallel overlapping output_paths',()=>{
 const withIdAndAccepted=validatePlan(
  {
   workitems:[
    {id:'t1b-2',title:'T1b-2 来源入库（升版标题）',description:'入库',acceptance_criteria:['完成'],depends_on:['t1b-1-accepted'],output_paths:['deliverables/00a.md']},
    {id:'t1c',title:'T1c 索引升版',description:'升版',acceptance_criteria:['完成'],depends_on:['t1b-2'],output_paths:['deliverables/00a.md']},
   ],
   rationale:'串行依赖同一路径合法，且可引用已验收上游',
  },
  {acceptedWorkitems:[{id:'t1b-1-accepted',title:'T1b-1 闸门与骨架'}]},
 );
 expect(withIdAndAccepted.ok).toBe(true);
 expect(withIdAndAccepted.plan?.workitems[0]?.id).toBe('t1b-2');
 expect(withIdAndAccepted.plan?.workitems[1]?.depends_on).toEqual(['t1b-2']);

 const parallelOverlap=validatePlan({
  workitems:[
   {id:'w1',title:'模块甲',description:'写共享文件',acceptance_criteria:['ok'],depends_on:[],output_paths:['shared/schema.json']},
   {id:'w2',title:'模块乙',description:'并发写同一路径',acceptance_criteria:['ok'],depends_on:[],output_paths:['shared/schema.json']},
  ],
  rationale:'并发冲突',
 });
 expect(parallelOverlap.ok).toBe(false);
 expect(parallelOverlap.errors.join(',')).toContain('overlapping_parallel_output_paths:w1<->w2:shared/schema.json');
});

test('sandbox leader_decision can settle cleanly via keep_current_plan without plan_required error',async()=>{
 const {result,events}=await drive(
  manifest('leader',{workspace_mode:'sandbox_v1',role_intent:'leader_decision'}),
  scripted(async({listener,call})=>{
   listener({type:'turn_start'} as AgentSessionEvent);
   const res=await call('keep_current_plan',{reason:'当前执行链路正常推进，无需调整计划结构'});
   expect(res.details).toMatchObject({ok:true});
   listener({type:'agent_settled',aborted:false});
  }),
 );
 expect(result.stopReason).toBe('stop');
 expect(result.evidence.some(e=>e.startsWith('plan_kept:'))).toBe(true);
 expect(events.some(e=>e.kind==='leader.plan_kept')).toBe(true);
 expect(events.some(e=>e.kind==='role_contract_unmet')).toBe(false);
});

test('publish_project_delivery blocks abridged inline markdown when a full workspace markdown deliverable exists, and publishes report_file verbatim',async()=>{
 const fullReport = `# 完整研究报告\n\n${'这是经过完整核验的实质分析段落，没有冗长免责套话。'.repeat(120)}\n`;
 const {result,events}=await drive(
  manifest('member',{
   workspace_mode:'sandbox_v1',
   workitem:{
    id:'final-deliv',
    title:'终局报告交付',
    revision:1,
    state:'in_progress',
    dependencies:[],
    evidence:[],
    accepted:false,
    actions:[],
    meta:{is_final_delivery:true,output_paths:['deliverables/final-report.md']},
   },
  }),
  scripted(async({options,listener,call})=>{
   const {mkdir,writeFile}=await import('node:fs/promises');
   const {join}=await import('node:path');
   await mkdir(join(options.cwd!,'deliverables'),{recursive:true});
   await writeFile(join(options.cwd!,'deliverables/final-report.md'),fullReport,'utf8');
   listener({type:'turn_start'} as AgentSessionEvent);
   const sub=await call('submit_deliverable',{files:['deliverables/final-report.md'],summary:'提交完整终稿'});
   expect(sub.details).toMatchObject({ok:true});
   // 1. Attempting to publish a shortened inline summary must be rejected!
   const badPub=await call('publish_project_delivery',{title:'测试标题',summary:'摘要',report_markdown:'# 缩写版\n只有短短一句话结论。'});
   expect(badPub.details).toMatchObject({ok:false,status:'abridged_inline_markdown_rejected',candidate_file:'deliverables/final-report.md'});
   // 2. Publishing via report_file reads the exact full file verbatim!
   const goodPub=await call('publish_project_delivery',{title:'测试标题',summary:'摘要',report_file:'deliverables/final-report.md'});
   expect(goodPub.details).toMatchObject({ok:true});
   listener({type:'agent_settled',aborted:false});
  }),
 );
 expect(result.stopReason).toBe('stop');
 const pubEvt=events.find(e=>e.kind==='delivery.published');
 expect(pubEvt?.payload.report_file).toBe('deliverables/final-report.md');
 expect(pubEvt?.payload.report_markdown).toBe(fullReport.trim());
});