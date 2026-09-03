import { id, type Database, type DbRow } from '@harness/db';
import { publicEventData, publicSummary, requireRule } from '@harness/domain';
import type { ProjectProjection } from '@harness/contracts';
import { isReservedSystemWorkitem } from '../leader/activation.js';
import { planAwaitsConfirmation } from '../plan-gate.js';

/**
 * WBS-6.3 single run-view projection.
 *
 * One snapshot is read with at most three SQL statements (project row, aggregate counts, events) no
 * matter how many workitems a project has. `run-summary` and `workitem run` are both derived from
 * this snapshot so phases, progress, blocked reasons and delivery readiness can never disagree.
 */

export type RunPhase='clarifying'|'routing'|'planning'|'awaiting_approval'|'executing'|'leader_review'|'awaiting_user_acceptance'|'accepted'|'rework'|'cancelled';
export interface RunProgress { done:number; accepted:number; total:number; percent:number|null; plan_revision:number }
export interface RunBlocked { workitem_id:string|null; reason:string; since:string }
export interface RunEvent { type:string; at:string; summary:string }
export interface DeliveryBlocker { code:string; detail:string }
/** `all_attempts_released` / `no_attempts` are explicit proofs; `unreleased_attempts` is explicit absence. */
export type ReleaseProof='all_attempts_released'|'no_attempts'|'unreleased_attempts';
export interface RunCounts {
 workitems_total:number; workitems_accepted:number; active_attempts:number; writable_attempts:number; released_attempts:number;
 blocked:number; pending_approvals:number; open_jobs:number; unresolved_effects:number;
}
export interface PlanConfirmationStatus {
 required:boolean;
 awaiting_confirmation:boolean;
 confirmed:boolean;
 plan_revision:number;
 confirmed_revision:number;
 rationale:string|null;
 awaiting_clarification?:boolean;
}
export interface RunSummary {
 project_id:string; lifecycle:string; phase:RunPhase; progress:RunProgress; active_attempts:number; pending_approvals:number;
 blocked:RunBlocked[]; last_event_at:string; recent_events:RunEvent[]; leader:{member_id:string|null;state:'active'|'idle'|'unknown'};
 stale:boolean; delivery_ready:boolean; paused?:boolean; paused_workitem_count?:number;
 counts:RunCounts; delivery_blockers:DeliveryBlocker[]; release_proof:ReleaseProof; last_event_at_seq:string|null;
 plan_confirmation?:PlanConfirmationStatus;
}
export interface WorkitemRunAttempt {
 attempt_id:string; epoch:number; phase:string; started_at:string; ended_at:string|null; evidence:string[]; snapshot_generation:number;
 tool_calls:{tool:string;at:string;outcome:string;ms:number|null}[]; artifacts:{asset_id:string;version:string;validation:string}[];
 blocked_reason?:string;
}
export interface RunApproval { approval_id:string; workitem_id:string|null; state:string; decided_by:string|null; reason:string|null; at:string }
export interface WorkitemRun {
 workitem_id:string; revision:number; attempts:WorkitemRunAttempt[]; side_chat_enabled:true;
 freshness:{observed_at:string;stale:boolean};
 counts:RunCounts; delivery_ready:boolean; blocked:RunBlocked[]; last_event_at:string; phase:RunPhase; approvals:RunApproval[];
}

export interface SnapshotAttempt {
 attempt_id:string; workitem_id:string; epoch:number; phase:string; writable:boolean;
 started_at:string; ended_at:string|null; evidence:string[]; snapshot_generation:number; binding_generation:number;
}
export interface SnapshotEvent { source:'recent'|'blocked'|'timeline'; seq:string; kind:string; at:string; data:Record<string,unknown> }
export interface RunViewSnapshot {
 project_id:string; lifecycle:string; phase:RunPhase; progress:RunProgress; counts:RunCounts;
 active_attempts:number; pending_approvals:number; blocked:RunBlocked[];
 last_event_at:string; last_event_at_seq:string|null; recent_events:RunEvent[]; events:SnapshotEvent[]; attempts:SnapshotAttempt[]; approvals:RunApproval[];
 leader:{member_id:string|null;state:'active'|'idle'|'unknown'};
 stale:boolean; delivery_ready:boolean; delivery_blockers:DeliveryBlocker[]; release_proof:ReleaseProof;
 paused:boolean; paused_workitem_count:number; awaiting_clarification:boolean;
 observed_at:string; workitem_id:string|null;
 /** Projection the snapshot was taken from; internal, never serialised by the summary. */
 project:ProjectProjection;
}

