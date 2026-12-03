import { randomUUID } from 'node:crypto';
const base=process.env.SMOKE_URL??'http://127.0.0.1:4100',token=process.env.SMOKE_TOKEN??'demo-user-token';
if(!new URL(base).hostname.match(/^(127\.0\.0\.1|localhost)$/))throw new Error('smoke demo is restricted to loopback');
const projectId=`smoke-${randomUUID()}`;let n=0;
async function call(method,path,body){const r=await fetch(base+path,{method,headers:{authorization:`Bearer ${token}`,'idempotency-key':`${projectId}-${++n}`,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(10000)});const data=await r.json();if(!r.ok)throw new Error(`${r.status} ${JSON.stringify(data)}`);return data;}
async function until(run,predicate){const deadline=Date.now()+15000;while(Date.now()<deadline){const value=await run();if(predicate(value))return value;await new Promise(r=>setTimeout(r,200));}throw new Error('smoke outcome timed out; inspect persisted state');}
async function command(kind,payload){const c=await call('POST',`/v1/projects/${projectId}/commands`,{kind,payload});return until(()=>call('GET',c.status_url),row=>{if(['rejected','conflict','outcome_unknown'].includes(row.status))throw new Error(JSON.stringify(row));return row.status==='confirmed';});}
const teams=await call('GET','/v1/teams');if(!teams[0])throw new Error('demo team missing');
await command('CreateProject',{name:'自动验收演示（fixture）',user_choice:'new',team_id:teams[0].id});
const workId='smoke-report';await command('RevisePlan',{workitems:[{id:workId,title:'本地执行与持久结算验证',revision:1,state:'ready',dependencies:[],actions:[],evidence:[],accepted:false}]});
await call('POST',`/v1/policies/${projectId}`,{mode:'request_approval',expected_version:0});let snapshot=await call('GET',`/v1/projects/${projectId}`);
await call('POST',`/v1/projects/${projectId}/approvals`,{plan_digest:snapshot.project.data.plan_digest,policy_version:1,decision:'approved',expires_at:Date.now()+600000,actions:['execute'],targets:[workId]});
const member=snapshot.members.find(m=>m.role==='member'&&!snapshot.bindings.some(b=>b.member_id===m.id&&b.state!=='released'));
await command('AssignWorkItem',{workitem_id:workId,work_revision:1,member_id:member.id});snapshot=await until(()=>call('GET',`/v1/projects/${projectId}`),s=>s.attempts.some(a=>a.phase==='succeeded'));
const attempt=snapshot.attempts.find(a=>a.phase==='succeeded');if(!attempt.snapshot_ref)throw new Error('settled snapshot missing');
await command('RegisterAsset',{asset_id:`asset-${projectId}`,name:'演示会话快照',version:'v1',validation:'V1',verified:true,object_ref:attempt.snapshot_ref.key});
await command('RecordResult',{attempt_id:attempt.id,workitem_id:workId,evidence:attempt.recovery_cursor.evidence,leader_accepted:true});
await command('AcceptProject',{evidence:attempt.recovery_cursor.evidence});const final=await call('GET',`/v1/projects/${projectId}`);
if(final.project.data.lifecycle!=='accepted'||final.project.data.assets.length!==1||final.bindings.some(b=>b.state!=='released'))throw new Error('final domain invariant failed');
console.log(JSON.stringify({project_id:projectId,phase:'accepted',snapshot_generation:attempt.snapshot_ref.generation,registered_assets:final.project.data.assets.length,members_retained:final.members.length,fixture:true},null,2));
