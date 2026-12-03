import { spawn } from 'node:child_process';
import { access, mkdir, open, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root=fileURLToPath(new URL('..',import.meta.url)),data=resolve(root,process.env.REAL_DATA_DIR??'.data/real-demo'),baseData=resolve(root,'.data'),children=[];
const required=['DATABASE_URL','PI_MODEL_PROVIDER','PI_MODEL_ID','JOB_RUNNER','JOB_SUBMIT_CMD','JOB_STATUS_CMD','JOB_STOP_CMD','JOB_CHECKPOINT_CMD','JOB_ALLOWED_PROJECT_IDS','JOB_ALLOWED_TARGETS','JOB_ALLOWED_LEASE_IDS','JOB_TRUST_LOCAL_LEASE_ATTESTATION'];
for(const name of required)if(!process.env[name])throw new Error(`${name} is required for demo:real`);
if(process.env.JOB_TRUST_LOCAL_LEASE_ATTESTATION!=='1')throw new Error('JOB_TRUST_LOCAL_LEASE_ATTESTATION must be 1 for local testing');
if(!['local','ssh'].includes(process.env.JOB_RUNNER))throw new Error('JOB_RUNNER must be local or ssh');
const dbUrl=new URL(process.env.DATABASE_URL);
if(!['127.0.0.1','localhost','::1','[::1]'].includes(dbUrl.hostname)||!['/harness_dev','/harness_test','/harness'].includes(dbUrl.pathname))throw new Error('demo:real requires a local dedicated harness database');
const schema=process.env.REAL_DB_SCHEMA??'harness_real_demo';
if(!/^(harness_real_|test_)[a-z0-9_]+$/.test(schema))throw new Error('REAL_DB_SCHEMA must start with harness_real_ or test_');
function readPort(name,fallback){const p=Number(process.env[name]??fallback);if(!Number.isInteger(p)||p<1024||p>65535||[4100,55491,55492].includes(p))throw new Error(`${name} invalid or reserved`);return p;}
const apiPort=readPort('REAL_API_PORT',4110),harnessPort=readPort('REAL_HARNESS_PORT',4210),workerPort=readPort('REAL_WORKER_PORT',4310);
if(new Set([apiPort,harnessPort,workerPort]).size!==3)throw new Error('service ports must be distinct');
if(!data.startsWith(baseData+sep))throw new Error('REAL_DATA_DIR must be under .data');
await mkdir(data,{recursive:true});
if(!(await realpath(data)).startsWith((await realpath(baseData))+sep))throw new Error('REAL_DATA_DIR must resolve under .data');
await mkdir(resolve(data,'tmp'),{recursive:true});
try{await access(resolve(root,'apps/web/dist/index.html'));}catch{throw new Error('Run npm run build before npm run demo:real');}
const lockPath=resolve(data,'supervisor.lock');let lock;
try{lock=await open(lockPath,'wx',0o600);await lock.writeFile(JSON.stringify({pid:process.pid,created_at:new Date().toISOString()}));}
catch{throw new Error(`real demo data directory is locked: ${lockPath}`);}
const base={PATH:process.env.PATH??'/usr/bin:/bin',TMPDIR:resolve(data,'tmp'),LANG:process.env.LANG??'en_US.UTF-8',NODE_ENV:'development',DEMO_MODE:'true',HOST:'127.0.0.1'};
const select=names=>Object.fromEntries(names.filter(name=>process.env[name]!==undefined).map(name=>[name,process.env[name]]));
const jobEnv=select(['JOB_RUNNER','JOB_SSH_HOST','JOB_SSH_USER','JOB_SSH_PORT','JOB_SSH_KEY_PATH','JOB_SUBMIT_CMD','JOB_STATUS_CMD','JOB_STOP_CMD','JOB_CHECKPOINT_CMD','JOB_TIMEOUT_MS','JOB_MAX_OUTPUT_BYTES','JOB_DRY_RUN','JOB_ALLOWED_PROJECT_IDS','JOB_ALLOWED_TARGETS','JOB_ALLOWED_LEASE_IDS','JOB_TRUST_LOCAL_LEASE_ATTESTATION','JOB_MAX_ACTIVE']);
const piEnv=select(['PI_MODEL_PROVIDER','PI_MODEL_ID','PI_MODELS_PATH','PI_AUTH_PATH','PI_RUN_TIMEOUT_MS']);
let stopping=false,recordSequence=0;
async function record(state){const temp=resolve(data,`processes.${process.pid}.${++recordSequence}.tmp`);await writeFile(temp,JSON.stringify({state,supervisor_pid:process.pid,children:children.map(c=>({name:c.name,pid:c.process.pid,exit_code:c.process.exitCode,signal:c.process.signalCode})),updated_at:new Date().toISOString()},null,2),{mode:0o600});await rename(temp,resolve(data,'processes.json'));}
async function stop(){
 if(stopping)return;stopping=true;await record('stopping');for(const c of children)if(c.process.exitCode===null&&c.process.signalCode===null)c.process.kill('SIGTERM');
 const timer=setTimeout(()=>{for(const c of children)if(c.process.exitCode===null&&c.process.signalCode===null)c.process.kill('SIGKILL');},12000);
 await Promise.all(children.map(c=>new Promise(r=>c.process.exitCode!==null||c.process.signalCode!==null?r():c.process.once('exit',r))));clearTimeout(timer);
 await record('stopped');await lock.close();await unlink(lockPath);
}
process.on('SIGTERM',()=>void stop());process.on('SIGINT',()=>void stop());
function start(name,file,env){
 const child=spawn(process.execPath,['--import','tsx',file],{cwd:root,env:{...base,...env},stdio:['ignore','pipe','pipe']});children.push({name,process:child});
 child.stdout.on('data',d=>process.stdout.write(`[${name}] ${d}`));child.stderr.on('data',d=>process.stderr.write(`[${name}] ${d}`));
 child.on('exit',code=>{if(!stopping){console.error(`${name} exited (${code})`);process.exitCode=code??1;void stop();}});return child;
}
async function ready(url,child){const deadline=Date.now()+45000;while(Date.now()<deadline){if(stopping||child.exitCode!==null||child.signalCode!==null)throw new Error('service exited during startup');try{const r=await fetch(url,{signal:AbortSignal.timeout(1000)});if(r.ok)return;}catch{}await new Promise(r=>setTimeout(r,200));}throw new Error(`readiness timed out: ${url}`);}
try{
 const harnessUrl=`http://127.0.0.1:${harnessPort}`,workerUrl=`http://127.0.0.1:${workerPort}`,apiUrl=`http://127.0.0.1:${apiPort}`;
 const harness=start('harness','apps/harness/src/main.ts',{PORT:String(harnessPort),DATABASE_URL:process.env.DATABASE_URL,DB_SCHEMA:schema,ADAPTER_MODE:'fixture',JOB_ADAPTER:'command',DATA_DIR:data,DEFAULT_MODEL_PROVIDER:process.env.PI_MODEL_PROVIDER,DEFAULT_MODEL_ID:process.env.PI_MODEL_ID,...jobEnv});await record('starting');await ready(`${harnessUrl}/ready`,harness);
 const worker=start('worker','apps/worker/src/main.ts',{PORT:String(workerPort),HARNESS_URL:harnessUrl,PI_ENGINE:'pi',PI_WORKSPACE_ROOT:resolve(data,'pi-workspaces'),WORKER_ID:'worker',HOME:homedir(),...piEnv});await record('starting');await ready(`${workerUrl}/ready`,worker);
 const api=start('api','apps/api/src/main.ts',{PORT:String(apiPort),HARNESS_URL:harnessUrl,WORKER_HEALTH_URL:`${workerUrl}/ready`,SERVE_WEB:'true'});await ready(`${apiUrl}/ready`,api);await record('ready');
 console.log(`\nReal model + command job test workspace: ${apiUrl}\nModel: ${process.env.PI_MODEL_PROVIDER}/${process.env.PI_MODEL_ID}; job runner: ${process.env.JOB_RUNNER}; dry run: ${process.env.JOB_DRY_RUN==='1'}\nProject system: fixture; object store: local. Demo token: demo-user-token\nCtrl+C stops only these project services, not external jobs or PostgreSQL.`);
}catch(error){console.error(error instanceof Error?error.message:'startup failed');process.exitCode=1;await stop();}