const iso=(value:unknown):string=>new Date(String(value)).toISOString();
const asObject=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const asRows=(value:unknown):Record<string,unknown>[]=>Array.isArray(value)?value.map(asObject):[];

/**
 * Business progress ignores the reserved `__leader_plan__` entry: it stays in the plan (the planning
 * lane depends on it) but it is never dispatched, never accepted, and must not keep a finished
 * project below 100%.
 */
export function computeProgress(data:ProjectProjection|null):RunProgress {
 const items=(data?.workitems??[]).filter(w=>w.state!=='cancelled'&&w.state!=='superseded'&&!isReservedSystemWorkitem(w.id)),done=items.filter(w=>w.state==='done'&&w.accepted).length,total=items.length;
 return {done,accepted:done,total,percent:total?Math.floor(done*100/total):null,plan_revision:Number(data?.plan_revision??0)};
}
export function deriveRunPhase(input:{lifecycle:string;progress:RunProgress;activeAttempts:number;pendingApprovals:number;workitems:ProjectProjection['workitems'];deliveryReady:boolean}):RunPhase {
 if(input.lifecycle==='accepted')return 'accepted';
 if(input.lifecycle==='cancelled')return 'cancelled';
 if(input.progress.total===0)return 'planning';
 if(input.activeAttempts>0)return 'executing';
 if(input.pendingApprovals>0)return 'awaiting_approval';
 if(input.workitems.some(w=>w.state==='in_progress'||w.state==='awaiting_leader_review'))return 'leader_review';
 if(input.progress.done===input.progress.total&&input.deliveryReady)return 'awaiting_user_acceptance';
 if(input.workitems.some(w=>w.state==='failed'||w.state==='blocked'))return 'rework';
 // Every workitem accepted but delivery is not ready: execution/effects are still settling, so the phase
 // must not claim `awaiting_user_acceptance` (CONTRACTS 3.3).
 if(input.progress.done===input.progress.total&&!input.deliveryReady)return 'executing';
 return 'planning';
}

async function projectRow(db:Database,tenant:string,projectId:string):Promise<DbRow&{data:ProjectProjection}> {
 const row=(await db.query('SELECT * FROM project_projections WHERE tenant_id=$1 AND id=$2',[tenant,projectId])).rows[0];
 requireRule(row,'project_not_found');return row as DbRow&{data:ProjectProjection};
}

