import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { Database } from '@harness/db';

const exec=promisify(execFile);const url=process.env.TEST_DATABASE_URL??'postgres://postgres@127.0.0.1:55491/harness_test';
let db:Database,server:Server,known:string[],deleted=false,testRoot:string;
const projects:Record<string,unknown>[]=[],issues:Record<string,unknown>[]=[],comments:Record<string,unknown>[]=[];
beforeEach(async()=>{
 if(new URL(url).pathname!=='/harness_test')throw new Error('integration tests only allowed on harness_test');
 testRoot=await mkdtemp(join(tmpdir(),'fake-plane-e2e-'));db=new Database(url,'public');known=(await db.query("SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 'test_plane_e2e_%'")).rows.map(r=>String(r.schema_name));
 projects.length=0;issues.length=0;comments.length=0;deleted=false;let revision=0;
 server=createServer((req,res)=>{let raw='';req.on('data',b=>{raw+=b;});req.on('end',()=>{
  const path=req.url??'',method=req.method??'',body=raw?JSON.parse(raw) as Record<string,unknown>:{};res.setHeader('Content-Type','application/json');
  const send=(status:number,value:unknown)=>{res.statusCode=status;res.end(JSON.stringify(value));};
  if(path.endsWith('/projects/')&&method==='POST'){const item={id:'plane-project',...body};projects.push(item);send(201,item);return;}
  if(path.endsWith('/projects/')&&method==='GET'){send(200,{results:projects,next_page_results:false});return;}
  if(path.endsWith('/projects/plane-project/')&&method==='GET'){send(200,projects[0]);return;}
  if(path.endsWith('/projects/plane-project/')&&method==='DELETE'){deleted=true;res.statusCode=204;res.end();return;}
  if(path.endsWith('/states/')&&method==='GET'){send(200,{results:[{id:'todo',group:'unstarted'},{id:'doing',group:'started'},{id:'done',group:'completed'}],next_page_results:false});return;}
  if(path.endsWith('/issues/')&&method==='POST'){const item={id:`issue-${issues.length+1}`,sequence_id:issues.length+1,state:'todo',updated_at:`v${++revision}`,...body};const stored={...item,updated_at:`v${++revision}`};issues.push(stored);send(201,item);return;}
  if(path.endsWith('/issues/')&&method==='GET'){send(200,{results:issues,next_page_results:false});return;}
  const commentMatch=path.match(/\/issues\/(issue-\d+)\/comments\/$/);
  if(commentMatch&&method==='POST'){const item={id:`comment-${comments.length+1}`,issue_id:commentMatch[1],...body};comments.push(item);const associated=issues.find(i=>i.id===commentMatch[1]);if(associated)associated.updated_at=`v${++revision}`;send(201,item);return;}
  if(commentMatch&&method==='GET'){send(200,{results:comments.filter(c=>c.issue_id===commentMatch[1]),next_page_results:false});return;}
  const issueMatch=path.match(/\/issues\/(issue-\d+)\/$/),item=issues.find(i=>i.id===issueMatch?.[1]);
  if(item&&method==='GET'){send(200,item);return;}
  if(item&&method==='PATCH'){const updated={...item,...body,updated_at:`v${++revision}`};Object.assign(item,updated,{updated_at:`v${++revision}`});send(200,updated);return;}
  send(404,{});
 });});server.listen(0,'127.0.0.1');await once(server,'listening');
});
afterEach(async()=>{
 await new Promise<void>(resolve=>server.close(()=>resolve()));
 const rows=(await db.query("SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 'test_plane_e2e_%'")).rows;
 for(const row of rows){const name=String(row.schema_name);if(!known.includes(name)&&/^test_plane_e2e_[a-f0-9]+$/.test(name))await db.query(`DROP SCHEMA "${name}" CASCADE`);}
 await db.close();await rm(testRoot,{recursive:true,force:true});
});

test('plane:e2e drives Harness, fixture worker, approvals and a fake Plane over real HTTP',async()=>{
 const port=(server.address() as {port:number}).port;const env:NodeJS.ProcessEnv={...process.env,PLANE_BASE_URL:`http://127.0.0.1:${port}`,PLANE_WORKSPACE_SLUG:'lab',PLANE_API_KEY:'fake-test-key',PLANE_E2E_DATABASE_URL:url,PLANE_E2E_DATA_DIR:testRoot,PLANE_E2E_PROJECT_PREFIX:'harness e2e ',PLANE_E2E_CLEANUP:'1'};delete env.PLANE_CAPABILITY_FILE;
 let stdout:string;try{({stdout}=await exec(process.execPath,['node_modules/tsx/dist/cli.mjs','scripts/plane-e2e.ts'],{cwd:process.cwd(),env,timeout:30000,maxBuffer:1024*1024}));}catch(error){throw new Error(`e2e failed: ${(error as {stderr?:string}).stderr??'no stderr'}`);}
 expect(stdout).not.toContain('fake-test-key');const output=JSON.parse(stdout) as {status:string;issues:unknown[];writebacks:{http_status:number}[];conflict:{status:string};unknown:{status:string;upstream_http:number;reconciled:string;actual_posts:number;matching_comments:number};cleanup_result:{status:string}};
 expect(output.status).toBe('passed');expect(output.issues).toHaveLength(2);expect(output.writebacks.some(w=>w.http_status===201)).toBe(true);expect(output.writebacks.some(w=>w.http_status===200)).toBe(true);expect(output.conflict.status).toBe('conflict');expect(output.unknown).toMatchObject({status:'outcome_unknown',upstream_http:201,reconciled:'confirmed',actual_posts:1,matching_comments:1});expect(output.cleanup_result.status).toBe('confirmed');expect(deleted).toBe(true);
},45000);
