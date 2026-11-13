import { afterAll, beforeAll, expect, test } from 'vitest';
import { id, updateRevision, claimOutbox, finishOutbox, appendOutbox } from './index.js';
import { Repository } from './repository.js';
import { destroyTestDatabase, testDatabase } from './testing.js';
import type { ProjectProjection } from '@harness/contracts';
const db=testDatabase(),repo=new Repository(db),a={tenant:'t',actor:'user',correlation:'r'};
let team: Awaited<ReturnType<Repository['createTeam']>>;
const project: ProjectProjection={name:'Test',lifecycle:'active',plan_digest:'p1',plan_revision:1,workitems:[],assets:[],risks:[],messages:[],acceptance:[]};
beforeAll(async()=>{await db.migrate();team=await repo.createTeam(a,'Team');await repo.observeProject(a,'p',team.teamId,1,project,{backend:'fixture',workspace:'t',type:'project',id:'p'});});
afterAll(async()=>{await destroyTestDatabase(db);});
test('TA-17 migration up is idempotent and down/up really executes on isolated schema',async()=>{
  await db.migrate(); expect((await db.query('SELECT version FROM schema_migrations')).rows).toEqual([{version:1},{version:2},{version:3},{version:4},{version:5},{version:6},{version:7},{version:8},{version:9},{version:10},{version:11},{version:12},{version:13},{version:14},{version:15},{version:16},{version:17},{version:18}]);
  const other=testDatabase();try {await other.migrate();await other.migrate('down'); expect((await other.query('SELECT to_regclass($1) AS name',[`${other.schema}.commands`])).rows[0]?.name).toBeNull();await other.migrate();expect((await other.query('SELECT version FROM schema_migrations')).rowCount).toBe(18);}finally {await destroyTestDatabase(other);}
});
test('TA-02 fixed team leader identity and single Leader enforced by database',async()=>{
  await expect(db.query("INSERT INTO members(tenant_id,id,team_id,role,actor_id,correlation_id) VALUES('t',$1,$2,'leader','u','r')",[id(),team.teamId])).rejects.toMatchObject({code:'23505'});
  await expect(db.query("UPDATE teams SET leader_id=$1 WHERE tenant_id='t' AND id=$2",[team.memberId,team.teamId])).rejects.toMatchObject({code:'23514'});
});
test('TA-02/TR-01 memory and fork snapshot immutable, concurrent fork key stable',async()=>{
  const memory=await repo.publishMemory(a,team.memberId,null,{predecessor:null,entries:[{source:'visible',text:'lesson'},{source:'private',text:'secret'}]});
  const results=await Promise.all([repo.fork(a,team.memberId,team.teamId,'fork1',['visible']),repo.fork(a,team.memberId,team.teamId,'fork1',['visible'])]);
  expect(results[0]?.id).toBe(results[1]?.id);
  await expect(db.query("UPDATE memory_entries SET data='{}' WHERE tenant_id='t' AND id=$1",[memory])).rejects.toMatchObject({code:'23514'});
  await expect(db.query("DELETE FROM branch_snapshots WHERE tenant_id='t'")).rejects.toMatchObject({code:'23514'});
  await expect(repo.publishMemory(a,team.memberId,null,{predecessor:null,entries:[]})).rejects.toThrow('memory_revision_conflict');
  const s=await db.query('SELECT data FROM branch_snapshots'); expect((s.rows[0]?.data as {entries:unknown[]}).entries).toHaveLength(1);
});
test('RV-01 concurrent business reservations succeed on same member while evolution reservations serialize, work owner stays unique and roles cannot be forged',async()=>{
  const b={id:id(),memberId:team.memberId,projectId:'p',workitemId:'w',workRevision:1,generation:1,role:'member' as const,state:'reserved' as const};
  // Same member can hold multiple concurrent business workitem bindings
  const bizResults=await Promise.allSettled([repo.reserve(a,b),repo.reserve(a,{...b,id:id(),workitemId:'w2'})]);
  expect(bizResults.filter(r=>r.status==='fulfilled')).toHaveLength(2);
  // Same member can only hold ONE concurrent personal evolution binding (__reflect__ / __fail_reflect__ / __merge__)
  const evoResults=await Promise.allSettled([
    repo.reserve(a,{...b,id:id(),workitemId:'__reflect__:w:a1'}),
    repo.reserve(a,{...b,id:id(),workitemId:'__merge__:g1'}),
  ]);
  expect(evoResults.filter(r=>r.status==='fulfilled')).toHaveLength(1);
  const active=(await db.query("SELECT * FROM bindings WHERE workitem_id='w'")).rows[0]!;
  await expect(repo.reserve(a,{...b,id:id(),memberId:team.leaderId,role:'leader',workitemId:String(active.workitem_id)})).rejects.toMatchObject({code:'23505'});
  await expect(repo.reserve(a,{...b,id:id(),role:'leader',workitemId:'fake'})).rejects.toMatchObject({code:'23514'});
  const [a1,a2]=await Promise.all([repo.recoverAttempt(a,String(active.id)),repo.recoverAttempt(a,String(active.id))]);
  expect(new Set([a1.epoch,a2.epoch]).size).toBe(2);
  expect((await db.query('SELECT * FROM attempts WHERE writable')).rowCount).toBe(1);
  expect((await db.query('SELECT * FROM members WHERE id=$1',[team.memberId])).rowCount).toBe(1);
});
test('TA-05 optimistic revision conflict rolls back losing update',async()=>{
  const results=await Promise.allSettled([db.transaction(c=>updateRevision(c,'project_projections','t','p',1,{stale_reason:'a'})),db.transaction(c=>updateRevision(c,'project_projections','t','p',1,{stale_reason:'b'}))]);
  expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1); expect(results.filter(r=>r.status==='rejected')).toHaveLength(1);
  expect((await db.query("SELECT revision FROM project_projections WHERE id='p'")).rows[0]?.revision).toBe(2);
});
test('TA-05 stale PM revisions do not roll projection backward',async()=>{
  expect(await repo.observeProject(a,'p',team.teamId,2,{...project,name:'new'},{backend:'fixture',id:'p'})).toBe(true);
  expect(await repo.observeProject(a,'p',team.teamId,1,project,{backend:'fixture',id:'p'})).toBe(false);
  expect(((await db.query("SELECT data FROM project_projections WHERE id='p'")).rows[0]?.data as ProjectProjection).name).toBe('new');
});
test('TA-05 outbox atomic SKIP LOCKED claims and fenced acknowledgement',async()=>{
  await db.query('DELETE FROM outbox'); await db.transaction(c=>appendOutbox(c,a,'p',1,'PMCommand',{id:'cmd'}));
  const results=await Promise.all([claimOutbox(db,'pod1'),claimOutbox(db,'pod2')]); expect(results.filter(Boolean)).toHaveLength(1);
  const row=results.find(Boolean)!; const owner=String(row.claimed_by);
  await expect(finishOutbox(db,row,'wrong','done')).rejects.toThrow('outbox_claim_fenced');
  await finishOutbox(db,row,owner,'done'); expect((await db.query("SELECT * FROM outbox WHERE state='done'")).rowCount).toBe(1);
});
test('TA-05 inbox stable event key and timer rows persist',async()=>{
  const sql="INSERT INTO inbox(tenant_id,source,message_id,project_id,payload_digest,payload,actor_id,correlation_id) VALUES('t','pm','evt','p','d','{}','u','r')";
  await db.query(sql); await expect(db.query(sql)).rejects.toMatchObject({code:'23505'});
  await db.query("INSERT INTO timers(tenant_id,id,kind,payload,next_run_at,actor_id,correlation_id) VALUES('t','timer','reconcile','{}',clock_timestamp(),'u','r')");
  expect((await db.query('SELECT * FROM timers')).rowCount).toBe(1);
});

