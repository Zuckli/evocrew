import { spawn } from 'node:child_process';
import { mkdir, writeFile, access, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root=fileURLToPath(new URL('..',import.meta.url)),data=resolve(root,process.env.DEMO_DATA_DIR??'.data/demo'),children=[];
function readPort(name,fallback){const p=Number(process.env[name]??fallback);if(!Number.isInteger(p)||p<1024||p>65535)throw new Error(`${name} invalid`);return p;}
const apiPort=readPort('DEMO_API_PORT',4100),harnessPort=readPort('DEMO_HARNESS_PORT',4200),workerPort=readPort('DEMO_WORKER_PORT',4300);
if(new Set([apiPort,harnessPort,workerPort]).size!==3)throw new Error('service ports must be distinct');
await mkdir(data,{recursive:true});await mkdir(resolve(data,'tmp'),{recursive:true});
try{await access(resolve(root,'apps/web/dist/index.html'));}catch{throw new Error('Run npm run build before npm run demo.');}
const base={PATH:process.env.PATH??'',TMPDIR:resolve(data,'tmp'),LANG:process.env.LANG??'en_US.UTF-8',NODE_ENV:'development',DEMO_MODE:'true',HOST:'127.0.0.1'};
let stopping=false,recordSequence=0;
async function record(state){const temp=resolve(data,`processes.${process.pid}.${++recordSequence}.tmp`);await writeFile(temp,JSON.stringify({state,supervisor_pid:process.pid,children:children.map(c=>({name:c.name,pid:c.process.pid,exit_code:c.process.exitCode,signal:c.process.signalCode})),updated_at:new Date().toISOString()},null,2));await rename(temp,resolve(data,'processes.json'));}
async function stop(){if(stopping)return;stopping=true;await record('stopping');for(const c of children)if(c.process.exitCode===null&&c.process.signalCode===null)c.process.kill('SIGTERM');const timer=setTimeout(()=>{for(const c of children)if(c.process.exitCode===null&&c.process.signalCode===null)c.process.kill('SIGKILL');},8000);await Promise.all(children.map(c=>new Promise(r=>c.process.exitCode!==null||c.process.signalCode!==null?r():c.process.once('exit',r))));clearTimeout(timer);await record('stopped');}
process.on('SIGTERM',()=>void stop());process.on('SIGINT',()=>void stop());
function start(name,file,env){const child=spawn(process.execPath,['--import','tsx',file],{cwd:root,env:{...base,...env},stdio:['ignore','pipe','pipe']});children.push({name,process:child});child.stdout.on('data',d=>process.stdout.write(`[${name}] ${d}`));child.stderr.on('data',d=>process.stderr.write(`[${name}] ${d}`));child.on('exit',code=>{if(!stopping){console.error(`${name} exited (${code})`);process.exitCode=code??1;void stop();}});return child;}
async function ready(url,child){const deadline=Date.now()+30000;while(Date.now()<deadline){if(stopping||child.exitCode!==null||child.signalCode!==null)throw new Error('service exited during startup');try{const r=await fetch(url,{signal:AbortSignal.timeout(1000)});if(r.ok)return;}catch{}await new Promise(r=>setTimeout(r,200));}throw new Error(`readiness timed out: ${url}`);}
try{
 const harnessUrl=`http://127.0.0.1:${harnessPort}`,apiUrl=`http://127.0.0.1:${apiPort}`,workerUrl=`http://127.0.0.1:${workerPort}`;
 const harness=start('harness','apps/harness/src/main.ts',{PORT:String(harnessPort),DATABASE_URL:process.env.DATABASE_URL??'postgres://postgres@127.0.0.1:55491/harness_dev',DB_SCHEMA:process.env.DEMO_DB_SCHEMA??'harness',ADAPTER_MODE:'fixture',DATA_DIR:data});await record('starting');await ready(`${harnessUrl}/ready`,harness);
 const api=start('api','apps/api/src/main.ts',{PORT:String(apiPort),HARNESS_URL:harnessUrl,WORKER_HEALTH_URL:`${workerUrl}/ready`,SERVE_WEB:'true'});await record('starting');await ready(`${apiUrl}/ready`,api);
 const worker=start('worker','apps/worker/src/main.ts',{PORT:String(workerPort),HARNESS_URL:harnessUrl,PI_ENGINE:'fixture',WORKER_ID:'worker'});await ready(`${workerUrl}/ready`,worker);await record('ready');
 console.log(`\nLocal fixture workspace: ${apiUrl}\nDemo token: demo-user-token\nCtrl+C stops only these project services. PostgreSQL remains running.`);
}catch(error){console.error(error instanceof Error?error.message:error);process.exitCode=1;await stop();}
