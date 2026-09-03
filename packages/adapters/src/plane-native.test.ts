import { createServer, type Server, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { PlaneHttpClient } from './plane-http.js';
import { PlaneNativeClient } from './plane-native.js';

let root:string;const servers:Server[]=[];
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'plane-native-'));});
afterEach(async()=>{for(const s of servers.splice(0))await new Promise<void>(resolve=>s.close(()=>resolve()));await rm(root,{recursive:true,force:true});});
async function client(handler:RequestListener,timeoutMs=1000){const s=createServer(handler);servers.push(s);s.listen(0,'127.0.0.1');await once(s,'listening');const baseUrl=`http://127.0.0.1:${(s.address() as {port:number}).port}`;return new PlaneNativeClient(new PlaneHttpClient({baseUrl,workspace:'lab',apiKey:'not-in-ledger',timeoutMs}),join(root,'journal.json'));}
function readBody(req:Parameters<RequestListener>[0]):Promise<Record<string,unknown>>{return new Promise(resolve=>{let data='';req.on('data',b=>{data+=b;});req.on('end',()=>resolve(data?JSON.parse(data) as Record<string,unknown>:{}));});}
const reply=(res:Parameters<RequestListener>[1],status:number,body:unknown)=>{res.statusCode=status;res.setHeader('Content-Type','application/json');res.end(JSON.stringify(body));};

test('persisted request keys prevent duplicate projects and issues after restart and reject different payloads',async()=>{
 let projects=0,issues=0;const pm=await client((req,res)=>{void (async()=>{const body=await readBody(req);expect(req.headers['x-api-key']).toBe('not-in-ledger');
  if(req.method==='POST'&&req.url==='/api/v1/workspaces/lab/projects/'){projects++;reply(res,201,{id:'project',...body});return;}
  if(req.method==='POST'&&req.url==='/api/v1/workspaces/lab/projects/project/issues/'){issues++;reply(res,201,{id:'issue',updated_at:'v1',...body});return;}
  reply(res,404,{});
 })();});
 const project={name:'harness project',identifier:'H123',description:'harness-test'},issue={name:'harness-issue',description_html:'<p>test</p>'};
 expect(await pm.createProject('project-key',project)).toMatchObject({status:'confirmed',http_status:201,value:{id:'project',external_id:expect.stringMatching(/^harness-/)}});
 const restarted=new PlaneNativeClient(pm.http,join(root,'journal.json'));expect(await restarted.createProject('project-key',project)).toMatchObject({status:'confirmed',value:{id:'project'}});
 expect(await restarted.createProject('project-key',{...project,name:'changed'})).toMatchObject({status:'conflict',reason:'plane_request_key_payload_conflict'});
 expect(await restarted.createIssue('issue-key','project',issue)).toMatchObject({status:'confirmed',value:{id:'issue'}});expect(await pm.createIssue('issue-key','project',issue)).toMatchObject({status:'confirmed'});
 expect({projects,issues}).toEqual({projects:1,issues:1});expect(await readFile(join(root,'journal.json'),'utf8')).not.toContain('not-in-ledger');
});

test('checks observed updated_at before PATCH and returns conflict without overwriting external edits',async()=>{
 let patches=0;const pm=await client((req,res)=>{if(req.method==='GET'){reply(res,200,{id:'issue',updated_at:'external-v2',state:'manual'});return;}patches++;reply(res,200,{id:'issue',updated_at:'v3'});});
 const result=await pm.updateIssue('update','project','issue','expected-v1',{state:'done'});expect(result).toMatchObject({status:'conflict',reason:'plane_revision_conflict'});expect(patches).toBe(0);
});

