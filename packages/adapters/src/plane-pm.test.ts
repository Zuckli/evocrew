import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { PlaneHttpClient } from './plane-http.js';
import { PlaneNativeClient } from './plane-native.js';
import { PlanePmAdapter } from './plane-pm.js';
import type { AdapterCommand } from './ports.js';

let root:string,server:Server,pm:PlanePmAdapter;
let failProject:boolean,patches:number,version:number,commentMutatesState:boolean,failReadAfterComment:boolean,failReadAfterCreate:boolean,mutateAfterCreate:boolean,failReadAfterUpdate:boolean,mutateAfterUpdate:boolean,issueCreates:number,failNextRead:boolean,silentPatch:boolean,issue:Record<string,unknown>|null,comments:Record<string,unknown>[];
const command=(kind:string,id:string,payload:Record<string,unknown>):AdapterCommand=>({tenant:'tenant',projectId:'project',id,actor:'user',kind,payload,expectedRevision:null});
const work={id:'w1',title:'Example',revision:1,state:'ready',dependencies:[],evidence:[],accepted:false,actions:[]};
beforeEach(async()=>{
 root=await mkdtemp(join(tmpdir(),'plane-pm-'));failProject=false;patches=0;version=1;commentMutatesState=false;failReadAfterComment=false;failReadAfterCreate=false;mutateAfterCreate=false;failReadAfterUpdate=false;mutateAfterUpdate=false;issueCreates=0;failNextRead=false;silentPatch=false;issue=null;comments=[];
 server=createServer((req,res)=>{let raw='';req.on('data',b=>{raw+=b;});req.on('end',()=>{
  const body=raw?JSON.parse(raw) as Record<string,unknown>:{},path=req.url??'',method=req.method??'';res.setHeader('Content-Type','application/json');
  const send=(status:number,value:unknown)=>{res.statusCode=status;res.end(JSON.stringify(value));};
  if(path.endsWith('/projects/')&&method==='POST'){if(failProject){send(500,{});return;}send(201,{id:'plane-project',identifier:body.identifier,...body});return;}
  if(path.endsWith('/projects/')&&method==='GET'){send(200,{results:[],next_page_results:false});return;}
  if(path.endsWith('/states/')){send(200,{results:[{id:'todo',group:'unstarted'},{id:'doing',group:'started'},{id:'done',group:'completed'}]});return;}
  if(path.endsWith('/issues/')&&method==='POST'){issueCreates++;const created={id:'plane-issue',sequence_id:1,updated_at:`v${version}`,state:'todo',...body};issue={...created,updated_at:`v${++version}`,...(mutateAfterCreate?{name:'external change'}:{})};if(failReadAfterCreate){failNextRead=true;failReadAfterCreate=false;}send(201,created);return;}
  if(path.endsWith('/issues/')&&method==='GET'){send(200,{results:issue?[issue]:[],next_page_results:false});return;}
  if(path.endsWith('/comments/')&&method==='POST'){const c={id:`comment-${comments.length+1}`,...body};comments.push(c);issue={...issue,updated_at:`v${++version}`,...(commentMutatesState?{state:'manual'}:{})};if(failReadAfterComment){failNextRead=true;failReadAfterComment=false;}send(201,c);return;}
  if(path.endsWith('/comments/')&&method==='GET'){send(200,{results:comments,next_page_results:false});return;}
  if(path.includes('/issues/plane-issue/')&&method==='GET'){if(failNextRead){failNextRead=false;send(500,{});return;}send(200,issue);return;}
  if(path.includes('/issues/plane-issue/')&&method==='PATCH'){patches++;const updated={...issue,...body,updated_at:`v${++version}`};if(!silentPatch)issue={...updated,updated_at:`v${++version}`,...(mutateAfterUpdate?{name:'external change'}:{})};if(failReadAfterUpdate){failNextRead=true;failReadAfterUpdate=false;}send(200,updated);return;}
  send(404,{});
 });});server.listen(0,'127.0.0.1');await once(server,'listening');const port=(server.address() as {port:number}).port;
 const native=new PlaneNativeClient(new PlaneHttpClient({baseUrl:`http://127.0.0.1:${port}`,workspace:'lab',apiKey:'secret'}),join(root,'journal'));
 pm=new PlanePmAdapter(native,join(root,'authority'),join(root,'mirror'));
});
afterEach(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});});
const create=()=>pm.execute(command('CreateProject','create',{user_choice:'new',team_id:'team',name:'harness project'}));
const plan=()=>pm.execute(command('RevisePlan','plan',{workitems:[work]}));

