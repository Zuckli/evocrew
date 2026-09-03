// The real probe paces writes to stay under Plane's throttle; tests must not pay that latency.
process.env.PLANE_PROBE_WRITE_GAP_MS='0';
import { createServer, type Server, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { PlaneHttpClient, planeConfig, planeFailure } from './plane-http.js';
import { probePlane, savePlaneCapability } from './plane-probe.js';

const servers:Server[]=[];const dirs:string[]=[];
afterEach(async()=>{for(const server of servers.splice(0))await new Promise<void>(resolve=>server.close(()=>resolve()));for(const dir of dirs.splice(0))await rm(dir,{recursive:true,force:true});});
async function listen(handler:RequestListener):Promise<string>{const server=createServer(handler);servers.push(server);server.listen(0,'127.0.0.1');await once(server,'listening');return `http://127.0.0.1:${(server.address() as {port:number}).port}`;}

test('Plane probe calls real HTTP endpoints with X-Api-Key and records only safe capability evidence',async()=>{
 const requests:{method:string;path:string;key:string|undefined;body:string}[]=[];let projectDeleted=false;
 const baseUrl=await listen((req,res)=>{let body='';req.on('data',b=>{body+=b;});req.on('end',()=>{
  const path=req.url??'',method=req.method??'';requests.push({method,path,key:req.headers['x-api-key'] as string|undefined,body});res.setHeader('Content-Type','application/json');
  if(path.includes('/projects/')&&method==='DELETE'){projectDeleted=true;res.statusCode=204;res.end();return;}
  if(projectDeleted&&method==='GET'&&path.endsWith('/')){res.statusCode=404;res.end('{"error":"The requested resource does not exist."}');return;}
  if(path.endsWith('/projects/')&&method==='POST'){if(JSON.parse(body).name.startsWith('harness-probe-')){res.statusCode=400;res.end(JSON.stringify({non_field_errors:['Project name cannot contain special characters.']}));return;}res.statusCode=201;res.end(JSON.stringify({id:'project'}));return;}
  if(path.endsWith('/issues/')&&method==='POST'){res.statusCode=201;res.end(JSON.stringify({id:'issue'}));return;}
  if(path.endsWith('/states/')){res.end(JSON.stringify({results:[{id:'done',group:'completed'}]}));return;}
  if(path.endsWith('/comments/')&&method==='POST'){res.statusCode=201;res.end('{}');return;}
  if(path.includes('worklogs')||path.includes('work-item-types')||path.includes('issue-types')||path.endsWith('/webhooks/')){res.statusCode=404;res.end('{}');return;}
  res.end(JSON.stringify({results:[]}));
 });});
 const secret='test-secret-not-to-persist';const report=await probePlane(new PlaneHttpClient({baseUrl,workspace:'example',apiKey:secret}));
 // Only the three deliberate anonymous probes may omit the credential; every other request authenticates.
 const anonymous=requests.filter(r=>r.key!==secret);
 expect(anonymous).toHaveLength(2);expect(anonymous.every(r=>r.path.endsWith('/projects/'))).toBe(true);
 expect(requests.filter(r=>r.key===secret).length).toBeGreaterThan(10);
 expect(JSON.parse(requests.find(r=>r.method==='POST'&&r.path.endsWith('/projects/'))!.body)).toMatchObject({module_view:true,cycle_view:true,external_id:expect.stringMatching(/^harness-/)});
 expect(report.observations.find(o=>o.capability==='project_name_hyphen')).toMatchObject({http_status:400,available:false,reason:'naming_constraint'});
 expect(report.observations.find(o=>o.capability==='comments_create')).toMatchObject({http_status:201,available:true});
 expect(report.observations.find(o=>o.capability==='work_item_types')).toMatchObject({http_status:404,available:false,reason:'capability_unavailable',classification:'unavailable'});
 // A 200 that silently drops the field must not be reported as a working capability.
 expect(report.observations.find(o=>o.capability==='project_archive')).toMatchObject({http_status:200,available:false,reason:'field_silently_ignored',classification:'unavailable'});
 expect(report.observations.find(o=>o.capability==='idempotency_key_repeat')).toMatchObject({available:false,reason:'idempotency_key_ignored'});
 expect(report.cleanup).toMatchObject({status:'deleted',http_status:204});expect(report.observations.find(o=>o.capability==='project_delete_verified')).toMatchObject({http_status:404,classification:'supported'});expect(report.summary.total).toBe(report.observations.length);
 expect(report.summary.supported+report.summary.extendable+report.summary.unavailable+report.summary.unverified).toBe(report.summary.total);
 expect(report.if_match).toBe('not_enforced');expect(report.observations.find(o=>o.capability==='if_match')).toMatchObject({available:false,reason:'if_match_not_enforced'});
 const dir=await mkdtemp(join(tmpdir(),'plane-probe-'));dirs.push(dir);const file=await savePlaneCapability(report,dir);expect(await readFile(file,'utf8')).not.toContain(secret);
});

test('Plane failure classifications distinguish authentication, authorization, missing capability, conflict and network',()=>{
 expect([null,401,403,404,409,412,500,200].map(planeFailure)).toEqual(['network','authentication_failed','permission_denied','capability_unavailable','conflict','conflict','server_error',null]);
});

test('Plane configuration reads credential from an explicit file without exposing it',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'plane-key-'));dirs.push(dir);const file=join(dir,'credential');await writeFile(file,'test-key\n');
 const config=await planeConfig({PLANE_BASE_URL:'http://127.0.0.1:8000',PLANE_WORKSPACE_SLUG:'lab',PLANE_API_KEY_FILE:file});expect(config.apiKey).toBe('test-key');
 await expect(planeConfig({PLANE_BASE_URL:'http://user:password@localhost',PLANE_WORKSPACE_SLUG:'lab',PLANE_API_KEY:'key'})).rejects.toThrow('invalid PLANE_BASE_URL');
});

