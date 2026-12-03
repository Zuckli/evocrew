import { afterEach, beforeEach, expect, test } from 'vitest';
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { JobToolAdapter } from './jobs.js';
import { SlurmJobAdapter, guardJobName, guardScriptPath, mapSlurmState, parseSacct, type SlurmConfig } from './slurm.js';

// The fake cluster is the contract fixture: it records every invocation in calls.log, so the
// injection tests can prove that a rejected request reached exactly zero external commands.
const fakeBin = resolve('scripts/fake-slurm');
let root:string, cluster:string, ledger:string, script:string;
beforeEach(async()=>{
 root = resolve('.data/slurm-tests', randomUUID());
 cluster = join(root,'cluster'); ledger = join(root,'ledger.json'); script = join(root,'scripts','train.sh');
 await mkdir(join(root,'scripts'),{recursive:true}); await mkdir(join(root,'output'),{recursive:true});
 await writeFile(script,'#!/bin/sh\nsleep 1\n',{mode:0o700});
 for (const name of ['sbatch','sacct','scancel']) await chmod(join(fakeBin,name),0o755);
});
afterEach(async()=>{ await rm(root,{recursive:true,force:true}); });

function config(extra:Partial<SlurmConfig>={}):SlurmConfig {
 return { runner:'local', scriptRoot:join(root,'scripts'), outputRoot:join(root,'output'), binDir:fakeBin, timeoutMs:5000, maxOutputBytes:4096, stopPollAttempts:2, stopPollDelayMs:0, env:{ FAKE_SLURM_DIR:cluster }, ...extra };
}
const adapter = (extra:Partial<SlurmConfig>={}) => new SlurmJobAdapter(ledger, config(extra));
const input = (payload:Record<string,unknown>={}) => ({ tenant:'tenant', requestKey:'request-1', specDigest:'sha256:abc', leaseId:'lease-1', payload:{ script, ...payload } });
const observe = (jobs:SlurmJobAdapter, externalJobId:string|null) => jobs.observe({ tenant:'tenant', requestKey:'request-1', externalJobId });
async function calls():Promise<string[]> {
 return (await readFile(join(cluster,'calls.log'),'utf8').catch(()=>'')).split('\n').filter(Boolean);
}
async function storedOutputDir():Promise<string> {
 const state = JSON.parse(await readFile(ledger,'utf8')) as { jobs:{ outputDir:string }[] };
 return state.jobs[0]!.outputDir;
}

test.each([
 ['PENDING','queued'],['CONFIGURING','queued'],['REQUEUED','queued'],
 ['RUNNING','running'],['COMPLETING','running'],['SUSPENDED','running'],
 ['COMPLETED','succeeded'],['COMPLETED+','succeeded'],
 ['FAILED','failed'],['CANCELLED','failed'],['CANCELLED by 1000','failed'],['TIMEOUT','failed'],['NODE_FAIL','failed'],
 ['UNKNOWN','unknown'],['','unknown'],[null,'unknown'],[undefined,'unknown'],
])('slurm state mapping %s -> %s',(raw,expected)=>{ expect(mapSlurmState(raw as unknown)).toBe(expected); });

test('sacct parsing keeps the base job row and tolerates step rows',()=>{
 expect(parseSacct('1001|RUNNING|0:0\n1001.batch|RUNNING|0:0\n1001.extern|RUNNING|0:0')).toEqual({jobId:'1001',state:'running',rawState:'RUNNING',exitCode:'0:0'});
 expect(parseSacct('1002.batch|COMPLETED|0:0')).toMatchObject({jobId:'1002.batch',state:'succeeded'});
 expect(parseSacct('')).toBeNull();
 expect(parseSacct('garbage')).toBeNull();
});

test('fake cluster: submit -> queued -> running -> succeeded with the documented argv',async()=>{
 const jobs = adapter();
 const submitted = await jobs.submit(input());
 expect(submitted).toMatchObject({state:'queued',fixture:false,lease:{id:'lease-1',state:'valid'}});
 expect(submitted.externalJobId).toMatch(/^\d+$/);

 expect((await observe(jobs,null))?.state).toBe('queued');
 expect((await observe(jobs,null))?.state).toBe('running');
 const finished = await observe(jobs,submitted.externalJobId);
 expect(finished).toMatchObject({state:'succeeded',lease:{state:'invalid'}});

 const log = await calls();
 expect(log[0]).toMatch(/^sbatch --parsable --job-name=job-request-1 --output=\S+\/slurm-%j\.log --error=\S+\/slurm-%j\.err \S+\/train\.sh$/);
 expect(log[1]).toBe(`sacct -j ${submitted.externalJobId} --format=JobID,State,ExitCode --noheader --parsable2`);

 // A repeated submit reuses the ledger handle and never calls sbatch twice.
 expect((await jobs.submit(input())).externalJobId).toBe(submitted.externalJobId);
 expect((await calls()).filter(line => line.startsWith('sbatch'))).toHaveLength(1);
 await expect(jobs.submit({...input(),specDigest:'sha256:different'})).rejects.toThrow('job_key_payload_conflict');
});