const AGGREGATE_SQL=`WITH scoped AS (
  SELECT a.id,a.phase,a.writable,a.epoch,a.snapshot_generation,a.recovery_cursor,a.created_at,
         b.workitem_id,b.generation AS binding_generation,b.state AS binding_state
  FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
  WHERE b.tenant_id=$1 AND b.project_id=$2
)
SELECT
 (SELECT count(*)::int FROM scoped WHERE binding_state<>'released' AND phase IN ('created','running','waiting_external','recovering')) AS active_attempts,
 (SELECT count(*)::int FROM scoped WHERE binding_state<>'released' AND writable) AS writable_attempts,
 (SELECT count(*)::int FROM scoped WHERE binding_state='released') AS released_attempts,
 (SELECT count(*)::int FROM scoped WHERE binding_state<>'released') AS unreleased_attempts,
 (SELECT count(*)::int FROM commands WHERE tenant_id=$1 AND project_id=$2 AND status='awaiting_approval') AS pending_approvals,
 (SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'payload',payload,'created_at',created_at) ORDER BY created_at,id),'[]'::jsonb) FROM commands WHERE tenant_id=$1 AND project_id=$2 AND status='awaiting_approval') AS pending,
 (SELECT count(*)::int FROM logical_effects WHERE tenant_id=$1 AND project_id=$2 AND state IN ('admitted','possibly_dispatched','quarantined')) AS unresolved_effects,
 (SELECT count(*)::int FROM job_handles WHERE tenant_id=$1 AND project_id=$2 AND (observed_state NOT IN ('succeeded','failed','stopped') OR data->>'lease_state' NOT IN ('invalid','released'))) AS open_jobs,
 (SELECT to_jsonb(l) FROM leader_sessions l WHERE l.tenant_id=$1 AND l.project_id=$2) AS leader,
 (SELECT COALESCE(barrier,false) FROM policy_projections WHERE tenant_id=$1 AND scope=$2) AS project_barrier,
 (SELECT coalesce(jsonb_agg(jsonb_build_object('approval_id',id,'workitem_id',workitem_id,'state',state,'decided_by',decided_by,
   'reason',decision_reason,'at',updated_at) ORDER BY created_at,id),'[]'::jsonb)
   FROM approval_requests WHERE tenant_id=$1 AND project_id=$2) AS approvals,
 (SELECT coalesce(jsonb_agg(jsonb_build_object('attempt_id',id,'workitem_id',workitem_id,'epoch',epoch,'phase',phase,'writable',writable,
   'created_at',created_at,'recovery_cursor',coalesce(recovery_cursor,'{}'::jsonb),'snapshot_generation',snapshot_generation,
   'binding_generation',binding_generation) ORDER BY created_at,id),'[]'::jsonb) FROM scoped) AS attempts`;

const EVENTS_SQL=`WITH recent AS (
  SELECT 'recent'::text AS source, seq, kind, data, created_at FROM project_events
  WHERE tenant_id=$1 AND project_id=$2 ORDER BY seq DESC LIMIT 20
), blocked AS (
  SELECT DISTINCT ON (data->>'workitem_id') 'blocked'::text AS source, seq, kind, data, created_at FROM project_events
  WHERE tenant_id=$1 AND project_id=$2 AND kind='run.blocked' AND data->>'workitem_id' IS NOT NULL
  ORDER BY data->>'workitem_id', seq DESC
), timeline AS (
  SELECT 'timeline'::text AS source, seq, kind, data, created_at FROM project_events
  WHERE $3::text IS NOT NULL AND tenant_id=$1 AND project_id=$2
    AND kind IN ('tool.started','tool.finished','run.blocked','run.phase_changed','ExecutionSettled')
    AND (data->>'workitem_id'=$3 OR data->>'attempt_id'=ANY($4::text[]))
  ORDER BY seq LIMIT 1000
)
SELECT * FROM recent UNION ALL SELECT * FROM blocked UNION ALL SELECT * FROM timeline ORDER BY seq`;

export interface ReadRunViewOptions { freshnessMs?:number; workitemId?:string }

