import { id } from '@harness/db';
import { testDatabase, destroyTestDatabase } from '../../../packages/db/src/testing.js';
import { MemoryObjectFixture, PmFixture, ToolFixture } from '../../../packages/adapters/src/fixtures.js';
import type { Actor, CommandInput, ExecutionLease, ProjectProjection } from '@harness/contracts';
import { HarnessService } from './gateway.js';
export async function createHarnessFixture() {
 const db=testDatabase();await db.migrate();const pm=new PmFixture(),tools=new ToolFixture(),objects=new MemoryObjectFixture();
 const service=new HarnessService({db,pm,tools,objects});const actor:Actor={tenant:'tenant',id:'user',role:'user',projects:['*'],canApprove:true};
 const a={tenant:actor.tenant,actor:actor.id,correlation:'test'};
 const team=await service.repo.createTeam(a,'Fixture team');
 const projectId='project';
 async function command(input:CommandInput,pid=projectId) {
  const row=await service.submit(actor,pid,input,id());
  for(let i=0;i<100;i++){const status=(await db.query('SELECT status FROM commands WHERE id=$1',[row.id])).rows[0]?.status;if(!['accepted','awaiting_pm','running'].includes(String(status)))break;if(!await service.processOne('dispatcher'))break;}
  return (await db.query('SELECT * FROM commands WHERE id=$1',[row.id])).rows[0]!;
 }
 await command({kind:'CreateProject',payload:{name:'Fixture project',team_id:team.teamId,user_choice:'new'}});
 await service.setPolicy(actor,'*',null,1,'global-policy');await service.setPolicy(actor,projectId,'full_access',0,'project-policy');
 async function plan(workitems:ProjectProjection['workitems']){return command({kind:'RevisePlan',payload:{workitems}});}
 async function assigned() {
  const lane=await service.claimLeader(a,projectId,'leader-pod',120000);
  const attempt=await service.assign(a,projectId,{member_id:team.memberId,workitem_id:'work',work_revision:1,holder:'leader-pod',leader_epoch:Number(lane.epoch),request_id:id()});
  return {lane,attempt};
 }
 async function lease():Promise<ExecutionLease>{const result=await service.claimExecution(actor.tenant,'worker',120000);if(!result)throw new Error('fixture lease missing');return result;}
 return {db,pm,tools,objects,service,actor,a,team,projectId,command,plan,assigned,lease,close:()=>destroyTestDatabase(db)};
}
export const fixtureWork = {id:'work',title:'Test work',revision:1,state:'ready',dependencies:[],evidence:[],accepted:false,actions:[{step_id:'save',generation:1,action:'save',target:'job1',args:{step:100}}]};
export function operationInput(lease:ExecutionLease) {
 const slot=lease.manifest.action_slots[0];if(!slot)throw new Error('slot missing');
 return {lease_id:lease.id,claim_generation:lease.claim_generation,effect_id:slot.effect_id,tool_call_id:id(),payload_digest:slot.payload_digest,args:{step:100},fence:{authorityEpoch:lease.manifest.authority_epoch,leaderEpoch:lease.manifest.leader_epoch,attemptEpoch:lease.manifest.attempt_epoch,bindingGeneration:lease.manifest.binding_generation}};
}

/**
 * Ticks the outbox until quiet. Decisions are only admitted to the model queue by the loop, so the
 * outbox can look empty while a decision is still running; drain those and tick again.
 */
export async function settle(service:HarnessService,owner:string):Promise<void>{
 for(let i=0;i<40;i++){
  let worked=false;
  while(await service.processOne(owner))worked=true;
  await service.drainDecisions();
  if(!worked)break;
 }
}