test('failed Plane write preserves confirmed local authority and exposes a durable retry cursor',async()=>{
 failProject=true;expect(await create()).toMatchObject({status:'confirmed',receipt:{authority:'harness-local',plane_view:{status:'lagging'}}});
 expect(await pm.flush()).toBe(0);const lag=await pm.viewStatus('tenant','project');expect(lag).toMatchObject({status:'outcome_unknown',reason:'plane_server_uncertain',pending:1});expect(lag.retry_cursor).toBeTruthy();
 expect((await pm.readProject('tenant','project'))?.data).toMatchObject({name:'harness project',lifecycle:'active'});
 const restarted=new PlanePmAdapter(pm.native,join(root,'authority'),join(root,'mirror'));expect(await restarted.viewStatus('tenant','project')).toEqual(lag);expect((await restarted.readProject('tenant','project'))?.data.name).toBe('harness project');
});

test('local plan is mirrored with its digest, result evidence and accepted status',async()=>{
 await create();const planned=await plan();expect(planned.status).toBe('confirmed');expect(await pm.flush()).toBe(3);
 expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'synced',plane_project_id:'plane-project'});const projection=await pm.readProject('tenant','project');
 expect(issue?.description_html).toContain(projection!.data.plan_digest);expect(issue?.state).toBe('todo');
 await pm.execute(command('RecordResult','result',{workitem_id:'w1',attempt_id:'attempt',evidence:['snapshot:proof'],leader_accepted:true}));await pm.execute(command('AcceptProject','accept',{evidence:['snapshot:proof']}));
 expect(await pm.flush()).toBe(3);expect(issue?.state).toBe('done');expect(comments).toHaveLength(2);expect(JSON.stringify(comments)).toContain('snapshot:proof');expect(JSON.stringify(comments)).toContain('accepted project');expect((await pm.readProject('tenant','project'))?.data.lifecycle).toBe('accepted');
});

test('one workitem that cannot land does not block the rest of its project queue',async()=>{
 await create();
 // Only the first issue creation gets an external edit: its mirror task settles `conflict`, w2 must still be created.
 mutateAfterCreate=true;
 await pm.execute(command('RevisePlan','plan',{workitems:[{...work,id:'w1'},{...work,id:'w2'}]}));
 await pm.flush();
 expect(issueCreates).toBe(2);
 expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'conflict'});
 // The conflicted task is retried with backoff, never re-attempted in a tight loop.
 const creates=issueCreates;await pm.flush();expect(issueCreates).toBe(creates);
});

test('an external version change blocks a subsequent mirror update without rolling back a local result',async()=>{
 await create();await plan();await pm.flush();issue={...issue,updated_at:'external-v99',state:'doing'};
 expect(await pm.execute(command('RecordResult','result',{workitem_id:'w1',attempt_id:'attempt',evidence:['snapshot:proof'],leader_accepted:true}))).toMatchObject({status:'confirmed'});
 const before=patches;await pm.flush();expect(patches).toBe(before);expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'conflict',reason:'plane_revision_conflict'});expect((await pm.readProject('tenant','project'))?.data.workitems[0]?.accepted).toBe(true);
});

test('polling records external state and comments without changing local plan or approvals and deduplicates observations',async()=>{
 await create();await plan();await pm.flush();const before=(await pm.readProject('tenant','project'))!.data;
 issue={...issue,updated_at:'external-v3',state:'doing'};comments.push({id:'human-comment',comment_html:'<p>human change</p>'});
 const events=await pm.pollExternal();expect(events.map(e=>e.kind).sort()).toEqual(['comment','state']);expect(events.find(e=>e.kind==='comment')?.data.comment_html).toContain('human change');expect((await pm.readProject('tenant','project'))!.data).toEqual(before);
 for(const event of events)await pm.ackExternal(event.id);expect(await pm.pollExternal()).toEqual([]);
});

test('reconciling a locally committed command reconstructs its missing mirror task',async()=>{
 const c=command('CreateProject','create',{user_choice:'new',team_id:'team',name:'harness project'});expect((await pm.authority.execute(c)).status).toBe('confirmed');expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'synced',pending:0});
 expect(await pm.reconcile(c)).toMatchObject({status:'confirmed',receipt:{plane_view:{status:'lagging'}}});expect(await pm.flush()).toBe(1);expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'synced',plane_project_id:'plane-project'});
});

test('a lost post-comment read is retried without posting the same comment twice',async()=>{
 await create();await plan();await pm.flush();failReadAfterComment=true;
 await pm.execute(command('RecordResult','result',{workitem_id:'w1',attempt_id:'attempt',evidence:['snapshot:proof'],leader_accepted:true}));
 await pm.flush();expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'outcome_unknown',reason:'plane_comment_post_read_unavailable'});expect(comments).toHaveLength(1);
 await pm.flush();expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'synced'});expect(comments).toHaveLength(1);expect(issue?.state).toBe('done');
});