test('TA-02 member role, team and ancestry cannot be rewritten underneath a fixed Leader or fork',async()=>{
 await expect(db.query("UPDATE members SET role='member' WHERE tenant_id='t' AND id=$1",[team.leaderId])).rejects.toMatchObject({code:'23514'});
 const other=await repo.createTeam(a,'Other team');await expect(db.query("UPDATE members SET team_id=$1 WHERE tenant_id='t' AND id=$2",[other.teamId,team.memberId])).rejects.toMatchObject({code:'23514'});
 await expect(repo.fork(a,team.memberId,other.teamId,'fork1',['visible'])).rejects.toThrow('fork_key_payload_conflict');
});

test('TA-17 schema cleanup drains an active transaction before removing its tables',async()=>{
 const other=testDatabase();await other.migrate();let entered!:()=>void,release!:()=>void;
 const started=new Promise<void>(r=>{entered=r;}),gate=new Promise<void>(r=>{release=r;});
 const active=other.transaction(async c=>{await c.query('SELECT * FROM members');entered();await gate;await c.query('SELECT * FROM outbox');});
 await started;const removing=destroyTestDatabase(other);release();await Promise.all([active,removing]);
 expect((await db.query('SELECT to_regclass($1) AS name',[`${other.schema}.members`])).rows[0]?.name).toBeNull();
});