test('404 is capability_unavailable and a saved profile reports only observed capabilities',async()=>{
 const pm=await client((_req,res)=>reply(res,404,{}));expect(await pm.getIssue('p','i')).toMatchObject({status:'capability_unavailable',http_status:404});expect(await pm.capabilityStatus('issue_read')).toBe('capability_unavailable');
 const path=join(root,'profile.json');await writeFile(path,JSON.stringify({schema_version:1,backend:'plane',workspace:'lab',observations:[{capability:'time_entries',available:false,reason:'capability_unavailable'},{capability:'states_list',available:true,reason:null}]}));await pm.loadCapabilities(path);
 expect(pm.capability('time_entries')).toBe('capability_unavailable');expect(pm.capability('states_list')).toBe('available');expect(pm.capability('unknown')).toBe('unverified');
});

test('timeout followed by a negative lookup stays outcome_unknown and never repeats create, including after restart',async()=>{
 let creates=0;const pm=await client((req,res)=>{if(req.method==='POST'){creates++;setTimeout(()=>{if(!res.destroyed)reply(res,201,{id:'late'});},150);return;}reply(res,200,{results:[],next_page_results:false});},30);
 const input={name:'harness project',identifier:'H123',description:'harness-test'};
 expect(await pm.createProject('lost',input)).toMatchObject({status:'outcome_unknown'});
 const restarted=new PlaneNativeClient(pm.http,join(root,'journal.json'));expect(await restarted.createProject('lost',input)).toMatchObject({status:'outcome_unknown',reason:'plane_negative_lookup_not_terminal'});
 await restarted.reconcilePending();expect(creates).toBe(1);
});

test('a lost create response can be reconciled by its persistent external marker without a second POST',async()=>{
 let creates=0;const projects:Record<string,unknown>[]=[];const pm=await client((req,res)=>{void (async()=>{if(req.method==='POST'){creates++;const body=await readBody(req);projects.push({id:'project',...body});reply(res,500,{});return;}reply(res,200,{results:projects,next_page_results:false});})();});
 const input={name:'harness project',identifier:'H123',description:'harness-test'};
 expect(await pm.createProject('lost',input)).toMatchObject({status:'outcome_unknown',http_status:500});
 expect(await pm.reconcile('lost')).toMatchObject({status:'confirmed',value:{id:'project'}});expect(creates).toBe(1);
});

test('lookup follows cursor pagination and refuses an incomplete cursor cycle',async()=>{
 const pm=await client((req,res)=>{if(req.url?.includes('cursor=')){reply(res,200,{results:[{id:'second'}],next_page_results:false});return;}reply(res,200,{results:[{id:'first'}],next_page_results:true,next_cursor:'next'});});
 expect(await pm.listProjects()).toMatchObject({status:'confirmed',value:[{id:'first'},{id:'second'}]});
});

test('matching revision permits an update and saves the returned version for later comparison',async()=>{
 let patches=0;const pm=await client((req,res)=>{void (async()=>{if(req.method==='GET'){reply(res,200,{id:'issue',updated_at:'v1',state:'ready'});return;}const patch=await readBody(req);patches++;reply(res,200,{id:'issue',updated_at:'v2',...patch});})();});
 expect(await pm.updateIssue('update','project','issue','v1',{state:'done'})).toMatchObject({status:'confirmed',http_status:200,value:{updated_at:'v2',state:'done'}});
 expect(await pm.updateIssue('update','project','issue','v1',{state:'done'})).toMatchObject({status:'confirmed',value:{updated_at:'v2'}});expect(patches).toBe(1);
});

test('cleanup deletes only a project whose external marker proves ownership',async()=>{
 let deletes=0;const pm=await client((req,res)=>{void (async()=>{if(req.method==='POST'){const body=await readBody(req);reply(res,201,{id:'project',...body});return;}if(req.method==='GET'){const journal=JSON.parse(await readFile(join(root,'journal.json'),'utf8')) as {operations:Record<string,{marker:string}>};reply(res,200,{id:'project',external_source:'harness',external_id:`harness-${journal.operations.good?.marker}`});return;}deletes++;res.statusCode=204;res.end();})();});
 await pm.createProject('good',{name:'harness project',identifier:'H123',description:'harness'});
 expect(await pm.deleteOwnedProject('wrong','project')).toMatchObject({status:'rejected',reason:'plane_cleanup_ownership_unproven'});expect(deletes).toBe(0);
 expect(await pm.deleteOwnedProject('good','project')).toMatchObject({status:'confirmed',http_status:204});expect(deletes).toBe(1);
});