test('a concurrent external edit during a comment blocks subsequent state overwrite',async()=>{
 await create();await plan();await pm.flush();commentMutatesState=true;
 await pm.execute(command('RecordResult','result',{workitem_id:'w1',attempt_id:'attempt',evidence:['snapshot:proof'],leader_accepted:true}));
 const before=patches;await pm.flush();expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'conflict',reason:'plane_external_change_after_comment'});expect(patches).toBe(before);expect(issue?.state).toBe('manual');expect(comments).toHaveLength(1);
});

test('a post-create read failure does not create a second issue when synchronization resumes',async()=>{
 await create();await pm.flush();failReadAfterCreate=true;await plan();await pm.flush();
 expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'outcome_unknown',reason:'plane_issue_post_create_read_unavailable'});expect(issueCreates).toBe(1);
 await pm.flush();expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'synced'});expect(issueCreates).toBe(1);expect(issue?.state).toBe('todo');
});

test('an external edit after creation is detected before accepting a new write baseline',async()=>{
 await create();await pm.flush();mutateAfterCreate=true;await plan();await pm.flush();
 expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'conflict',reason:'plane_issue_changed_after_create'});expect(patches).toBe(0);expect(issue?.name).toBe('external change');
});

test('a post-update read failure resumes from the confirmed PATCH without repeating it',async()=>{
 await create();await pm.flush();failReadAfterUpdate=true;await plan();await pm.flush();
 expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'outcome_unknown',reason:'plane_issue_post_update_read_unavailable'});expect(patches).toBe(1);
 await pm.flush();expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'synced'});expect(patches).toBe(1);
});

test('an external edit after a PATCH prevents adopting a changed version',async()=>{
 await create();await pm.flush();mutateAfterUpdate=true;await plan();await pm.flush();
 expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'conflict',reason:'plane_issue_changed_after_update'});expect(patches).toBe(1);expect(issue?.name).toBe('external change');
});

test('a 200 that silently ignores a plan write is a conflict, never success, and is not retried',async()=>{
 await create();await plan();await pm.flush();expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'synced'});
 silentPatch=true;
 const before=patches;
 await pm.execute(command('RecordResult','result',{workitem_id:'w1',attempt_id:'attempt',evidence:['snapshot:proof'],leader_accepted:true}));
 expect(await pm.flush()).toBe(1);
 expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'conflict',reason:'plane_issue_changed_after_update'});
 expect(patches).toBe(before+1);expect(issue?.state).toBe('todo');expect((await pm.readProject('tenant','project'))?.data.lifecycle).toBe('active');
 await pm.flush();expect(patches).toBe(before+1);
});

test('Plane profile distinguishes unverified external capabilities from a loaded observation',async()=>{
 expect(pm.profile).toMatchObject({backend:'plane',authority:'harness-local',evidenceDate:'unverified',planeIdempotency:'unverified'});
 const {writeFile}=await import('node:fs/promises');const profilePath=join(root,'profile');
 await writeFile(profilePath,JSON.stringify({schema_version:1,backend:'plane',workspace:'lab',observed_at:'2026-11-07T03:56:05.654Z',observations:[{capability:'time_entries',reason:'capability_unavailable',http_status:404},{capability:'project_name_hyphen',reason:'naming_constraint',http_status:400}]}));
 await pm.native.loadCapabilities(profilePath);const observed=new PlanePmAdapter(pm.native,join(root,'other-authority'),join(root,'other-mirror'));
 expect(observed.profile).toMatchObject({evidenceDate:'2026-11-07T03:56:05.654Z',unavailableCapabilities:['time_entries'],namingConstraints:[{capability:'project_name_hyphen',reason:'naming_constraint',http_status:400}]});
});

test('a project mirror task stuck in 409 conflict self-heals on flush and unblocks downstream issues',async()=>{
 await create();
 await plan();
 // Simulate a legacy 409 project-name conflict persisted before auto-disambiguation existed.
 await pm.mirror.update(async state=>{
  const projTask=state.tasks.find(t=>t.kind==='project');
  if(projTask){projTask.state='conflict';projTask.http_status=409;projTask.reason='plane_revision_conflict';}
 });
 expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'conflict',reason:'plane_revision_conflict',plane_project_id:null});
 // Flushing must retry the 409 project task and subsequently sync the pending issue and plan update.
 expect(await pm.flush()).toBe(3);
 expect(await pm.viewStatus('tenant','project')).toMatchObject({status:'synced',plane_project_id:'plane-project',pending:0});
 expect(issue?.state).toBe('todo');
});