test('WBS-1.2 migration 008 down restores the exact 007 shape and up re-applies only 008',async()=>{
 const other=testDatabase(),columnsOf=async()=> (await other.query("SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='decisions'",[other.schema])).rows.map(r=>String(r.column_name));
 try {
  await other.migrate();
  await other.migrate('down',7);
  expect((await other.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map(r=>Number(r.version))).toEqual([1,2,3,4,5,6,7]);
  expect((await other.query('SELECT to_regclass($1) AS name',[`${other.schema}.approval_requests`])).rows[0]?.name).toBeNull();
  expect((await other.query('SELECT to_regclass($1) AS name',[`${other.schema}.public_stream_events`])).rows[0]?.name).toBeNull();
  const restored=await columnsOf();
  expect(restored).not.toContain('applied_at');expect(restored).not.toContain('attempts');expect(restored).not.toContain('unknown_state');
  expect(restored).toContain('application_error');
  await other.migrate('up',8);
  expect(await columnsOf()).toEqual(expect.arrayContaining(['attempts','applied_at','application_error','unknown_state']));
  await other.migrate();
  expect((await other.query('SELECT version FROM schema_migrations')).rowCount).toBe(18);
 } finally { await destroyTestDatabase(other); }
});

test('WBS-1.2 approval_requests state machine is requested → presented → approved/rejected only',async()=>{
 const request=await repo.recordApprovalRequest(a,{projectId:'p',workitemId:'w',planDigest:'d1',actions:['deploy'],targets:['job'],expiresAt:Date.now()+600000});
 expect(request.state).toBe('requested');
 await expect(repo.decideApprovalRequest(a,String(request.id),'approved')).rejects.toThrow('approval_request_not_presented');
 await expect(repo.decideApprovalRequest(a,String(request.id),'rejected',{reason:'no'})).rejects.toThrow('approval_request_not_presented');
 expect((await repo.recordApprovalRequest(a,{id:String(request.id),projectId:'p',workitemId:'w',planDigest:'d1',actions:['deploy'],targets:['job'],expiresAt:Date.now()+600000})).state).toBe('requested');
 await expect(repo.recordApprovalRequest(a,{id:String(request.id),projectId:'p',planDigest:'d2',actions:['deploy'],targets:['job'],expiresAt:Date.now()+600000})).rejects.toThrow('approval_request_conflict');
 await expect(repo.decideApprovalRequest(a,'missing-request','approved')).rejects.toThrow('approval_request_not_found');
 expect((await repo.presentApprovalRequest(a,String(request.id),{summary:'deploy one job'})).state).toBe('presented');
 expect((await repo.presentApprovalRequest(a,String(request.id),{summary:'deploy one job'})).state).toBe('presented');
 expect((await repo.decideApprovalRequest(a,String(request.id),'approved')).state).toBe('approved');
 await expect(repo.decideApprovalRequest(a,String(request.id),'rejected',{reason:'later'})).rejects.toThrow('approval_request_state_invalid');
 await expect(repo.presentApprovalRequest(a,String(request.id),{summary:'again'})).rejects.toThrow('approval_request_state_invalid');
 const rejecting=await repo.recordApprovalRequest(a,{projectId:'p',planDigest:'d3',actions:['deploy'],targets:['job'],expiresAt:Date.now()+600000});
 await repo.presentApprovalRequest(a,String(rejecting.id),{summary:'plan'});
 await expect(repo.decideApprovalRequest(a,String(rejecting.id),'rejected')).rejects.toThrow('approval_reason_required');
 expect((await repo.decideApprovalRequest(a,String(rejecting.id),'rejected',{reason:'scope too wide'})).state).toBe('rejected');
});

test('WBS-1.2 approval_requests cannot be approved after expiry, even when already presented',async()=>{
 const expired=await repo.recordApprovalRequest(a,{projectId:'p',planDigest:'d-expiry',actions:['deploy'],targets:['job'],expiresAt:Date.now()+600000});
 await repo.presentApprovalRequest(a,String(expired.id),{summary:'plan'});
 await db.query("UPDATE approval_requests SET expires_at=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND id=$2",['t',expired.id]);
 await expect(repo.decideApprovalRequest(a,String(expired.id),'approved')).rejects.toThrow('approval_request_expired');
 expect((await db.query('SELECT state FROM approval_requests WHERE tenant_id=$1 AND id=$2',['t',expired.id])).rows[0]?.state).toBe('expired');
 await expect(repo.presentApprovalRequest(a,String(expired.id),{summary:'plan'})).rejects.toThrow('approval_request_expired');
 await expect(repo.recordApprovalRequest(a,{projectId:'p',planDigest:'d-past',actions:['deploy'],targets:['job'],expiresAt:Date.now()-1000})).rejects.toThrow('approval_expiry_invalid');
});

test('WBS-1.2 public_stream_events stays monotonic and gapless under concurrent appends',async()=>{
 const projectId='stream-project';
 const seqs=await Promise.all(Array.from({length:24},(_,index)=>repo.appendPublicEvent(a,projectId,'tool.started',{index})));
 expect([...seqs].sort((left,right)=>left-right)).toEqual(Array.from({length:24},(_,index)=>index+1));
 const page=await repo.readPublicEvents('t',projectId,0,10);
 expect(page.items.map(row=>row.seq)).toEqual([1,2,3,4,5,6,7,8,9,10]);
 expect(page.max_seq).toBe(24);
 expect((await repo.readPublicEvents('t',projectId,20,10)).items.map(row=>row.seq)).toEqual([21,22,23,24]);
 expect(await repo.readPublicEvents('t','unknown-project',0,10)).toEqual({items:[],max_seq:0});
 await expect(repo.readPublicEvents('t',projectId,-1,10)).rejects.toThrow('public_stream_cursor_invalid');
});

test('WBS-1.2 decision application persists applied/unknown/not-applied without contradictions',async()=>{
 const seed=async(decisionId:string,seq:number)=>{
  await db.query("INSERT INTO conversations(tenant_id,id,title,created_by,client_conversation_id,idempotency_key,create_digest) VALUES('t','c-008','t','u','client-008','key-008','digest-008') ON CONFLICT DO NOTHING");
  await db.query("INSERT INTO conversation_commands(tenant_id,id,conversation_id,actor_id,idempotency_key,payload_digest,status) VALUES('t','cmd-008','c-008','u','cmd-key-008','payload-008','confirmed') ON CONFLICT DO NOTHING");
  await db.query("INSERT INTO conversation_messages(tenant_id,id,conversation_id,seq,role,content,client_message_id,command_id,idempotency_key,payload_digest) VALUES('t',$1,'c-008',$2,'user','hello',$1,'cmd-008',$1,'payload-008') ON CONFLICT DO NOTHING",[`msg-${decisionId}`,seq]);
  await db.query(`INSERT INTO decisions(tenant_id,id,conversation_id,message_id,actor,intent,decision,rationale,confidence,requires_user_confirm) VALUES('t',$1,'c-008',$2,'u','deliver_project','new_project','r',0.6,false) ON CONFLICT DO NOTHING`,[decisionId,`msg-${decisionId}`]);
 };
 await seed('dec-applied',1);await seed('dec-unknown',2);await seed('dec-failed',3);
 const applied=await repo.setDecisionApplication(a,'dec-applied',{attempts:2,applied_at:new Date(),application_error:null,unknown_state:false});
 expect(applied).toMatchObject({attempts:2,unknown_state:false,application_error:null});expect(applied.applied_at).toBeInstanceOf(Date);
 const unknown=await repo.setDecisionApplication(a,'dec-unknown',{attempts:1,applied_at:null,application_error:'outcome_unknown',unknown_state:true});
 expect(unknown).toMatchObject({attempts:1,applied_at:null,application_error:'outcome_unknown',unknown_state:true});
 const failed=await repo.setDecisionApplication(a,'dec-failed',{attempts:1,applied_at:null,application_error:'project_creation_forbidden',unknown_state:false});
 expect(failed).toMatchObject({attempts:1,applied_at:null,application_error:'project_creation_forbidden',unknown_state:false});
 await expect(repo.setDecisionApplication(a,'dec-applied',{attempts:1,applied_at:new Date(),application_error:'boom',unknown_state:false})).rejects.toThrow('decision_application_conflict');
 await expect(repo.setDecisionApplication(a,'dec-applied',{attempts:1,applied_at:new Date(),application_error:null,unknown_state:true})).rejects.toThrow('decision_application_conflict');
 await expect(repo.setDecisionApplication(a,'dec-applied',{attempts:0,applied_at:null,application_error:null,unknown_state:false})).rejects.toThrow('decision_attempts_invalid');
 await expect(repo.setDecisionApplication(a,'missing-decision',{attempts:1,applied_at:null,application_error:null,unknown_state:false})).rejects.toThrow('decision_not_found');
 await expect(db.query("UPDATE decisions SET applied_at=clock_timestamp(),unknown_state=true WHERE tenant_id='t' AND id='dec-failed'")).rejects.toMatchObject({code:'23514'});
});
