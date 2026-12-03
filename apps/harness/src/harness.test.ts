import { afterEach, beforeEach, expect, test } from 'vitest';
import { id } from '@harness/db';
import type { ProjectProjection } from '@harness/contracts';
import { createHarnessFixture, fixtureWork, operationInput } from './testing.js';
import { buildHarnessApp } from './app.js';
let f:Awaited<ReturnType<typeof createHarnessFixture>>;
beforeEach(async()=>{f=await createHarnessFixture();});afterEach(async()=>{await f.close();});
test('TA-05 durable 202 command deduplication and payload digest conflict',async()=>{
 const app=buildHarnessApp(f.service,{api:{kind:'api',tenant:f.actor.tenant,id:'api'}});
 const body={actor:f.actor,command:{kind:'Message',payload:{text:'hello'}},idempotency_key:'same'};
 const r=await app.inject({method:'POST',url:'/internal/projects/project/commands',headers:{authorization:'Bearer api'},payload:body});expect(r.statusCode).toBe(202);
 const again=await app.inject({method:'POST',url:'/internal/projects/project/commands',headers:{authorization:'Bearer api'},payload:body});expect(again.json().id).toBe(r.json().id);
 const changed=await app.inject({method:'POST',url:'/internal/projects/project/commands',headers:{authorization:'Bearer api'},payload:{...body,command:{kind:'Message',payload:{text:'different'}}}});expect(changed.statusCode).toBe(409);
 expect((await f.db.query("SELECT * FROM commands WHERE idempotency_key='same'")).rowCount).toBe(1);await app.close();
});
test('TA-05 outbox confirmed PM projection is authoritative and revision conflicts retained',async()=>{
 const row=await f.command({kind:'Message',payload:{text:'persisted'}});expect(row.status).toBe('confirmed');
 expect(((await f.db.query("SELECT data FROM project_projections WHERE id='project'")).rows[0]?.data as ProjectProjection).messages).toEqual([{actor:'user',text:'persisted'}]);
 const conflict=await f.command({kind:'Message',payload:{text:'old'},expected_revision:1});expect(conflict.status).toBe('conflict');
});
test('TR-01 PM side effect succeeds then transport fails; reconciliation finds original without second create',async()=>{
 const execute=f.pm.execute.bind(f.pm);f.pm.execute=async c=>{await execute(c);throw new Error('response lost');};
 const row=await f.command({kind:'Message',payload:{text:'exactly one fixture message'}});expect(row.status).toBe('outcome_unknown');
 expect((await f.service.reconcileCommand(f.actor.tenant,String(row.id))).status).toBe('confirmed');
 expect(f.pm.projects.get(f.pm.key(f.actor.tenant,f.projectId))?.data.messages).toHaveLength(1);
});
test('TR-02 not_found does not turn uncertain PM operation back into planned',async()=>{
 f.pm.execute=async()=>{throw new Error('paused old sender');};
 const row=await f.command({kind:'Message',payload:{text:'unknown'}});expect(row.status).toBe('outcome_unknown');
 expect((await f.service.reconcileCommand(f.actor.tenant,String(row.id))).status).toBe('not_found');
 expect((await f.db.query('SELECT state FROM logical_effects WHERE id=$1',[row.id])).rows[0]?.state).toBe('possibly_dispatched');
});
test('TA-04 Leader mailbox claim serializes lane and fences expired claimant',async()=>{
 const lane=await f.service.claimLeader(f.a,f.projectId,'one',10000);
 await expect(f.service.claimLeader(f.a,f.projectId,'two',10000)).rejects.toThrow('leader_lane_busy');
 await f.db.query("UPDATE leader_sessions SET lease_deadline=clock_timestamp()-interval '1 second'");
 const next=await f.service.claimLeader(f.a,f.projectId,'two',10000);expect(next.epoch).toBe(Number(lane.epoch)+1);
 await expect(f.service.finishLeader(f.a,f.projectId,'one',Number(lane.epoch),'0')).rejects.toThrow('leader_fenced');
 const last=(next.messages as {seq:string}[]).at(-1)?.seq??'0';await f.service.finishLeader(f.a,f.projectId,'two',Number(next.epoch),last);
 expect((await f.db.query("SELECT * FROM mailbox WHERE state<>'resolved'")).rowCount).toBe(0);
});
test('TA-17 lease expiry appends attempt with new fence; old worker cannot renew or emit',async()=>{
 await f.plan([fixtureWork]);await f.assigned();const first=await f.lease();
 await f.db.query("UPDATE execution_leases SET deadline=clock_timestamp()-interval '1 second' WHERE id=$1",[first.id]);
 const second=await f.lease();expect(second.manifest.attempt_id).not.toBe(first.manifest.attempt_id);expect(second.manifest.binding_id).toBe(first.manifest.binding_id);
 expect(second.manifest.attempt_epoch).toBe(first.manifest.attempt_epoch+1);
 await expect(f.service.renewExecution(f.actor.tenant,'worker',first.id,first.claim_generation,1000)).rejects.toThrow('execution_lease_fenced');
 await expect(f.service.ingestEvents(f.actor.tenant,'worker',first.id,first.claim_generation,'batch',[])).rejects.toThrow('execution_lease_fenced');
 expect((await f.db.query('SELECT * FROM attempts WHERE writable')).rowCount).toBe(1);
});
test('TR-03 delegated member survives unrelated Leader epoch change, old Leader cannot impersonate member',async()=>{
 await f.plan([fixtureWork]);await f.assigned();const lease=await f.lease();
 await f.db.query("UPDATE leader_sessions SET lease_deadline=clock_timestamp()-interval '1 second'");await f.service.claimLeader(f.a,f.projectId,'new-leader',10000);
 const result=await f.service.proposeOperation(f.actor.tenant,'worker',operationInput(lease));expect(result.disposition).toBe('confirmed');
 const app=buildHarnessApp(f.service,{scheduler:{kind:'scheduler',tenant:f.actor.tenant,id:'leader'}});
 const denied=await app.inject({method:'POST',url:'/internal/gateway/propose',headers:{authorization:'Bearer scheduler'},payload:operationInput(lease)});expect(denied.statusCode).toBe(409);await app.close();
});
test('TR-01 concurrent same-slot calls dispatch once, replay/new tool call returns durable result',async()=>{
 await f.plan([fixtureWork]);await f.assigned();const lease=await f.lease(),input=operationInput(lease);
 const results=await Promise.all([f.service.proposeOperation(f.actor.tenant,'worker',input),f.service.proposeOperation(f.actor.tenant,'worker',{...input,tool_call_id:id()})]);
 expect(results.some(r=>r.disposition==='confirmed')).toBe(true);expect(f.tools.calls).toHaveLength(1);
 const replay=await f.service.proposeOperation(f.actor.tenant,'worker',{...input,tool_call_id:id()});expect(replay.disposition).toBe('existing');expect(replay.receipt).toMatchObject({effect_id:input.effect_id});
 await expect(f.service.proposeOperation(f.actor.tenant,'worker',{...input,args:{step:200}})).rejects.toThrow('effect_payload_conflict');
});
test('TR-01 confirmed effect outside lost snapshot still maps to original slot on new attempt',async()=>{
 await f.plan([fixtureWork]);const {lane}=await f.assigned();const first=await f.lease();const result=await f.service.proposeOperation(f.actor.tenant,'worker',operationInput(first));
 await f.service.assign(f.a,f.projectId,{member_id:f.team.memberId,workitem_id:'work',work_revision:1,holder:'leader-pod',leader_epoch:Number(lane.epoch),request_id:id()});
 const second=await f.lease();expect(second.manifest.action_slots[0]?.effect_id).toBe(first.manifest.action_slots[0]?.effect_id);
 const replay=await f.service.proposeOperation(f.actor.tenant,'worker',operationInput(second));expect(replay.receipt).toEqual(result.receipt);expect(f.tools.calls).toHaveLength(1);
});
test('TR-02 uncertain tool outcome negative lookup remains isolated and blocks successor generation',async()=>{
 await f.plan([fixtureWork]);const {lane}=await f.assigned();const lease=await f.lease();f.tools.execute=async()=>{throw new Error('old request might arrive');};
 const input=operationInput(lease);expect((await f.service.proposeOperation(f.actor.tenant,'worker',input)).disposition).toBe('outcome_unknown');
 expect((await f.service.reconcileEffect(f.actor.tenant,input.effect_id)).disposition).toBe('quarantine');
 await f.plan([{...fixtureWork,revision:2,actions:[{...fixtureWork.actions[0]!,generation:2}]}]);
 await expect(f.service.assign(f.a,f.projectId,{member_id:f.team.memberId,workitem_id:'work',work_revision:2,holder:'leader-pod',leader_epoch:Number(lane.epoch),request_id:id()})).rejects.toThrow('predecessor_unresolved');
});
test('TA-11 durable revocation barrier blocks unadmitted tools before external PM sync',async()=>{
 await f.plan([fixtureWork]);await f.assigned();const lease=await f.lease();
 const barrier=await f.service.revoke(f.actor,f.projectId,'revoke');expect(barrier.state).toBe('revocation_pending');
 const same=await f.service.revoke(f.actor,f.projectId,'revoke');expect(same.id).toBe(barrier.id);
 await expect(f.service.proposeOperation(f.actor.tenant,'worker',operationInput(lease))).rejects.toThrow('revocation_barrier');expect(f.tools.calls).toHaveLength(0);
 expect((await f.db.query("SELECT * FROM outbox WHERE kind='RevokePolicy'")).rowCount).toBe(1);
});
test('TA-14 request approval mode requires current digest and no member self-approval',async()=>{
 await f.plan([fixtureWork]);await f.service.setPolicy(f.actor,f.projectId,'request_approval',1,'change-policy');
 const lane=await f.service.claimLeader(f.a,f.projectId,'leader-pod',10000);
 const input={member_id:f.team.memberId,workitem_id:'work',work_revision:1,holder:'leader-pod',leader_epoch:Number(lane.epoch),request_id:id()};
 await expect(f.service.assign(f.a,f.projectId,input)).rejects.toThrow('approval_required');
 const p=(await f.db.query("SELECT data FROM project_projections WHERE id='project'")).rows[0]!.data as ProjectProjection;
 await f.service.approve(f.actor,f.projectId,{id:id(),decision:'approved',actorType:'user',authorizedApprover:true,planDigest:p.plan_digest,policyVersion:2,expiresAt:Date.now()+60000,actions:['execute','save'],targets:['work','job1']},'approve');
 expect((await f.service.assign(f.a,f.projectId,input)).phase).toBe('created');
});
test('TA-06 current dependency acceptance and source revision checked again on assignment',async()=>{
 await f.plan([{...fixtureWork,dependencies:['upstream']},{...fixtureWork,id:'upstream',actions:[],accepted:false}]);
 const lane=await f.service.claimLeader(f.a,f.projectId,'leader-pod',10000);
 await expect(f.service.assign(f.a,f.projectId,{member_id:f.team.memberId,workitem_id:'work',work_revision:1,holder:'leader-pod',leader_epoch:Number(lane.epoch),request_id:id()})).rejects.toThrow('dependencies_unaccepted');
});
test('TA-05 worker event local_seq replay dedupes and conflicting payload/gaps rejected',async()=>{
 await f.plan([fixtureWork]);await f.assigned();const lease=await f.lease();const event={local_seq:1,kind:'message_end',payload:{text:'done'}};
 expect(await f.service.ingestEvents(f.actor.tenant,'worker',lease.id,lease.claim_generation,'batch',[event])).toBe(1);
 expect(await f.service.ingestEvents(f.actor.tenant,'worker',lease.id,lease.claim_generation,'retry',[event])).toBe(1);
 await expect(f.service.ingestEvents(f.actor.tenant,'worker',lease.id,lease.claim_generation,'x',[{...event,payload:{text:'changed'}}])).rejects.toThrow('event_sequence_conflict');
 await expect(f.service.ingestEvents(f.actor.tenant,'worker',lease.id,lease.claim_generation,'x',[{...event,local_seq:3}])).rejects.toThrow('event_sequence_gap');
});
test('TA-05 webhook inbox + mailbox is atomic and payload conflicts rejected',async()=>{
 expect(await f.service.receiveWebhook(f.a,'plane','event',f.projectId,{text:'comment'},1)).toBe(true);
 expect(await f.service.receiveWebhook(f.a,'plane','event',f.projectId,{text:'comment'},1)).toBe(false);
 await expect(f.service.receiveWebhook(f.a,'plane','event',f.projectId,{text:'changed'},1)).rejects.toThrow('webhook_payload_conflict');
 expect((await f.db.query("SELECT * FROM inbox WHERE message_id='event'")).rowCount).toBe(1);
});
test('TA-05 persisted timer emits one reconciliation work item under concurrent tick',async()=>{
 await f.db.query("UPDATE timers SET next_run_at=clock_timestamp()-interval '1 second'");
 const results=await Promise.all([f.service.tickTimers(),f.service.tickTimers()]);expect(results.reduce((a,b)=>a+b,0)).toBe(1);
 expect((await f.db.query("SELECT * FROM outbox WHERE kind='ReconcileProject'")).rowCount).toBe(1);
});
test('TA-17 concurrent execution claim and heartbeat preserve one lease owner',async()=>{
 await f.plan([fixtureWork]);await f.assigned();
 const claims=await Promise.all([f.service.claimExecution(f.actor.tenant,'w1',10000),f.service.claimExecution(f.actor.tenant,'w2',10000)]);
 expect(claims.filter(Boolean)).toHaveLength(1);const lease=claims.find(Boolean)!;
 expect(await f.service.renewExecution(f.actor.tenant,lease.worker_id,lease.id,lease.claim_generation,20000)).toBeTruthy();
 await expect(f.service.renewExecution(f.actor.tenant,'imposter',lease.id,lease.claim_generation,10000)).rejects.toThrow('execution_lease_fenced');
});
test('TA-16 latest rejection cannot fall back to a previously approved plan',async()=>{
 await f.plan([fixtureWork]);await f.service.setPolicy(f.actor,f.projectId,'request_approval',1,'request-mode');
 const project=(await f.db.query('SELECT data FROM project_projections')).rows[0]!.data as ProjectProjection;
 const approval={id:id(),decision:'approved' as const,actorType:'user' as const,authorizedApprover:true,planDigest:project.plan_digest,policyVersion:2,expiresAt:Date.now()+60000,actions:['execute','save'],targets:['work','job1']};
 await f.service.approve(f.actor,f.projectId,approval,'yes');await f.service.approve(f.actor,f.projectId,{...approval,id:id(),decision:'rejected'},'no');
 await expect(f.assigned()).rejects.toThrow('approval_required');
});
test('TA-11 explicit regrant requires exact current barrier epoch and stale grant cannot undo a later revoke',async()=>{
 const barrier=await f.service.revoke(f.actor,f.projectId,'revoke1');
 const regrant=await f.service.setPolicy(f.actor,f.projectId,'request_approval',1,'regrant',{liftBarrier:true,expectedEpoch:Number(barrier.epoch)});expect(regrant.barrier).toBe(false);
 const next=await f.service.revoke(f.actor,f.projectId,'revoke2');expect(Number(next.epoch)).toBeGreaterThan(Number(barrier.epoch));
 await expect(f.service.setPolicy(f.actor,f.projectId,'request_approval',1,'regrant',{liftBarrier:true,expectedEpoch:Number(barrier.epoch)})).rejects.toThrow('revocation_epoch_changed');
 expect((await f.db.query('SELECT barrier FROM policy_projections WHERE scope=$1',[f.projectId])).rows[0]?.barrier).toBe(true);
});
test('TR-03 old direct Leader cannot forge current epoch in a still-live execution lease',async()=>{
 await f.plan([fixtureWork]);const lane=await f.service.claimLeader(f.a,f.projectId,'old-leader',60000,'direct_execution');
 await f.service.assign(f.a,f.projectId,{member_id:f.team.leaderId,workitem_id:'work',work_revision:1,holder:'old-leader',leader_epoch:Number(lane.epoch),request_id:id()});const lease=await f.lease();
 await f.db.query("UPDATE leader_sessions SET lease_deadline=clock_timestamp()-interval '1 second'");const current=await f.service.claimLeader(f.a,f.projectId,'new-leader',60000,'decision');
 const input=operationInput(lease);await expect(f.service.proposeOperation(f.actor.tenant,'worker',{...input,fence:{...input.fence,leaderEpoch:Number(current.epoch)}})).rejects.toThrow('leader_fenced');expect(f.tools.calls).toHaveLength(0);
});
test('TA-04 scheduled direct Leader keeps project lane until settled rather than handing it back at dispatch',async()=>{
 await f.plan([fixtureWork]);await f.command({kind:'AssignWorkItem',payload:{member_id:f.team.leaderId,workitem_id:'work',work_revision:1}});
 for(let i=0;i<20;i++)if(!await f.service.processOne('direct-scheduler'))break;
 const lane=(await f.db.query('SELECT * FROM leader_sessions')).rows[0]!;expect(lane.slot).toBe('direct_execution');expect(lane.holder).toBe('direct-scheduler');
 const lease=await f.lease();expect((await f.service.proposeOperation(f.actor.tenant,'worker',operationInput(lease))).disposition).toBe('confirmed');
 expect(await f.service.renewExecution(f.actor.tenant,'worker',lease.id,lease.claim_generation,60000)).toBeTruthy();
});
test('TA-17 queued lease rechecks latest approval before any inference and refreshes policy context in a new attempt',async()=>{
 await f.plan([fixtureWork]);await f.assigned();await f.service.setPolicy(f.actor,f.projectId,'request_approval',1,'narrow-policy');
 expect(await f.service.claimExecution(f.actor.tenant,'worker',60000)).toBeNull();
 const p=(await f.db.query('SELECT data FROM project_projections')).rows[0]!.data as ProjectProjection;
 await f.service.approve(f.actor,f.projectId,{id:id(),decision:'approved',actorType:'user',authorizedApprover:true,planDigest:p.plan_digest,policyVersion:2,expiresAt:Date.now()+60000,actions:['execute','save'],targets:['work','job1']},'renewed-approval');
 const lease=await f.lease();expect(lease.manifest.policy_version).toBe(2);expect(lease.manifest.attempt_epoch).toBe(2);expect((await f.db.query('SELECT * FROM members')).rowCount).toBe(2);
});
test('TA-17 non-fixture tool requires authoritative scope, budget and resource-lease projections',async()=>{
 const {HarnessService}=await import('./gateway.js');await f.plan([fixtureWork]);await f.assigned();const lease=await f.lease();
 const tools={profile:{...f.tools.profile,fixture:false},execute:f.tools.execute.bind(f.tools),reconcile:f.tools.reconcile.bind(f.tools)};
 const unavailable=new HarnessService({db:f.db,pm:f.pm,objects:f.objects,tools});await expect(unavailable.proposeOperation(f.actor.tenant,'worker',operationInput(lease))).rejects.toThrow('external_tool_admission_unverified');
 const denied=new HarnessService({db:f.db,pm:f.pm,objects:f.objects,tools,toolAdmission:{async read(){return {inScope:true,withinBudget:true,platformAllowed:true,resourceLeaseValid:false};}}});
 await expect(denied.proposeOperation(f.actor.tenant,'worker',operationInput(lease))).rejects.toThrow('outside_authorized_scope');expect(f.tools.calls).toHaveLength(0);
});
test('TA-05 same-revision authoritative poll refreshes freshness without creating a new Leader wake-up',async()=>{
 await f.db.query("UPDATE project_projections SET observed_at=clock_timestamp()-interval '1 hour',stale_reason='source_inaccessible'");
 const before=(await f.db.query('SELECT count(*)::int AS n FROM mailbox')).rows[0]?.n;const p=await f.pm.readProject(f.actor.tenant,f.projectId);expect(p).toBeTruthy();
 await f.db.transaction(c=>f.service.applyProjection(c,f.a,p!));const after=(await f.db.query('SELECT * FROM project_projections')).rows[0]!;expect(after.stale_reason).toBeNull();expect(Date.now()-new Date(String(after.observed_at)).getTime()).toBeLessThan(5000);expect((await f.db.query('SELECT count(*)::int AS n FROM mailbox')).rows[0]?.n).toBe(before);
});
test('TA-05 same source revision with different digest is quarantined rather than silently accepted',async()=>{
 const p=await f.pm.readProject(f.actor.tenant,f.projectId);await f.db.transaction(c=>f.service.applyProjection(c,f.a,{...p!,data:{...p!.data,name:'contradictory authority'}}));
 expect((await f.db.query('SELECT stale_reason FROM project_projections')).rows[0]?.stale_reason).toBe('source_revision_digest_conflict');
});
test('TR-02 missing reconciliation capability does not resolve an already uncertain write',async()=>{
 f.pm.execute=async()=>{throw new Error('response lost');};f.pm.reconcile=async()=>({status:'capability_unavailable',reason:'capability_unavailable'});
 const row=await f.command({kind:'Message',payload:{text:'uncertain write'}});expect(row.status).toBe('outcome_unknown');
 expect((await f.service.reconcileCommand(f.actor.tenant,String(row.id))).status).toBe('capability_unavailable');
 expect((await f.db.query('SELECT status FROM commands WHERE id=$1',[row.id])).rows[0]?.status).toBe('outcome_unknown');
 expect((await f.db.query('SELECT state FROM logical_effects WHERE id=$1',[row.id])).rows[0]?.state).toBe('possibly_dispatched');
});