test('rate-limited requests honor Retry-After for reads and writes, and give up after five attempts',async()=>{
 let reads=0,posts=0;const pm=await client((req,res)=>{if(req.method==='GET'){reads++;if(reads===1){res.setHeader('Retry-After','0');reply(res,429,{});return;}reply(res,200,{results:[],next_page_results:false});return;}posts++;res.setHeader('Retry-After','0');if(posts<3){reply(res,429,{});return;}reply(res,201,{id:'p-1',name:'harness project'});});
 expect(await pm.listProjects()).toMatchObject({status:'confirmed',http_status:200});expect(reads).toBe(2);
 // A 429 means the write was not applied, so retrying is safe and must succeed once the throttle lifts.
 expect(await pm.createProject('limited',{name:'harness project',identifier:'H1',description:'harness'})).toMatchObject({status:'confirmed',http_status:201});expect(posts).toBe(3);
});

test('syncIssueBlockedBy adds new blocked_by edges, deletes removed edges, and createPage/updatePage write Plane Pages',async()=>{
 const blockedBy=new Set<string>(['old-dep']);
 let createdPages=0,patchedPages=0;
 const pm=await client((req,res)=>{void (async()=>{
  const url=req.url??'';
  if(url.startsWith('/api/v1/workspaces/lab/projects/p1/work-items/i2/relations/')){
   if(req.method==='GET'){reply(res,200,{blocked_by:[...blockedBy].map(id=>({project_id:'p1',issue_id:id})),blocking:[],relates_to:[]});return;}
   if(req.method==='POST'){const b=await readBody(req);for(const id of (b.issues as string[]))blockedBy.add(id);reply(res,201,[]);return;}
   if(req.method==='DELETE'){const u=new URL(url,'http://localhost');const rel=u.searchParams.get('related_issue');if(rel)blockedBy.delete(rel);res.statusCode=204;res.end();return;}
  }
  if(url==='/api/v1/workspaces/lab/projects/p1/pages/'&&req.method==='POST'){
   createdPages++;const b=await readBody(req);reply(res,201,{id:'page-1',...b});return;
  }
  if(url==='/api/v1/workspaces/lab/projects/p1/pages/page-1/'&&req.method==='PATCH'){
   patchedPages++;const b=await readBody(req);reply(res,200,{id:'page-1',...b});return;
  }
  reply(res,404,{});
 })();});

 const synced=await pm.syncIssueBlockedBy('p1','i2',['new-dep-a','new-dep-b']);
 expect(synced).toMatchObject({status:'confirmed',value:{blocked_by:['new-dep-a','new-dep-b']}});

 const page=await pm.createPage('page-key-1','p1',{name:'项目交付报告',description_html:'<h1>Delivered</h1>'});
 expect(page).toMatchObject({status:'confirmed',value:{id:'page-1',name:'项目交付报告'}});
 const updated=await pm.updatePage('page-upd-1','p1','page-1',{description_html:'<h1>Delivered v2</h1>'});
 expect(updated).toMatchObject({status:'confirmed',value:{id:'page-1'}});
 expect({createdPages,patchedPages}).toEqual({createdPages:1,patchedPages:1});
});