/** Single read-model entry point: three queries, one snapshot, every projection derives from it. */
export async function readRunView(db:Database,tenant:string,projectId:string,options:ReadRunViewOptions={}):Promise<RunViewSnapshot> {
 const freshnessMs=options.freshnessMs??900000,workitemId=options.workitemId??null;
 const project=await projectRow(db,tenant,projectId),data=project.data,progress=computeProgress(data);
 const aggregate=(await db.query(AGGREGATE_SQL,[tenant,projectId])).rows[0]??{};
 const attempts=asRows(aggregate.attempts).map(row=>({
  attempt_id:String(row.attempt_id),workitem_id:String(row.workitem_id),epoch:Number(row.epoch),phase:String(row.phase),
  writable:Boolean(row.writable),started_at:iso(row.created_at),ended_at:null as string|null,
  evidence:Array.isArray(asObject(row.recovery_cursor).evidence)?(asObject(row.recovery_cursor).evidence as unknown[]).map(String):[],
  snapshot_generation:Number(row.snapshot_generation),binding_generation:Number(row.binding_generation),
 })).sort((left,right)=>left.started_at.localeCompare(right.started_at)||left.attempt_id.localeCompare(right.attempt_id));
 const scopedAttemptIds=workitemId?attempts.filter(attempt=>attempt.workitem_id===workitemId).map(attempt=>attempt.attempt_id):[];
 const eventRows=(await db.query(EVENTS_SQL,[tenant,projectId,workitemId,scopedAttemptIds])).rows.map(row=>({
  source:String(row.source) as SnapshotEvent['source'],seq:String(row.seq),kind:String(row.kind),at:iso(row.created_at),data:asObject(row.data),
 }));
 const approvals:RunApproval[]=asRows(aggregate.approvals).map(row=>({
  approval_id:String(row.approval_id),workitem_id:row.workitem_id===null||row.workitem_id===undefined?null:String(row.workitem_id),
  state:String(row.state),decided_by:row.decided_by===null||row.decided_by===undefined?null:String(row.decided_by),
  reason:row.reason===null||row.reason===undefined?null:String(row.reason),at:iso(row.at),
 }));
 const recent=eventRows.filter(event=>event.source==='recent').sort((left,right)=>Number(left.seq)-Number(right.seq));
 const blockedEvents=eventRows.filter(event=>event.source==='blocked');
 const timeline=eventRows.filter(event=>event.source==='timeline');

 const terminal=new Map<string,string>();
 for(const event of timeline) {
  if(!['run.phase_changed','ExecutionSettled'].includes(event.kind))continue;
  const attemptId=String(event.data.attempt_id??''),phase=String(event.data.phase??'');
  if(attemptId&&['succeeded','failed','cancelled','unknown'].includes(phase))terminal.set(attemptId,event.at);
  if(event.kind==='ExecutionSettled'&&attemptId)terminal.set(attemptId,event.at);
 }
 for(const attempt of attempts)attempt.ended_at=terminal.get(attempt.attempt_id)??null;

 const activeAttempts=Number(aggregate.active_attempts??0),writable=Number(aggregate.writable_attempts??0);
 const released=Number(aggregate.released_attempts??0),unreleased=Number(aggregate.unreleased_attempts??0);
 const pendingApprovals=Number(aggregate.pending_approvals??0),openJobs=Number(aggregate.open_jobs??0);
 const unresolvedEffects=Number(aggregate.unresolved_effects??0);
 const pending=asRows(aggregate.pending);

 const eventReason=new Map<string,{reason:string;since:string}>();
 for(const event of blockedEvents) {
  const workitemKey=String(event.data.workitem_id??'');
  if(!workitemKey)continue;
  eventReason.set(workitemKey,{reason:String(event.data.reason??event.data.reason_code??'blocked'),since:event.at});
 }
 const blocked:RunBlocked[]=[];
 for(const work of data.workitems.filter(w=>w.state==='blocked'&&!isReservedSystemWorkitem(w.id))) {
  const seen=eventReason.get(work.id);
  blocked.push({workitem_id:work.id,reason:seen?.reason??'workitem_blocked',since:seen?.since??iso(project.observed_at)});
 }
 const known=new Set(blocked.map(item=>item.workitem_id));
 for(const command of pending) {
  const payload=asObject(command.payload),commandWorkitem=typeof payload.workitem_id==='string'?payload.workitem_id:null;
  const key=commandWorkitem??`command:${String(command.id)}`;
  if(known.has(key))continue;known.add(key);blocked.push({workitem_id:commandWorkitem,reason:'approval_required',since:iso(command.created_at)});
 }

 const deliveryBlockers:DeliveryBlocker[]=[];
 if(progress.total===0)deliveryBlockers.push({code:'no_workitems',detail:'project has no accept-able workitem yet'});
 else if(progress.done!==progress.total)deliveryBlockers.push({code:'workitems_incomplete',detail:`${progress.done}/${progress.total} workitems accepted`});
 if(unreleased>0)deliveryBlockers.push({code:'unreleased_attempt',detail:`${unreleased} attempt(s) still hold a binding`});
 if(writable>0)deliveryBlockers.push({code:'writable_attempt',detail:`${writable} attempt(s) can still mutate the workspace`});
 if(unresolvedEffects>0)deliveryBlockers.push({code:'unresolved_effect',detail:`${unresolvedEffects} effect(s) not confirmed/rejected`});
 if(openJobs>0)deliveryBlockers.push({code:'open_job',detail:`${openJobs} job(s) not in a terminal released state`});
 if(pendingApprovals>0)deliveryBlockers.push({code:'pending_approval',detail:`${pendingApprovals} command(s) awaiting approval`});
 const releaseProof:ReleaseProof=released>0&&unreleased===0?'all_attempts_released':released===0&&unreleased===0?'no_attempts':'unreleased_attempts';
 const deliveryReady=progress.total>0&&progress.done===progress.total&&writable===0&&unresolvedEffects===0&&openJobs===0&&pendingApprovals===0;

 const lifecycle=String(data.lifecycle??'active');
 const isSandbox=data.workspace_mode==='sandbox_v1';
 const confirmedRev=Number(data.plan_confirmed_revision??0);
 const projectPaused=Boolean(aggregate.project_barrier);
 const pausedWorkitemCount=(data.workitems??[]).filter(w=>!isReservedSystemWorkitem(w.id)&&w.state==='paused'&&w.meta?.user_paused===true).length;
 const latestClarifyEvt=[...recent].reverse().find(e=>e.kind==='leader.replied'||e.kind==='leader_user_message'||e.kind==='plan.recorded');
 const awaitingClarification=isSandbox&&lifecycle==='active'&&progress.total===0&&latestClarifyEvt?.kind==='leader.replied';
 const awaitingPlanConfirm=isSandbox&&lifecycle==='active'&&progress.total>0&&planAwaitsConfirmation(data);
 const rawPhase=deriveRunPhase({lifecycle,progress,activeAttempts,pendingApprovals,workitems:data.workitems.filter(w=>!isReservedSystemWorkitem(w.id)),deliveryReady});
 const phase:RunPhase=awaitingClarification&&activeAttempts===0?'clarifying':awaitingPlanConfirm&&activeAttempts===0?'awaiting_approval':rawPhase;
 const leaderRow=aggregate.leader?asObject(aggregate.leader):null;
 const observed=project.observed_at;
 const counts:RunCounts={
  workitems_total:progress.total,workitems_accepted:progress.done,active_attempts:activeAttempts,writable_attempts:writable,
  released_attempts:released,blocked:blocked.length,pending_approvals:pendingApprovals,open_jobs:openJobs,unresolved_effects:unresolvedEffects,
 };
 return {
  project_id:projectId,lifecycle,phase,progress,counts,active_attempts:activeAttempts,pending_approvals:pendingApprovals,blocked,
  last_event_at:recent.at(-1)?.at??iso(observed),last_event_at_seq:recent.at(-1)?.seq??null,
  recent_events:recent.map(event=>({type:event.kind,at:event.at,summary:publicSummary(event.kind,publicEventData(event.data))})),
  events:[...timeline,...recent.filter(e=>e.kind==='plan.recorded')],attempts,approvals,
  leader:{member_id:leaderRow?.leader_id?String(leaderRow.leader_id):null,state:!leaderRow?'unknown':leaderRow.holder&&new Date(String(leaderRow.lease_deadline)).getTime()>Date.now()?'active':'idle'},
  stale:Boolean(project.stale_reason)||Date.now()-new Date(String(observed)).getTime()>freshnessMs,
  delivery_ready:deliveryReady,delivery_blockers:deliveryBlockers,release_proof:releaseProof,
  paused:projectPaused,paused_workitem_count:pausedWorkitemCount,awaiting_clarification:awaitingClarification,
  observed_at:iso(observed),workitem_id:workitemId,project:data,
 };
}