test('Plane probe can inspect prefixed issues in an explicitly selected project after project creation fails',async()=>{
 const requests:{method:string;path:string;body:string}[]=[];
 const baseUrl=await listen((req,res)=>{let body='';req.on('data',b=>{body+=b;});req.on('end',()=>{
  const path=req.url??'',method=req.method??'';requests.push({method,path,body});res.setHeader('Content-Type','application/json');
  if(path.endsWith('/projects/')&&method==='POST'){res.statusCode=400;res.end('{}');return;}
  if(path.endsWith('/issues/')&&method==='POST'){res.statusCode=201;res.end('{"id":"new-issue"}');return;}
  if(method==='PATCH'&&req.headers['if-match']){res.statusCode=412;res.end('{}');return;}
  res.end('{"results":[]}');
 });});
 const report=await probePlane(new PlaneHttpClient({baseUrl,workspace:'example',apiKey:'key'}),{existingProjectId:'existing'});
 expect(report.probe_project_created).toBe(false);expect(report.probe_project_id).toBe('existing');expect(report.probe_issue_id).toBe('new-issue');
 expect(requests.find(r=>r.method==='POST'&&r.path.endsWith('/issues/'))?.body).toContain('harness-probe-');
 expect(report.observations.find(o=>o.capability==='projects_create')).toMatchObject({http_status:400,available:false});
 expect(report.observations.find(o=>o.capability==='if_match')).toMatchObject({http_status:412,available:true,reason:null});expect(report.if_match).toBe('enforced');
});

test('Plane probe classifies an unreachable server as network failure without a credential in the report',async()=>{
 const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address() as {port:number};await new Promise<void>(resolve=>server.close(()=>resolve()));
 const report=await probePlane(new PlaneHttpClient({baseUrl:`http://127.0.0.1:${address.port}`,workspace:'lab',apiKey:'private-key',timeoutMs:100}));
 expect(report.observations.every(o=>o.http_status===null)).toBe(true);
 expect(report.observations.filter(o=>o.method!=='NONE'&&!['auth_missing_credentials','auth_invalid_credentials','not_found_semantics'].includes(o.capability)).every(o=>o.reason==='network')).toBe(true);
 expect(JSON.stringify(report)).not.toContain('private-key');
});
