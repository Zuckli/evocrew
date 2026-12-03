import { expect, test } from 'vitest';
import { createHarnessFixture,fixtureWork,operationInput } from './testing.js';
import { HarnessService } from './gateway.js';
import { testJobAdmission } from './test-job-admission.js';

const configured={JOB_ALLOWED_PROJECT_IDS:'project',JOB_ALLOWED_TARGETS:'platform-a',JOB_ALLOWED_LEASE_IDS:'lease-1',JOB_TRUST_LOCAL_LEASE_ATTESTATION:'1',JOB_MAX_ACTIVE:'1'};
test('test admission requires explicit attestation and enforces project, target, lease and durable active-job budget',async()=>{
 expect(()=>testJobAdmission({...configured,JOB_TRUST_LOCAL_LEASE_ATTESTATION:'0'})).toThrow('JOB_TRUST_LOCAL_LEASE_ATTESTATION');
 const f=await createHarnessFixture();
 try{
  const args={spec_digest:'spec',lease_id:'lease-1'},actions=['first','second'].map(step_id=>({step_id,generation:1,action:'submit_job',target:'platform-a',args}));
  await f.plan([{...fixtureWork,actions}]);await f.assigned();const lease=await f.lease(),base=operationInput(lease);
  const tools={profile:{...f.tools.profile,fixture:false},execute:f.tools.execute.bind(f.tools),reconcile:f.tools.reconcile.bind(f.tools)};
  for(const env of [{...configured,JOB_ALLOWED_PROJECT_IDS:'other'},{...configured,JOB_ALLOWED_TARGETS:'other'},{...configured,JOB_ALLOWED_LEASE_IDS:'other'}]){
   const denied=new HarnessService({db:f.db,pm:f.pm,objects:f.objects,tools,toolAdmission:testJobAdmission(env)});
   await expect(denied.proposeOperation(f.actor.tenant,'worker',{...base,args})).rejects.toThrow('outside_authorized_scope');
  }
  const service=new HarnessService({db:f.db,pm:f.pm,objects:f.objects,tools,toolAdmission:testJobAdmission(configured)});
  expect((await service.proposeOperation(f.actor.tenant,'worker',{...base,args})).disposition).toBe('confirmed');
  const next=lease.manifest.action_slots[1]!;
  await expect(service.proposeOperation(f.actor.tenant,'worker',{...base,effect_id:next.effect_id,payload_digest:next.payload_digest,tool_call_id:'second',args})).rejects.toThrow('outside_authorized_scope');
  expect(f.tools.calls).toHaveLength(1);expect((await f.db.query('SELECT observed_state FROM job_handles')).rows[0]?.observed_state).toBe('unknown');
 }finally{await f.close();}
});