export function runSummaryFromSnapshot(snapshot:RunViewSnapshot):RunSummary {
 const isSandbox=snapshot.project.workspace_mode==='sandbox_v1';
 const confirmedRev=Number(snapshot.project.plan_confirmed_revision??0);
 const latestPlanEvt=[...snapshot.events].reverse().find(e=>e.kind==='plan.recorded');
 const rationale=typeof latestPlanEvt?.data?.rationale==='string'?latestPlanEvt.data.rationale:null;
 const awaitingConfirm=snapshot.lifecycle==='active'&&snapshot.progress.total>0&&planAwaitsConfirmation(snapshot.project);
 const planConfirmation:PlanConfirmationStatus|undefined=isSandbox?{
  required:true,
  awaiting_confirmation:awaitingConfirm,
  confirmed:confirmedRev>0&&!awaitingConfirm,
  plan_revision:snapshot.progress.plan_revision,
  confirmed_revision:confirmedRev,
  rationale,
  awaiting_clarification:snapshot.awaiting_clarification,
 }:undefined;
 return {
  project_id:snapshot.project_id,lifecycle:snapshot.lifecycle,phase:snapshot.phase,progress:snapshot.progress,
  active_attempts:snapshot.active_attempts,pending_approvals:snapshot.pending_approvals,blocked:snapshot.blocked,
  last_event_at:snapshot.last_event_at,recent_events:snapshot.recent_events,leader:snapshot.leader,stale:snapshot.stale,
  delivery_ready:snapshot.delivery_ready,paused:snapshot.paused,paused_workitem_count:snapshot.paused_workitem_count,counts:snapshot.counts,delivery_blockers:snapshot.delivery_blockers,
  release_proof:snapshot.release_proof,last_event_at_seq:snapshot.last_event_at_seq,
  ...(planConfirmation?{plan_confirmation:planConfirmation}:{}),
 };
}

