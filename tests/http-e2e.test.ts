import { expect, test } from 'vitest';
import { createHarnessFixture, fixtureWork } from '../apps/harness/src/testing.js';
import { buildHarnessApp } from '../apps/harness/src/app.js';
import { buildApiApp } from '../apps/api/src/app.js';
import { HttpHarnessClient } from '../apps/api/src/client.js';
import { StaticTokenAuthenticator } from '../apps/api/src/auth.js';
import { PiWorker } from '../apps/worker/src/worker.js';
import { FakePiEngine } from '../apps/worker/src/engine.js';
import type { ProjectProjection } from '@harness/contracts';
test('TA-01/04/13 HTTP+PostgreSQL E2E create project → approve plan → assign → Pi fixture settle → approve evidence → user acceptance',async()=>{
 const f=await createHarnessFixture();const harness=buildHarnessApp(f.service,{api:{kind:'api',tenant:f.actor.tenant,id:'api'},scheduler:{kind:'scheduler',tenant:f.actor.tenant,id:'leader'},worker:{kind:'worker',tenant:f.actor.tenant,id:'worker'}});
 const internalUrl=await harness.listen({host:'127.0.0.1',port:0});const internal=new HttpHarnessClient(internalUrl,'api'),scheduler=new HttpHarnessClient(internalUrl,'scheduler');
 const api=buildApiApp({harness:{tenant:internal},auth:new StaticTokenAuthenticator({user:f.actor}),webhooks:{}});const publicUrl=await api.listen({host:'127.0.0.1',port:0});
 let key=0;
 const call=async(method:'GET'|'POST',path:string,body?:unknown)=>{const response=await fetch(new URL(path,publicUrl),{method,headers:{authorization:'Bearer user','idempotency-key':`e2e-${++key}`,...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});const data=await response.json();expect(response.ok,JSON.stringify(data)).toBe(true);return data;};
 const complete=async(kind:string,payload:Record<string,unknown>)=>{const accepted=await call('POST','/v1/projects/e2e/commands',{kind,payload});expect(accepted.status).toBe('accepted');for(let i=0;i<100;i++){const status=await call('GET',accepted.status_url);if(status.status==='confirmed')return status;expect(['accepted','awaiting_pm'].includes(status.status),JSON.stringify(status)).toBe(true);await scheduler.request('POST','/internal/dispatch',{});}throw new Error('command not confirmed');};
 try {
  await complete('CreateProject',{user_choice:'new',team_id:f.team.teamId,name:'HTTP end to end'});
  await complete('RevisePlan',{workitems:[fixtureWork]});
  await call('POST','/v1/policies/e2e',{mode:'request_approval',expected_version:0});
  const snapshot=await call('GET','/v1/projects/e2e');const plan=(snapshot.project.data as ProjectProjection).plan_digest;
  await call('POST','/v1/projects/e2e/approvals',{plan_digest:plan,policy_version:1,decision:'approved',expires_at:Date.now()+60000,actions:['execute','save'],targets:['work','job1']});
  const lane=await scheduler.request<{epoch:number}>('POST','/internal/projects/e2e/leader/claim',{ttl_ms:60000});
  await scheduler.request('POST','/internal/projects/e2e/assign',{member_id:f.team.memberId,workitem_id:'work',work_revision:1,leader_epoch:lane.epoch,request_id:'e2e-assignment'});
  const worker=new PiWorker(new HttpHarnessClient(internalUrl,'worker'),new FakePiEngine(),'worker');const settled=await worker.runOnce();expect(settled?.phase).toBe('succeeded');
  const after=await call('GET','/v1/projects/e2e');expect(after.project.data.lifecycle).toBe('active');
  const attempt=after.attempts.find((a:{id:string})=>a.id===settled!.attempt_id);expect(attempt.snapshot_ref).toBeTruthy();const evidence=attempt.recovery_cursor.evidence as string[];expect(evidence.some(e=>e.startsWith('snapshot:'))).toBe(true);
  await call('POST','/v1/projects/e2e/approvals',{plan_digest:plan,policy_version:1,decision:'approved',expires_at:Date.now()+60000,actions:['accept_result'],targets:['work']});
  await complete('RecordResult',{attempt_id:settled!.attempt_id,workitem_id:'work',evidence,leader_accepted:true});
  await complete('AcceptProject',{evidence});const final=await call('GET','/v1/projects/e2e');expect(final.project.data.lifecycle).toBe('accepted');expect(final.project.data.acceptance).toHaveLength(1);
  expect(final.members.some((m:{id:string})=>m.id===f.team.memberId)).toBe(true);expect(final.members.some((m:{id:string})=>m.id===f.team.leaderId)).toBe(true);expect(f.tools.calls).toHaveLength(1);
  await complete('ReopenProject',{user_choice:'reopen'});
  await complete('RevisePlan',{workitems:[{...fixtureWork,revision:2,actions:[{...fixtureWork.actions[0]!,generation:2}]}]});
  const reopened=await call('GET','/v1/projects/e2e');expect(reopened.project.data.lifecycle).toBe('active');expect(reopened.project.data.acceptance).toHaveLength(2);
  await call('POST','/v1/projects/e2e/approvals',{plan_digest:reopened.project.data.plan_digest,policy_version:1,decision:'approved',expires_at:Date.now()+60000,actions:['execute','save'],targets:['work','job1']});
  await scheduler.request('POST','/internal/projects/e2e/leader/finish',{epoch:lane.epoch,cursor:'0'});
  const nextLane=await scheduler.request<{epoch:number}>('POST','/internal/projects/e2e/leader/claim',{ttl_ms:60000});
  const recovered=await scheduler.request<{binding_id:string;binding_generation:number;predecessor:string}>('POST','/internal/projects/e2e/assign',{member_id:f.team.memberId,workitem_id:'work',work_revision:2,leader_epoch:nextLane.epoch,request_id:'e2e-reopen'});
  expect(recovered.binding_generation).toBe(2);expect(recovered.binding_id).toBe(attempt.binding_id);expect(recovered.predecessor).toBe(settled!.attempt_id);
  const second=await worker.runOnce();expect(second?.phase).toBe('succeeded');const afterSecond=await call('GET','/v1/projects/e2e');expect(afterSecond.members).toHaveLength(2);expect(afterSecond.project.data.lifecycle).toBe('active');expect(f.tools.calls).toHaveLength(2);
  expect(afterSecond.attempts.find((a:{id:string})=>a.id===second!.attempt_id).snapshot_ref.generation).toBe(2);

 } finally {await api.close();await harness.close();await f.close();}
});
