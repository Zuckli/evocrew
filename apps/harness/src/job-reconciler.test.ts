import { expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { JobAdapterFixture, JobToolAdapter } from '@harness/adapters';
import { createHarnessFixture, fixtureWork, operationInput } from './testing.js';
import { HarnessService } from './gateway.js';
import { JobReconciler } from './job-reconciler.js';
test('TA-07/11 deterministic job watcher records remote terminal facts without settling active agent or releasing member',async()=>{
 const f=await createHarnessFixture(),root=resolve('.data/job-test',randomUUID());
 try {
  const jobs=new JobAdapterFixture(resolve(root,'jobs.json')),tools=new JobToolAdapter(jobs),service=new HarnessService({db:f.db,pm:f.pm,objects:f.objects,tools});
  await f.plan([{...fixtureWork,actions:[{step_id:'submit',generation:1,action:'submit_job',target:'platform-a',args:{spec_digest:'spec-v1',lease_id:'fixture-lease'}}]}]);await f.assigned();const lease=await f.lease(),input={...operationInput(lease),args:lease.manifest.action_slots[0]!.args};
  expect((await service.proposeOperation(f.actor.tenant,'worker',input)).disposition).toBe('confirmed');
  const handle=(await f.db.query('SELECT * FROM job_handles')).rows[0]!;expect(handle.origin_attempt).toBe(lease.manifest.attempt_id);expect(handle.observed_state).toBe('running');
  const watcher=new JobReconciler(f.db,jobs);await watcher.observeRunning();expect((await f.db.query("SELECT * FROM mailbox WHERE kind='JobStateObserved'")).rowCount).toBe(0);
  await jobs.observeFixtureTransition(f.actor.tenant,input.effect_id,'succeeded');await watcher.observeRunning();await watcher.observeRunning();
  expect((await f.db.query('SELECT observed_state FROM job_handles')).rows[0]?.observed_state).toBe('succeeded');expect((await f.db.query("SELECT * FROM mailbox WHERE kind='JobStateObserved'")).rowCount).toBe(1);
  expect((await f.db.query('SELECT state FROM bindings')).rows[0]?.state).toBe('active');expect((await f.db.query('SELECT phase FROM attempts')).rows[0]?.phase).toBe('running');
 }finally {await f.close();await rm(root,{recursive:true,force:true});}
});
test('TR-02 submit timeout persists unknown JobHandle before external I/O and never frees the original binding',async()=>{
 const f=await createHarnessFixture();
 try {
  await f.plan([{...fixtureWork,actions:[{step_id:'submit',generation:1,action:'submit_job',target:'platform-a',args:{spec_digest:'spec',lease_id:'lease'}}]}]);await f.assigned();const lease=await f.lease();f.tools.execute=async()=>{throw new Error('remote may accept later');};
  const result=await f.service.proposeOperation(f.actor.tenant,'worker',{...operationInput(lease),args:lease.manifest.action_slots[0]!.args});expect(result.disposition).toBe('outcome_unknown');
  const handle=(await f.db.query('SELECT * FROM job_handles')).rows[0]!;expect(handle).toMatchObject({origin_attempt:lease.manifest.attempt_id,external_job_id:null,desired_state:'running',observed_state:'unknown',reconciliation_state:'unknown'});
  expect((await f.db.query('SELECT state FROM bindings')).rows[0]?.state).toBe('active');await expect(f.command({kind:'AcceptProject',payload:{evidence:['unknown']}})).rejects.toThrow('acceptance_active_or_unknown_resources');
 }finally{await f.close();}
});
test('unknown handles are status-reconciled first, then emit one job_stale fact without auto-stop and keep lease/attempt traceable',async()=>{
 const f=await createHarnessFixture(),root=resolve('.data/job-test',randomUUID());
 try {
  const jobs=new JobAdapterFixture(resolve(root,'jobs.json')),tools=new JobToolAdapter(jobs),service=new HarnessService({db:f.db,pm:f.pm,objects:f.objects,tools});
  let observes=0,stops=0;const observe=jobs.observe.bind(jobs),stop=jobs.stop.bind(jobs);
  jobs.observe=async input=>{observes++;return observe(input);};jobs.stop=async input=>{stops++;return stop(input);};
  await f.plan([{...fixtureWork,actions:[{step_id:'submit',generation:1,action:'submit_job',target:'platform-a',args:{spec_digest:'spec-v1',lease_id:'fixture-lease'}}]}]);await f.assigned();const lease=await f.lease(),input={...operationInput(lease),args:lease.manifest.action_slots[0]!.args};
  expect((await service.proposeOperation(f.actor.tenant,'worker',input)).disposition).toBe('confirmed');
  const effectId=input.effect_id;await jobs.observeFixtureTransition(f.actor.tenant,effectId,'unknown','unknown');
  const watcher=new JobReconciler(f.db,jobs,{staleAfterMs:0});
  await watcher.observeRunning();await watcher.observeRunning();await watcher.observeRunning();
  const handle=(await f.db.query('SELECT * FROM job_handles')).rows[0]!;
  expect(handle).toMatchObject({observed_state:'unknown',reconciliation_state:'quarantined',lease_ref:'fixture-lease',origin_attempt:lease.manifest.attempt_id});
  expect((handle.data as {unknown_since?:string}).unknown_since).toBeTruthy();
  // Unknown is re-queried by status on every tick and is never resubmitted or auto-stopped.
  expect(observes).toBe(3);expect(stops).toBe(0);
  const stale=(await f.db.query("SELECT * FROM mailbox WHERE kind='job_stale'")).rows;
  expect(stale).toHaveLength(1);
  expect(stale[0]!.payload).toMatchObject({lease_ref:'fixture-lease',origin_attempt:lease.manifest.attempt_id,observed_state:'unknown'});
  expect((await f.db.query("SELECT * FROM project_events WHERE kind='job_stale'")).rowCount).toBe(1);
  // Confirming a terminal state clears the unknown episode and stops producing stale facts.
  await jobs.observeFixtureTransition(f.actor.tenant,effectId,'succeeded','invalid');await watcher.observeRunning();
  expect((await f.db.query('SELECT observed_state,data FROM job_handles')).rows[0]).toMatchObject({observed_state:'succeeded'});
 }finally {await f.close();await rm(root,{recursive:true,force:true});}
});