/** Workitem view derives attempt timeline *and* the project-level counts from the same snapshot. */
export function workitemRunFromSnapshot(snapshot:RunViewSnapshot,workitemId:string):WorkitemRun {
 const project=snapshot.project,work=project.workitems.find(item=>item.id===workitemId);requireRule(work,'workitem_not_found');
 const attempts=snapshot.attempts.filter(attempt=>attempt.workitem_id===workitemId);
 return {
  workitem_id:workitemId,revision:work.revision,
  attempts:attempts.map(attempt=>{
   const attemptId=attempt.attempt_id,tool=new Map<string,WorkitemRunAttempt['tool_calls'][number]>();
   for(const event of snapshot.events) {
    if(String(event.data.attempt_id??'')!==attemptId)continue;
    if(event.kind==='tool.started'){const callId=String(event.data.tool_call_id??id());tool.set(callId,{tool:String(event.data.tool??event.data.action??'tool'),at:event.at,outcome:'running',ms:null});}
    if(event.kind==='tool.finished'){const callId=String(event.data.tool_call_id??''),prior=callId?tool.get(callId):undefined;tool.set(callId||id(),{tool:String(event.data.tool??prior?.tool??'tool'),at:prior?.at??event.at,outcome:String(event.data.outcome??'unknown'),ms:typeof event.data.duration_ms==='number'?event.data.duration_ms:null});}
   }
   const blockEvent=snapshot.events.filter(event=>event.kind==='run.blocked'&&(String(event.data.attempt_id??'')===attemptId||String(event.data.workitem_id??'')===workitemId)).at(-1);
   const base:WorkitemRunAttempt={
    attempt_id:attemptId,epoch:attempt.epoch,phase:attempt.phase,started_at:attempt.started_at,ended_at:attempt.ended_at,
    evidence:attempt.evidence,snapshot_generation:attempt.snapshot_generation,tool_calls:[...tool.values()],
    artifacts:workitemAssets(project,attemptId).map(asset=>({asset_id:asset.id,version:asset.version,validation:asset.validation})),
   };
   if(blockEvent)return {...base,blocked_reason:String(blockEvent.data.reason??blockEvent.data.reason_code??'blocked')};
   return base;
  }),
  side_chat_enabled:true,
  freshness:{observed_at:snapshot.observed_at,stale:snapshot.stale},
  counts:snapshot.counts,delivery_ready:snapshot.delivery_ready,blocked:snapshot.blocked,last_event_at:snapshot.last_event_at,phase:snapshot.phase,
  approvals:snapshot.approvals.filter(approval=>approval.workitem_id===workitemId),
 };
}
function workitemAssets(project:ProjectProjection,attemptId:string):ProjectProjection['assets'] {
 return project.assets.filter(asset=>asset.producer_attempt===attemptId);
}