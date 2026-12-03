import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { testDatabase, destroyTestDatabase } from '../../../packages/db/src/testing.js';
import { MemoryObjectFixture, ToolFixture } from '../../../packages/adapters/src/fixtures.js';
import { PlaneHttpClient } from '../../../packages/adapters/src/plane-http.js';
import { PlaneNativeClient } from '../../../packages/adapters/src/plane-native.js';
import { PlanePmAdapter } from '../../../packages/adapters/src/plane-pm.js';
import type { Actor } from '@harness/contracts';
import { HarnessService } from './gateway.js';
import { buildHarnessApp } from './app.js';

let db:ReturnType<typeof testDatabase>,server:Server,root:string,service:HarnessService,pm:PlanePmAdapter,actor:Actor,team:string;
beforeEach(async()=>{
 root=await mkdtemp(join(tmpdir(),'plane-harness-'));db=testDatabase();await db.migrate();
 server=createServer((_req,res)=>{res.statusCode=500;res.setHeader('Content-Type','application/json');res.end('{}');});server.listen(0,'127.0.0.1');await once(server,'listening');
 const native=new PlaneNativeClient(new PlaneHttpClient({baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}`,workspace:'lab',apiKey:'credential'}),join(root,'requests'));
 pm=new PlanePmAdapter(native,join(root,'authority'),join(root,'mirror'));service=new HarnessService({db,pm,tools:new ToolFixture(),objects:new MemoryObjectFixture()});
 actor={tenant:'tenant',id:'user',role:'user',projects:['*'],canApprove:true};team=(await service.repo.createTeam({tenant:'tenant',actor:'user',correlation:'test'},'team')).teamId;
});
afterEach(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));await destroyTestDatabase(db);await rm(root,{recursive:true,force:true});});

test('Harness confirms its project while a failed Plane write exposes a retry cursor through the project snapshot',async()=>{
 const row=await service.submit(actor,'project',{kind:'CreateProject',payload:{user_choice:'new',team_id:team,name:'harness project'}},'create');await service.processOne('test');
 expect((await db.query('SELECT status FROM commands WHERE id=$1',[row.id])).rows[0]?.status).toBe('confirmed');await pm.flush();
 const app=buildHarnessApp(service,{api:{kind:'api',tenant:'tenant',id:'api'}});
 try{const response=await app.inject({method:'GET',url:'/internal/projects/project',headers:{authorization:'Bearer api'}});expect(response.statusCode).toBe(200);expect(response.json()).toMatchObject({project:{data:{name:'harness project',lifecycle:'active'}},plane_view:{status:'outcome_unknown',reason:'plane_server_uncertain',pending:1}});expect(response.json().plane_view.retry_cursor).toBeTruthy();}finally{await app.close();}
});

test('external Plane observations are deduplicated in the inbox and never mutate local approvals or plan',async()=>{
 await service.submit(actor,'project',{kind:'CreateProject',payload:{user_choice:'new',team_id:team,name:'harness project'}},'create');await service.processOne('test');
 const before=(await db.query('SELECT data FROM project_projections WHERE id=$1',['project'])).rows[0]?.data;
 const change={id:'external-1',tenant:'tenant',projectId:'project',workitemId:'work',kind:'state' as const,data:{previous:'todo',current:'done'}};
 expect(await service.recordPlaneExternalChange(change)).toBe(true);expect(await service.recordPlaneExternalChange(change)).toBe(false);
 expect((await db.query("SELECT * FROM project_events WHERE kind='external_change_detected'")).rowCount).toBe(1);
 expect((await db.query('SELECT count(*)::int AS count FROM approvals')).rows[0]?.count).toBe(0);expect((await db.query('SELECT data FROM project_projections WHERE id=$1',['project'])).rows[0]?.data).toEqual(before);
});
