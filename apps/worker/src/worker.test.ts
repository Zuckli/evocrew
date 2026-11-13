import { afterEach, beforeEach, expect, test } from 'vitest';
import { createHarnessFixture, fixtureWork } from '../../harness/src/testing.js';
import { buildHarnessApp } from '../../harness/src/app.js';
import { HttpHarnessClient } from '../../api/src/client.js';
import { FakePiEngine, type PiEngine } from './engine.js';
import { EventBuffer, PiWorker } from './worker.js';
import { hasUnpairedToolCalls, parseSnapshot, validateTree } from './snapshot.js';
let f:Awaited<ReturnType<typeof createHarnessFixture>>,app:ReturnType<typeof buildHarnessApp>,client:HttpHarnessClient;
beforeEach(async()=>{f=await createHarnessFixture();app=buildHarnessApp(f.service,{worker:{kind:'worker',tenant:f.actor.tenant,id:'worker'}});const url=await app.listen({host:'127.0.0.1',port:0});client=new HttpHarnessClient(url,'worker');});
afterEach(async()=>{await app.close();await f.close();});
test('TA-13/14 real HTTP worker claims context, calls Gateway, dedupes events, publishes immutable idle snapshot, settles without user acceptance',async()=>{
 await f.plan([fixtureWork]);await f.assigned();const result=await new PiWorker(client,new FakePiEngine(),'worker').runOnce();expect(result?.phase).toBe('succeeded');
 const a=(await f.db.query('SELECT * FROM attempts WHERE id=$1',[result!.attempt_id])).rows[0]!;expect(a.writable).toBe(false);expect(Number(a.event_highwater)).toBe(4);
 expect((await f.db.query("SELECT kind FROM project_events WHERE project_id='project' AND kind IN ('tool.started','tool.finished') ORDER BY seq")).rows.map(row=>row.kind)).toEqual(['tool.started','tool.finished']);
 const snapshot=parseSnapshot(await f.objects.get(a.snapshot_ref as never));expect(snapshot.entries.length).toBeGreaterThan(0);expect(snapshot.attempt_id).toBe(result!.attempt_id);
 expect((await f.db.query('SELECT state FROM bindings')).rows[0]?.state).toBe('active');expect((await f.db.query('SELECT data FROM project_projections')).rows[0]?.data).toMatchObject({lifecycle:'active'});
 expect(f.tools.calls).toHaveLength(1);
});
test('TA-05 lost event ACK resends identical local_seq batch without duplicating terminal event',async()=>{
 await f.plan([fixtureWork]);await f.assigned();let dropped=false;
 const flaky={async request<T>(method:'GET'|'POST',path:string,body?:unknown):Promise<T>{const result=await client.request<T>(method,path,body);if(path.endsWith('/events')&&!dropped){dropped=true;throw new Error('ACK lost');}return result;}};
 const result=await new PiWorker(flaky,new FakePiEngine(),'worker').runOnce();expect(result?.phase).toBe('succeeded');expect((await f.db.query("SELECT * FROM worker_events WHERE kind='agent_settled'")).rowCount).toBe(1);
});
test('TA-14 snapshot upload failure cannot report durable settlement or release binding',async()=>{
 await f.plan([fixtureWork]);await f.assigned();f.objects.put=async()=>{throw new Error('store unavailable');};
 await expect(new PiWorker(client,new FakePiEngine(),'worker').runOnce()).rejects.toThrow();
 expect((await f.db.query('SELECT writable,snapshot_ref FROM attempts')).rows[0]).toMatchObject({writable:true,snapshot_ref:null});expect((await f.db.query('SELECT state FROM bindings')).rows[0]?.state).toBe('active');
});
test('TA-13 agent_settled with error final message is failed, never success',async()=>{
 await f.plan([{...fixtureWork,actions:[]}]);await f.assigned();
 const engine:PiEngine={async run(c){c.emit({kind:'agent_settled',payload:{aborted:false,stop_reason:'error'}});return {tree:{header:{type:'session',version:3,id:'error'},entries:[],active_leaf_id:null},aborted:false,stopReason:'error',evidence:[]};}};
 const result=await new PiWorker(client,engine,'worker').runOnce();expect(result?.phase).toBe('failed');expect((await f.db.query('SELECT phase FROM attempts')).rows[0]?.phase).toBe('failed');
});
test('TA-14 missing agent_settled cannot publish a successful result',async()=>{
 await f.plan([{...fixtureWork,actions:[]}]);await f.assigned();
 const engine:PiEngine={async run(){return {tree:{header:{type:'session',version:3,id:'missing'},entries:[],active_leaf_id:null},aborted:false,stopReason:'stop',evidence:[]};}};
 await expect(new PiWorker(client,engine,'worker').runOnce()).rejects.toThrow('agent_not_settled');expect((await f.db.query('SELECT snapshot_ref FROM attempts')).rows[0]?.snapshot_ref).toBeNull();
});
test('TA-15 forged evidence is rejected by host even from a currently leased worker',async()=>{
 await f.plan([{...fixtureWork,actions:[]}]);await f.assigned();
 const engine:PiEngine={async run(c){c.emit({kind:'agent_settled',payload:{aborted:false,stop_reason:'stop'}});return {tree:{header:{type:'session',version:3,id:'fake'},entries:[],active_leaf_id:null},aborted:false,stopReason:'stop',evidence:['effect:unissued']};}};
 await expect(new PiWorker(client,engine,'worker').runOnce()).rejects.toThrow('evidence_not_confirmed');
});
test('TA-14 event queue drops only token deltas and marks reliable overflow for abort',()=>{
 const b=new EventBuffer(4);for(let i=0;i<20;i++)b.push({kind:'token_delta',payload:{text:'x'}});expect(b.pending).toHaveLength(2);b.push({kind:'message_end',payload:{}});b.push({kind:'agent_settled',payload:{aborted:false}});expect(b.pending).toHaveLength(4);expect(b.overflow).toBe(false);b.push({kind:'ArtifactCandidate',payload:{}});expect(b.overflow).toBe(true);
});
test('an in-flight text_delta is frozen so the next sentence cannot be coalesced into an already-sent event',()=>{
 const b=new EventBuffer(16);
 b.push({kind:'assistant.text_delta',payload:{delta:'收到，我退'}});
 expect(b.pending.map(event=>event.local_seq)).toEqual([1]);
 // seq 1 is now on the wire: the model keeps typing "下。这边不启动" while the batch is unacknowledged.
 b.markInflight(1);
 b.push({kind:'assistant.text_delta',payload:{delta:'下。这边不启动'}});
 expect(b.pending.map(event=>event.local_seq)).toEqual([1,2]);
 expect(String(b.pending[0]?.payload.delta)).toBe('收到，我退');
 expect(String(b.pending[1]?.payload.delta)).toBe('下。这边不启动');
 // The ACK only covers seq 1: appending to it would have silently dropped the rest of the sentence.
 b.acknowledge(1);b.clearInflight();
 expect(b.pending.map(event=>event.local_seq)).toEqual([2]);
 expect(String(b.pending[0]?.payload.delta)).toBe('下。这边不启动');
});
test('reply_user and post_reply_wrapup text deltas are never coalesced into one bubble source',()=>{
 const b=new EventBuffer(16);
 b.push({kind:'assistant.text_delta',payload:{delta:'你好，我已按你的要求停止推进。',source:'reply_user'}});
 b.push({kind:'assistant.text_delta',payload:{delta:'（本轮不再改动计划）',source:'post_reply_wrapup'}});
 // Different sources stay separate events, otherwise the wrap-up prose would overwrite the real answer.
 expect(b.pending.map(event=>event.payload.source)).toEqual(['reply_user','post_reply_wrapup']);
 expect(b.pending).toHaveLength(2);
 // The same source still coalesces: the guard is about the source, not about disabling coalescing.
 b.push({kind:'assistant.text_delta',payload:{delta:'保持现有分工。',source:'post_reply_wrapup'}});
 expect(b.pending).toHaveLength(2);
 expect(String(b.pending[1]?.payload.delta)).toBe('（本轮不再改动计划）保持现有分工。');
 expect(String(b.pending[0]?.payload.delta)).toBe('你好，我已按你的要求停止推进。');
});
test('TA-14 complete tree validates parents and active leaf; unmatched active tool calls rebuild instead of replay',()=>{
 const tree={header:{type:'session',version:3,id:'s'},entries:[{id:'a',parentId:null,type:'message',message:{role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'call'}]}}],active_leaf_id:'a'};
 expect(hasUnpairedToolCalls(tree)).toBe(true);expect(()=>validateTree({...tree,active_leaf_id:'missing'})).toThrow('session_leaf_invalid');
 const paired={...tree,entries:[...tree.entries,{id:'b',parentId:'a',type:'message',message:{role:'toolResult',toolCallId:'call'}}],active_leaf_id:'b'};expect(hasUnpairedToolCalls(paired)).toBe(false);
 // P0 fix: unexecuted partial toolCall inside an error/aborted assistant turn must NOT poison settlement.
 const withErroredPartial={
  header:{type:'session',version:3,id:'s'},
  entries:[
   {id:'e1',parentId:null,type:'message',message:{role:'assistant',stopReason:'error',content:[{type:'toolCall',id:'partial-never-ran'}]}},
   {id:'e2',parentId:'e1',type:'message',message:{role:'assistant',stopReason:'aborted',content:[{type:'toolCall',id:'aborted-never-ran'}]}},
   {id:'e3',parentId:'e2',type:'message',message:{role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'real-call'}]}},
   {id:'e4',parentId:'e3',type:'message',message:{role:'toolResult',toolCallId:'real-call'}},
  ],
  active_leaf_id:'e4',
 };
 expect(hasUnpairedToolCalls(withErroredPartial)).toBe(false);
});
test('TA-14 lost settle ACK reuses identical snapshot and returns original persisted settlement',async()=>{
 await f.plan([fixtureWork]);await f.assigned();let dropped=false;
 const flaky={async request<T>(method:'GET'|'POST',path:string,body?:unknown):Promise<T>{const result=await client.request<T>(method,path,body);if(path.endsWith('/settle')&&!dropped){dropped=true;throw new Error('settle ACK lost');}return result;}};
 const result=await new PiWorker(flaky,new FakePiEngine(),'worker').runOnce();expect(result?.phase).toBe('succeeded');expect((await f.db.query("SELECT * FROM mailbox WHERE kind='ExecutionSettled'")).rowCount).toBe(1);
});
test('NUL bytes in tool output/events are stripped across EventBuffer and Harness ingestEvents so Postgres jsonb never rejects 22P05',async()=>{
 const b=new EventBuffer(16);
 b.push({kind:'assistant.text_delta',payload:{delta:'v1(b) = \u0000 2b'}});
 b.push({kind:'assistant.text_delta',payload:{delta:' - \u0000 b^2'}});
 b.push({kind:'tool.output_delta',payload:{tool:'bash',delta:'raw\u0000pdf\u0000text',nested:[{['k\u0000ey']:'val\u0000ue'}]}});
 expect(String(b.pending[0]?.payload.delta)).toBe('v1(b) =  2b -  b^2');
 expect(JSON.stringify(b.pending[1]?.payload)).not.toContain('\\u0000');

 await f.plan([{...fixtureWork,actions:[]}]);await f.assigned();
 const nulEngine:PiEngine={
  async run(c){
   c.emit({kind:'tool.output_delta',payload:{tool:'bash',delta:'inverse bid \u0000 formula'}});
   c.emit({kind:'tool.finished',payload:{tool:'bash',outcome:'ok',summary:'line with \u0000 null byte'}});
   c.emit({kind:'message_end',payload:{role:'toolResult',content:[{type:'text',text:'pdf\u0000extract'}]}});
   c.emit({kind:'agent_settled',payload:{aborted:false,stop_reason:'stop'}});
   return {tree:{header:{type:'session',version:3,id:'nul'},entries:[],active_leaf_id:null},aborted:false,stopReason:'stop',evidence:[]};
  },
 };
 const result=await new PiWorker(client,nulEngine,'worker').runOnce();
 expect(result?.phase).toBe('succeeded');
 const rows=(await f.db.query("SELECT kind, payload FROM worker_events WHERE attempt_id=$1 ORDER BY local_seq",[result!.attempt_id])).rows;
 expect(rows.map(r=>r.kind)).toEqual(['tool.output_delta','tool.finished','message_end','agent_settled']);
 expect((rows[1]?.payload as {summary:string}).summary).toBe('line with  null byte');
});
test('Harness ingestEvents directly sanitizes NUL bytes before Postgres jsonb insert',async()=>{
 await f.plan([{...fixtureWork,actions:[]}]);await f.assigned();
 const lease=await f.service.claimExecution(f.actor.tenant,'worker',60000);
 expect(lease).not.toBeNull();
 const hw=await f.service.ingestEvents(f.actor.tenant,'worker',lease!.id,lease!.claim_generation,'batch-nul',[
  {local_seq:1,kind:'tool.finished',payload:{tool:'read',outcome:'ok',summary:'direct\u0000nul\u0000text'}},
 ]);
 expect(hw).toBe(1);
 const stored=(await f.db.query("SELECT payload FROM worker_events WHERE attempt_id=$1 AND local_seq=1",[lease!.manifest.attempt_id])).rows[0];
 expect((stored?.payload as {summary:string}).summary).toBe('directnultext');
});
