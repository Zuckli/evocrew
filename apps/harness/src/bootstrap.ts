import { lockScope } from '@harness/db';
import { DEMO_ACTOR } from '../../../packages/contracts/src/runtime/config.js';
import { audit } from './core.js';
import type { HarnessService } from './gateway.js';
export async function bootstrapDemo(service:HarnessService):Promise<void>{
 const actor=DEMO_ACTOR,a=audit(actor,'demo-bootstrap');
 const team=await service.db.transaction(async c=>{await lockScope(c,actor.tenant,'demo-bootstrap');const found=(await c.query("SELECT id FROM teams WHERE tenant_id=$1 AND lifecycle='active' ORDER BY created_at LIMIT 1",[actor.tenant])).rows[0];if(found)return String(found.id);return (await service.repo.createTeam(a,'长期研究团队')).teamId;});
 const projectId='demo-project';
 async function ensureCommand(kind:'CreateProject'|'RevisePlan',payload:Record<string,unknown>,key:string){const row=await service.submit(actor,projectId,{kind,payload},key);for(let i=0;i<100;i++){const current=(await service.db.query('SELECT status FROM commands WHERE tenant_id=$1 AND id=$2',[actor.tenant,row.id])).rows[0];if(!['accepted','awaiting_pm'].includes(String(current?.status)))return;await service.processOne('demo-bootstrap');}throw new Error('demo bootstrap command did not settle');}
 if(!(await service.db.query('SELECT id FROM project_projections WHERE tenant_id=$1 AND id=$2',[actor.tenant,projectId])).rowCount)await ensureCommand('CreateProject',{user_choice:'new',team_id:team,name:'第一个长期协作项目'},'demo-project-v1');
 const project=(await service.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2',[actor.tenant,projectId])).rows[0]?.data as {workitems:unknown[]}|undefined;
 if(project&&project.workitems.length===0)await ensureCommand('RevisePlan',{workitems:[{id:'demo-analysis',title:'形成一份可追溯的任务报告',revision:1,state:'ready',dependencies:[],actions:[],evidence:[],accepted:false}]},'demo-plan-v1');
 const policy=(await service.db.query('SELECT version FROM policy_projections WHERE tenant_id=$1 AND scope=$2',[actor.tenant,projectId])).rows[0];
 if(!policy)await service.setPolicy(actor,projectId,'request_approval',0,'demo-request-approval-v1');
 await service.refreshPolicies();
}
