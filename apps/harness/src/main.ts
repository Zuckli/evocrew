import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Database } from '@harness/db';
import { FilePmFixture, FileToolFixture, LocalObjectStore, JobAdapterFixture, CommandJobAdapter, commandJobConfig, JobToolAdapter, PlaneHttpClient, planeConfig, PlaneNativeClient, PlanePmAdapter, type ToolAdapter } from '@harness/adapters';
import { parseJsonEnv, port, requireEnv, serviceIdentitySchema } from '../../../packages/contracts/src/runtime/config.js';
import { closeHttp } from '../../../packages/contracts/src/runtime/shutdown.js';
import { HarnessService } from './gateway.js';
import { buildHarnessApp } from './app.js';
import { JobReconciler } from './job-reconciler.js';
import { bootstrapDemo } from './bootstrap.js';
import { testJobAdmission } from './test-job-admission.js';
import { configureSuperagent } from './superagent.js';
import { settleDecisionApplications } from './decision-application.js';
import { consoleLogger, systemClock } from './context.js';
import { modelQueueOptionsFromEnv, ModelQueue } from './model-queue.js';
import { FixtureLeaderPlanner } from './leader/fixture-planner.js';
import { ModelLeaderReviewer, type ReviewThinkingLevel } from './leader/review.js';
const demo=process.env.DEMO_MODE==='true',mode=process.env.ADAPTER_MODE??(demo?'fixture':'unconfigured'),pmMode=process.env.PM_ADAPTER??'fixture';
if(!['fixture','plane'].includes(pmMode))throw new Error('PM_ADAPTER must be fixture or plane');
if(mode!=='fixture')throw new Error('Select ADAPTER_MODE=fixture explicitly for the local tool and job backends.');
const url=requireEnv(process.env.DATABASE_URL,'DATABASE_URL');
if(demo&&!['/harness_dev','/harness_test','/harness'].includes(new URL(url).pathname))throw new Error('demo may only use dedicated harness databases');
const db=new Database(url,process.env.DB_SCHEMA??'harness',Number(process.env.DB_POOL_MAX??10));if(demo&&process.env.AUTO_MIGRATE!=='false')await db.migrate();else await db.query('SELECT version FROM schema_migrations');
const dataRoot=resolve(process.env.DATA_DIR??'.data');
let plane:PlanePmAdapter|null=null;
if(pmMode==='plane'){const native=new PlaneNativeClient(new PlaneHttpClient(await planeConfig()),resolve(dataRoot,'plane','requests.json'));if(process.env.PLANE_CAPABILITY_FILE)await native.loadCapabilities(process.env.PLANE_CAPABILITY_FILE);plane=new PlanePmAdapter(native,resolve(dataRoot,'plane','authority.json'),resolve(dataRoot,'plane','mirror.json'));await plane.reconcileStartup();}
const pm=plane??new FilePmFixture(resolve(dataRoot,'fixture-pm.json')),fileTools=new FileToolFixture(resolve(dataRoot,'fixture-tools.json')),objects=new LocalObjectStore(resolve(dataRoot,'objects'));
const jobMode=process.env.JOB_ADAPTER??'fixture';if(!['fixture','command'].includes(jobMode))throw new Error('JOB_ADAPTER must be fixture or command');
const jobConfig=jobMode==='command'?commandJobConfig(process.env):null;
const jobs=jobConfig?new CommandJobAdapter(resolve(dataRoot,'command-jobs.json'),jobConfig):new JobAdapterFixture(resolve(dataRoot,'fixture-jobs.json')),jobTools=new JobToolAdapter(jobs);
const jobActions=['submit_job','stop_job','release_lease','list_checkpoints'];
const tools:ToolAdapter=jobConfig?jobTools:{profile:{...fileTools.profile,backend:'composite-fixture'},execute:input=>jobActions.includes(input.action)?jobTools.execute(input):fileTools.execute(input),reconcile:input=>jobActions.includes(input.action)?jobTools.reconcile(input):fileTools.reconcile(input)};
const provider=process.env.DEFAULT_MODEL_PROVIDER,modelId=process.env.DEFAULT_MODEL_ID;
if(Boolean(provider)!==Boolean(modelId))throw new Error('DEFAULT_MODEL_PROVIDER and DEFAULT_MODEL_ID must be set together');
let rationaleEnhancer:((input:{text:string;proposal:import('./decisions.js').DecisionProposal})=>Promise<string>)|undefined;
let modelReviewer:ModelLeaderReviewer|undefined;
let sideChatModelRunner:((input:{systemPrompt:string;turns:{role:'user'|'assistant';text:string}[]})=>Promise<string>)|undefined;
const piProvider=process.env.PI_MODEL_PROVIDER,piModelId=process.env.PI_MODEL_ID;
if(Boolean(piProvider)!==Boolean(piModelId))throw new Error('PI_MODEL_PROVIDER and PI_MODEL_ID must be set together');
const reviewProvider=process.env.PI_REVIEW_MODEL_PROVIDER??process.env.PI_LEADER_MODEL_PROVIDER??piProvider;
const reviewModelId=process.env.PI_REVIEW_MODEL_ID??process.env.PI_LEADER_MODEL_ID??piModelId;
const rawReviewThinking=(process.env.PI_REVIEW_THINKING_LEVEL??process.env.PI_LEADER_THINKING_LEVEL??process.env.PI_DEFAULT_THINKING_LEVEL??'off').trim().toLowerCase();
const reviewThinking:ReviewThinkingLevel=(['off','minimal','low','medium','high','xhigh','max'].includes(rawReviewThinking)?rawReviewThinking:'off') as ReviewThinkingLevel;
let boundReviewerModel:string|null=null;
if(piProvider&&piModelId){try{const runtime=await ModelRuntime.create({modelsPath:resolve(process.env.PI_MODELS_PATH??resolve(homedir(),'.pi/agent/models.json')),authPath:resolve(process.env.PI_AUTH_PATH??resolve(homedir(),'.pi/agent/auth.json')),modelsStorePath:resolve(dataRoot,'pi-workspaces','models-store.json'),allowModelNetwork:false,refreshOnCreate:false});const model=runtime.getModel(piProvider,piModelId);const revModel=reviewProvider&&reviewModelId?runtime.getModel(reviewProvider,reviewModelId)??model:model;if(revModel){const revP=revModel.provider,revId=revModel.id;modelReviewer=new ModelLeaderReviewer(runtime,revP,revId,{thinkingLevel:reviewThinking});boundReviewerModel=`${revP}/${revId}@${reviewThinking}`;}if(model){rationaleEnhancer=async({proposal})=>{const result=await runtime.complete(model,{messages:[{role:'user',content:`请把下面的项目归属决策理由改写成一句简洁、对用户友好的中文，不要编造事实，只输出这句话：\n${proposal.rationale}`,timestamp:Date.now()}]},{maxTokens:1024,signal:AbortSignal.timeout(15000)});return result.content.filter(c=>c.type==='text').map(c=>c.text).join('').trim();};sideChatModelRunner=async({systemPrompt,turns})=>{const result=await runtime.complete(model,{systemPrompt,messages:turns.map((t,idx)=>({role:t.role,content:t.text,timestamp:Date.now()-((turns.length-idx)*1000)})) as never},{maxTokens:2048,signal:AbortSignal.timeout(35000)});return result.content.filter(c=>c.type==='text').map(c=>c.text).join('').trim();};}}catch(error){console.error('rationale model unavailable:',error instanceof Error?error.message:'unknown');}}
const superagent=await configureSuperagent(process.env);if(superagent.engine==='rules'&&superagent.fallbackReason)console.error('superagent falls back to rules:',superagent.fallbackReason);
const modelQueue=new ModelQueue({...modelQueueOptionsFromEnv(process.env),logger:consoleLogger});
const basePlanner=new FixtureLeaderPlanner();
const leaderPlanner=modelReviewer?{name:modelReviewer.name,plan:basePlanner.plan.bind(basePlanner),review:modelReviewer.review.bind(modelReviewer)}:basePlanner;
const effectiveProvider=provider??piProvider,effectiveModelId=modelId??piModelId;
const service=new HarnessService({db,pm,tools,objects,jobs,clock:systemClock,logger:consoleLogger,modelQueue,leaderPlanner,...(jobConfig?{toolAdmission:testJobAdmission(process.env)}:{}),...(effectiveProvider&&effectiveModelId?{defaultRuntime:{model:{provider:effectiveProvider,id:effectiveModelId}}}:{}),...(rationaleEnhancer?{rationaleEnhancer}:{}),superagent});
const defaults=demo?{[process.env.INTERNAL_API_TOKEN??'fixture-api-token']:{kind:'api',tenant:'demo',id:'api'},[process.env.WORKER_TOKEN??'fixture-worker-token']:{kind:'worker',tenant:'demo',id:'worker'},[process.env.SCHEDULER_TOKEN??'fixture-scheduler-token']:{kind:'scheduler',tenant:'demo',id:'scheduler'}}:undefined;
const tokens=parseJsonEnv(process.env.INTERNAL_TOKENS??(defaults?JSON.stringify(defaults):undefined),z.record(z.string(),serviceIdentitySchema),'INTERNAL_TOKENS');
if(demo&&!plane)await bootstrapDemo(service);
const owner=process.env.POD_NAME??`harness-${randomUUID()}`;
let stopping=false,outboxKick:Promise<void>|null=null,leaderSettleKick:Promise<void>|null=null,leaderSettleAgain=false;
// A committed user turn must enter the Superagent/Leader lane in <10ms, not on the next 200ms tick.
// Non-overlapping: a kick that arrives while one is running is left to the periodic pump.
const kickOutbox=():void=>{
 if(stopping||outboxKick)return;
 outboxKick=(async()=>{try{await service.processOne(owner);}catch(error){console.error('harness outbox kick failed:',error instanceof Error?error.message:'unknown');}finally{outboxKick=null;}})();
};
// Settling a finished Leader attempt is ~5ms of SQL, so it must never queue behind the single sequential
// control cycle (outbox LLM calls, plane flush, reconcile). Its own non-overlapping pump keeps
// `leader_plan_applied`/`conversation_messages` within a few ms of `ExecutionSettled`. Unlike the outbox
// kick, a wake-up that arrives mid-settle is never dropped: it re-runs once more.
const kickLeaderSettle=():void=>{
 if(stopping)return;
 if(leaderSettleKick){leaderSettleAgain=true;return;}
 leaderSettleKick=(async()=>{
  try{
   do{
    leaderSettleAgain=false;
    try{await service.settleLeaderAttempts(owner);}catch(error){console.error('harness leader settle kick failed:',error instanceof Error?error.message:'unknown');}
   }while(leaderSettleAgain&&!stopping);
  }finally{leaderSettleKick=null;}
 })();
};
const app=buildHarnessApp(service,tokens,{job:{adapter:jobMode,runner:jobConfig?.runner??null,dry_run:jobConfig?.dryRun??false},onWorkEnqueued:kickOutbox,onAttemptSettled:kickLeaderSettle,...(sideChatModelRunner?{sideChatModelRunner}:{})}),watcher=new JobReconciler(db,jobs);let pending:Promise<void>|null=null,lastObserve=0,lastPlaneSync=0,lastPlanePoll=0,lastSettle=0,lastWork=0,lastReclaim=0,lastHandoffSweep=0,lastAttachmentSweep=0;
const planePollMs=Number(process.env.PLANE_POLL_INTERVAL_MS??0);if(!Number.isInteger(planePollMs)||planePollMs<0||planePollMs>86400000||(planePollMs>0&&planePollMs<1000))throw new Error('PLANE_POLL_INTERVAL_MS must be 0 or between 1000 and 86400000');
app.get('/ready',async(_r,reply)=>{try{await db.query('SELECT 1');return {ready:!stopping,adapter_mode:mode,pm_adapter:pmMode};}catch{return reply.code(503).send({ready:false});}});
// One failing tick must never starve the rest of the cycle: `tickTimers` (the ReconcileProject pump) is
// the only thing that refreshes a stale project projection, so a phase that throws and kills the cycle
// used to lock the project into permanent `project_stale` — the failure prevented its own repair.
const phaseErrors=new Map<string,number>();
const phase=async(label:string,run:()=>Promise<unknown>):Promise<void>=>{try{await run();}catch(error){const now=Date.now(),last=phaseErrors.get(label)??0;phaseErrors.set(label,now);if(now-last>30000){const stack=error instanceof Error?error.stack?.split('\n').slice(1,3).join(' ')??'':'';console.error(`harness ${label} failed:`,error instanceof Error?error.message:'unknown',stack);}}};
const planeAdapter=plane;
const syncMissingPlaneProjectIds=async():Promise<void>=>{
 if(!planeAdapter)return;
 const missing=(await db.query('SELECT tenant_id,id FROM project_projections WHERE plane_project_id IS NULL')).rows;
 for(const row of missing){
  const view=await planeAdapter.viewStatus(String(row.tenant_id),String(row.id));
  if(view.plane_project_id){
   await db.query('UPDATE project_projections SET plane_project_id=$3 WHERE tenant_id=$1 AND id=$2 AND plane_project_id IS NULL',[row.tenant_id,row.id,view.plane_project_id]);
  }
 }
};
if(planeAdapter)await phase('plane-id-backfill',syncMissingPlaneProjectIds);
const timer=setInterval(()=>{if(stopping||pending)return;pending=(async()=>{
     await phase('outbox',async()=>{for(let i=0;i<20&&!stopping;i++)if(!await service.processOne(owner))break;});
     // A leaked lease is reclaimed by its own sweep: capacity must never wait for a new claim.
     if(Date.now()-lastReclaim>1000){await phase('lease-reclaim',()=>service.tickExpiredLeases());lastReclaim=Date.now();}
     // The 10 minute handoff idle timeout is settled by its own sweep as well as inside `appendMessage`.
     if(Date.now()-lastHandoffSweep>5000){await phase('handoff-sweep',()=>service.sweepExpiredHandoffs());lastHandoffSweep=Date.now();}
     // Hourly housekeeping: abandoned upload intents and stale staging rows can never be imported.
     if(Date.now()-lastAttachmentSweep>3600000){await phase('attachment-expire',()=>service.expireStaleConversationAttachments());lastAttachmentSweep=Date.now();}
     // Leader planning is an ordinary leader_decision attempt: open the lane, then apply it once settled.
     await phase('leader-attempt',()=>service.tickLeaderAttempts(owner));
     // Safety net only (the settle route kicks this pump directly); awaited through the same lock so
     // `settleLeaderAttempts` never overlaps itself.
     await phase('leader-settle',async()=>{kickLeaderSettle();const inflight=leaderSettleKick as Promise<void>|null;if(inflight)await inflight;});
     // Review settled results before dispatching, then run post-delivery Hermes skill reflections & final delivery synthesis.
     if(Date.now()-lastWork>1000){await phase('leader-review',()=>service.tickLeaderReview(owner));await phase('failure-reflection',()=>service.tickWorkerFailureReflections(owner));await phase('delivery-reflection',()=>service.tickPostDeliveryReflections(owner));await phase('leader-delivery',()=>service.tickLeaderDeliveries(owner));await phase('team-dream',()=>service.tickTeamDreams(owner));await phase('ready-dispatch',()=>service.tickReadyDispatch(owner));lastWork=Date.now();}
     if(Date.now()-lastObserve>5000){await phase('timers',()=>service.tickTimers());await phase('reconcile',()=>service.reconcileAll());await phase('policies',()=>service.refreshPolicies());await phase('job-observe',()=>watcher.observeRunning());lastObserve=Date.now();}
     if(Date.now()-lastSettle>10000){await phase('decision-settle',async()=>{const sweep=await settleDecisionApplications(db,service.repo);if(sweep.failed)console.error(`decision application settle failed for ${sweep.failed} decision(s)`);});lastSettle=Date.now();}
     // A Plane flush is bounded: at 60 requests/min per API key, a big flush would stall the whole control
// cycle (timers, dispatch, leases). Small and frequent keeps the mirror catching up without starving it.
     if(planeAdapter&&Date.now()-lastPlaneSync>1000){await phase('plane-flush',async()=>{const synced=await planeAdapter.flush(12);if(synced>0)await syncMissingPlaneProjectIds();});lastPlaneSync=Date.now();}
     if(planeAdapter&&planePollMs>0&&Date.now()-lastPlanePoll>=planePollMs){await phase('plane-poll',async()=>{for(const change of await planeAdapter.pollExternal()){await service.recordPlaneExternalChange(change);await planeAdapter.ackExternal(change.id);}});lastPlanePoll=Date.now();}
})().catch(e=>{console.error('harness control cycle failed:',e instanceof Error?e.message:'unknown');}).finally(()=>{pending=null;});},200);
let shutdown:Promise<void>|null=null;
const stop=()=>{if(shutdown)return;stopping=true;clearInterval(timer);shutdown=(async()=>{const force=setTimeout(()=>process.exit(1),15000);force.unref();try{const active=pending as Promise<void>|null;if(active)await active;const settleKick=leaderSettleKick as Promise<void>|null;if(settleKick)await settleKick;await service.settleLeaderAttempts(owner).catch(()=>{});await closeHttp(app);await db.close();}finally{clearTimeout(force);}})();};
process.on('SIGTERM',stop);process.on('SIGINT',stop);
await app.listen({host:process.env.HOST??'127.0.0.1',port:port(process.env.PORT,4200)});console.log(JSON.stringify({service:'harness',pm:pm.profile.backend,job:jobMode,runner:jobConfig?.runner??null,dry_run:jobConfig?.dryRun??false,reviewer_model:boundReviewerModel,model_queue:modelQueue.stats}));