test('fake cluster: injected failure surfaces as failed and blocks release until terminal',async()=>{
 const jobs = adapter({ env:{ FAKE_SLURM_DIR:cluster, FAKE_SLURM_STEPS:'PENDING,FAILED' } });
 const job = await jobs.submit(input());
 expect((await observe(jobs,null))?.state).toBe('queued');
 expect((await observe(jobs,null))?.state).toBe('failed');
 expect((await jobs.release({tenant:'tenant',externalJobId:job.externalJobId,leaseId:'lease-1',requestKey:'release-1'})).lease.state).toBe('invalid');
});

test('fake cluster: stop is confirmed only by a terminal sacct read',async()=>{
 const jobs = adapter();
 const job = await jobs.submit(input());
 const stop = {tenant:'tenant',externalJobId:job.externalJobId,requestKey:'stop-1'};
 const stopped = await jobs.stop(stop);
 expect(stopped).toMatchObject({state:'stopped',lease:{state:'invalid'}});
 expect(stopped.stopUnconfirmed).toBeUndefined();
 expect((await calls()).filter(line => line.startsWith('scancel'))).toEqual([`scancel ${job.externalJobId}`]);

 // The same stop retried under the same key must not scancel twice.
 expect(await jobs.stop(stop)).toMatchObject({externalJobId:job.externalJobId,state:'stopped',lease:{state:'invalid'}});
 expect((await calls()).filter(line => line.startsWith('scancel'))).toHaveLength(1);
 expect((await jobs.observe({tenant:'tenant',requestKey:'request-1',externalJobId:job.externalJobId}))?.stopUnconfirmed).toBeUndefined();
 expect((await jobs.release({tenant:'tenant',externalJobId:job.externalJobId,leaseId:'lease-1',requestKey:'release-1'})).state).toBe('stopped');
});

test('fake cluster: accepted-but-ignored scancel stays stop_unconfirmed and keeps the lease',async()=>{
 const jobs = adapter({ env:{ FAKE_SLURM_DIR:cluster, FAKE_SLURM_IGNORE_CANCEL:'1', FAKE_SLURM_STEPS:'RUNNING' } });
 const job = await jobs.submit(input());
 const stop = {tenant:'tenant',externalJobId:job.externalJobId,requestKey:'stop-1'};
 const first = await jobs.stop(stop);
 expect(first).toMatchObject({state:'running',stopUnconfirmed:true});
 const retry = await jobs.stop(stop);
 expect(retry).toMatchObject({state:'running',stopUnconfirmed:true});
 expect((await calls()).filter(line => line.startsWith('scancel'))).toHaveLength(1);
 await expect(jobs.release({tenant:'tenant',externalJobId:job.externalJobId,leaseId:'lease-1',requestKey:'release-1'})).rejects.toThrow('release_not_confirmed');
 expect((await jobs.observe({tenant:'tenant',requestKey:'request-1',externalJobId:job.externalJobId}))?.stopUnconfirmed).toBe(true);
 const tool = new JobToolAdapter(jobs);
 expect(await tool.execute({tenant:'tenant',projectId:'project',effectId:'stop-2',action:'stop_job',target:job.externalJobId,payload:{}})).toEqual({status:'outcome_unknown',reason:'stop_not_confirmed'});
});

test('fake cluster: checkpoints come from the submit --output directory',async()=>{
 const jobs = adapter();
 const job = await jobs.submit(input());
 const dir = await storedOutputDir();
 await writeFile(join(dir,'checkpoint-100.json'),JSON.stringify({id:'ckpt-100',path:'/ckpt/100',step:100}));
 await writeFile(join(dir,'checkpoint-ab12.json'),JSON.stringify({path:'/ckpt/ab12'}));
 await writeFile(join(dir,'notes.txt'),'ignored');
 await mkdir(join(dir,'checkpoint-dir.json'));
 expect(await jobs.checkpoints({tenant:'tenant',requestKey:'request-1',externalJobId:job.externalJobId})).toEqual({status:'confirmed',checkpoints:[{id:'ckpt-100',path:'/ckpt/100',step:100},{id:'checkpoint-ab12',path:'/ckpt/ab12'}]});
 await expect(jobs.checkpoints({tenant:'tenant',requestKey:'request-1',externalJobId:'9999'})).rejects.toThrow('job_not_found');
});

test('injection guards reject malicious names, paths and symlink escapes before any command runs',async()=>{
 const jobs = adapter();
 for (const jobName of ['job;rm -rf /','job $(id)','a'.repeat(65),'job name','job`id`']) {
  await expect(jobs.submit(input({jobName}))).rejects.toThrow('job_name_invalid');
 }
 for (const bad of [`${script}; touch /tmp/x`,'/tmp/$(whoami).sh','relative.sh',join(root,'scripts','../etc/passwd'),`${script} 1`]) {
  await expect(jobs.submit(input({script:bad}))).rejects.toThrow(/job_script_(invalid|outside_root)/);
 }
 await symlink('/etc/passwd',join(root,'scripts','escape.sh'));
 await expect(jobs.submit(input({script:join(root,'scripts','escape.sh')}))).rejects.toThrow('job_script_outside_root');
 await expect(jobs.submit({...input(),tenant:'tenant;id'})).rejects.toThrow('job_identifier_invalid');
 // Nothing reached the cluster: no sbatch, and the fake cluster was never even initialised.
 expect(await calls()).toEqual([]);
 expect(()=>guardJobName('ok.name_1-2')).not.toThrow();
 await expect(guardScriptPath('/bin/sh',join(root,'scripts'))).rejects.toThrow('job_script_outside_root');
});