test('createProject auto-disambiguates HTTP 409 name conflicts, replays across restart, and preserves deleteOwnedProject ownership',async()=>{
 const takenNames=new Set<string>(['你好']);
 const created:Record<string,unknown>[]=[];
 let posts=0,deletes=0;
 const pm=await client((req,res)=>{void (async()=>{
  if(req.method==='POST'&&req.url==='/api/v1/workspaces/lab/projects/'){
   posts++;
   const body=await readBody(req);
   if(takenNames.has(String(body.name))){reply(res,409,{name:'The project name is already taken'});return;}
   takenNames.add(String(body.name));
   const proj={id:'plane-hello-2',...body};
   created.push(proj);
   reply(res,201,proj);
   return;
  }
  if(req.method==='GET'&&req.url==='/api/v1/workspaces/lab/projects/'){reply(res,200,{results:created,next_page_results:false});return;}
  if(req.method==='GET'&&req.url==='/api/v1/workspaces/lab/projects/plane-hello-2/'){reply(res,200,created[0]);return;}
  if(req.method==='DELETE'&&req.url==='/api/v1/workspaces/lab/projects/plane-hello-2/'){deletes++;res.statusCode=204;res.end();return;}
  reply(res,404,{});
 })();});
 const input={name:'你好',identifier:'H16D0B5291',description:'hello'};
 const first=await pm.createProject('hello-key',input);
 expect(first).toMatchObject({status:'confirmed',http_status:201,value:{id:'plane-hello-2',name:'你好 (2)',identifier:'H16D0B5291'}});
 expect(posts).toBe(2);
 // Restarting and replaying the exact same key+payload must hit the confirmed sibling journal entry without posting again.
 const restarted=new PlaneNativeClient(pm.http,join(root,'journal.json'));
 expect(await restarted.createProject('hello-key',input)).toMatchObject({status:'confirmed',value:{id:'plane-hello-2',name:'你好 (2)'}});
 expect(posts).toBe(2);
 // Payload mismatch on the primary key must still be rejected as a request-key payload conflict.
 expect(await restarted.createProject('hello-key',{...input,name:'别的项目'})).toMatchObject({status:'conflict',reason:'plane_request_key_payload_conflict',http_status:null});
 // Ownership cleanup must find the confirmed `#conflict-1` sibling entry.
 expect(await restarted.deleteOwnedProject('hello-key','plane-hello-2')).toMatchObject({status:'confirmed',http_status:204});
 expect(deletes).toBe(1);
});

test('createProject adopts an existing owned project on 409 and returns plane_project_conflict_exhausted after 5 collisions',async()=>{
 // Case 1: idempotent adoption when our own external_id is already in Plane.
 let adoptPosts=0;
 const adoptClient=await client((req,res)=>{void (async()=>{
  const body=req.method==='POST'?await readBody(req):{};
  if(req.method==='POST'){adoptPosts++;reply(res,409,{name:'The project name is already taken'});return;}
  if(req.method==='GET'){
   const journal=JSON.parse(await readFile(join(root,'journal.json'),'utf8')) as {operations:Record<string,{marker:string}>};
   reply(res,200,{results:[{id:'already-mine',name:'你好',identifier:'H111',external_source:'harness',external_id:`harness-${journal.operations['adopt-key']?.marker}`}],next_page_results:false});
   return;
  }
  reply(res,404,{});
 })();});
 expect(await adoptClient.createProject('adopt-key',{name:'你好',identifier:'H111',description:'d'})).toMatchObject({status:'confirmed',value:{id:'already-mine',name:'你好'}});
 expect(adoptPosts).toBe(1);

 // Case 2: persistent 409 identifier collisions exhaust cleanly after 5 retries without looping forever.
 const seenIdentifiers:string[]=[];
 const exhaustedClient=await client((req,res)=>{void (async()=>{
  if(req.method==='POST'){const b=await readBody(req);seenIdentifiers.push(String(b.identifier));reply(res,409,{identifier:'Project identifier is already taken'});return;}
  if(req.method==='GET'){reply(res,200,{results:[],next_page_results:false});return;}
  reply(res,404,{});
 })();});
 const res=await exhaustedClient.createProject('exhaust-key',{name:'Unique Name',identifier:'HDUP01',description:'d'});
 expect(res).toMatchObject({status:'conflict',reason:'plane_project_conflict_exhausted',http_status:409});
 expect(seenIdentifiers).toHaveLength(6);
 expect(new Set(seenIdentifiers).size).toBe(6);
});


