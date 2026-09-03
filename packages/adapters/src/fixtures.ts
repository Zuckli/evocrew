/** Explicit external-system fixtures. Never selected implicitly in production. */
import { createHash } from 'node:crypto';
import { DomainError, requireRule, digest, type Approval, type PermissionMode } from '@harness/domain';
import type { ProjectProjection, SnapshotRef } from '@harness/contracts';
import type { AdapterCommand, AdapterResult, CapabilityProfile, ObjectStore, PmAdapter, ToolAdapter } from './ports.js';
export const FIXTURE_PROFILE:CapabilityProfile={backend:'fixture',version:'1',fixture:true,conditionalWrites:true,protectedPolicy:true,idempotency:{atomic:true,scope:'tenant',retentionMs:86400000,parameterConflict:true},evidenceDate:'2026-11-07',unknownCapabilities:[]};
export class MemoryObjectFixture implements ObjectStore {
 readonly bytes=new Map<string,Uint8Array>();
 async put(key:string,bytes:Uint8Array):Promise<Omit<SnapshotRef,'generation'>> {const checksum=`sha256:${createHash('sha256').update(bytes).digest('hex')}`;const old=this.bytes.get(key);requireRule(!old||Buffer.from(old).equals(Buffer.from(bytes)),'immutable_object_conflict');this.bytes.set(key,Uint8Array.from(bytes));return {key,digest:checksum,byte_length:bytes.length,object_version:checksum};}
 async get(ref:Pick<SnapshotRef,'key'|'digest'|'byte_length'|'object_version'>):Promise<Uint8Array> {const bytes=this.bytes.get(ref.key);requireRule(bytes,'object_not_found');const checksum=`sha256:${createHash('sha256').update(bytes).digest('hex')}`;requireRule(checksum===ref.digest&&ref.object_version===checksum&&bytes.length===ref.byte_length,'object_integrity_mismatch');return Uint8Array.from(bytes);}
}
export class PmFixture implements PmAdapter {
 readonly profile={...FIXTURE_PROFILE};
 readonly projects=new Map<string,{teamId:string;revision:number;data:ProjectProjection}>();
 readonly outcomes=new Map<string,{payload:string;result:AdapterResult}>();
 readonly policies=new Map<string,{mode:PermissionMode|null;version:number}>();
 /** Approval requests the harness surfaced through this PM; a real record, never a no-op. */
 readonly requests=new Map<string,{id:string;project_id:string;workitem_id:string;plan_digest:string;actions:string[];targets:string[];expires_at:number;reason:string|null;state:'requested'}>();
 readonly policyKeys=new Map<string,{request:string;result:{mode:PermissionMode|null;version:number;receipt:string}}>();
 readonly approvals=new Map<string,Approval>();
 key(tenant:string,id:string):string {return JSON.stringify([tenant,id]);}
 async readPolicy(tenant:string,scope:string){return structuredClone(this.policies.get(this.key(tenant,scope))??(scope==='*'?{mode:null,version:1}:null));}
 async readProject(tenant:string,projectId:string) {const p=this.projects.get(this.key(tenant,projectId));return p?{projectId,teamId:p.teamId,sourceRevision:p.revision,data:structuredClone(p.data),nativeRef:{backend:'fixture',workspace:tenant,type:'project',id:projectId}}:null;}
 async execute(command:AdapterCommand):Promise<AdapterResult> {
  const key=this.key(command.tenant,command.id),payload=JSON.stringify(command),old=this.outcomes.get(key);
  if(old){requireRule(old.payload===payload,'fixture_key_payload_conflict');return structuredClone(old.result);}
  if(command.kind==='RevokePolicy') {const result:AdapterResult={status:'confirmed',receipt:{barrier_id:command.payload.barrier_id,fixture:true}};this.outcomes.set(key,{payload,result});return result;}
  const pk=this.key(command.tenant,command.projectId);let project=structuredClone(this.projects.get(pk));
  if(command.kind==='CreateProject') {
   if(project)return {status:'conflict',reason:'project_already_exists'};
   requireRule(command.payload.user_choice==='new','user_project_choice_required');
   project={teamId:String(command.payload.team_id),revision:0,data:{name:String(command.payload.name??'Untitled'),lifecycle:'active',plan_digest:'plan-1',plan_revision:1,workitems:[],assets:[],risks:[],messages:[],acceptance:[]}};
  }
  if(!project)return {status:'rejected',reason:'project_not_found'};
  if(command.expectedRevision!==null&&command.expectedRevision!==project.revision)return {status:'conflict',reason:'pm_revision_conflict'};
  const p=command.payload,data=project.data;
  if(['RevisePlan','AssignWorkItem','RecordResult'].includes(command.kind)&&data.lifecycle!=='active')return {status:'rejected',reason:'project_not_active'};
  switch(command.kind) {
   case 'CreateProject':
    if(p.runtime)data.runtime=structuredClone(p.runtime) as NonNullable<ProjectProjection['runtime']>;
    if(typeof p.description==='string')data.description=p.description;
    if(p.workspace_mode==='sandbox_v1')data.workspace_mode='sandbox_v1';
    break;
   case 'Message':data.messages.push({actor:command.actor,text:String(p.text??'')});break;
   case 'RevisePlan':{
    requireRule(Array.isArray(p.workitems),'workitems_required');data.workitems=structuredClone(p.workitems) as ProjectProjection['workitems'];if(p.runtime)data.runtime=structuredClone(p.runtime) as NonNullable<ProjectProjection['runtime']>;
    if(typeof p.plan_confirmed_revision==='number')data.plan_confirmed_revision=p.plan_confirmed_revision;
    if(typeof p.plan_confirmed_digest==='string')data.plan_confirmed_digest=p.plan_confirmed_digest;
    if(p.delivery_report_page_id!==undefined)data.delivery_report_page_id=p.delivery_report_page_id as string|null;
    if(Array.isArray(p.team_broadcasts))data.team_broadcasts=structuredClone(p.team_broadcasts) as NonNullable<ProjectProjection['team_broadcasts']>;
    data.plan_revision++;
    data.plan_digest=`sha256:${createHash('sha256').update(JSON.stringify({workitems:data.workitems,plan_revision:data.plan_revision,...(data.runtime?{runtime:data.runtime}:{})})).digest('hex')}`;break;
   }
   case 'AssignWorkItem':{const w=data.workitems.find(w=>w.id===p.workitem_id);requireRule(w,'workitem_not_found');w.state='in_progress';break;}
   case 'RecordResult':{const w=data.workitems.find(w=>w.id===p.workitem_id);requireRule(w&&Array.isArray(p.evidence),'result_evidence_required');w.evidence=p.evidence as string[];w.state='awaiting_leader_review';if(p.leader_accepted===true){w.accepted=true;w.state='done';}break;}
   case 'RegisterAsset':{
    requireRule(p.verified===true&&typeof p.object_ref==='string','asset_unverified');const prior=data.assets.find(a=>a.id===p.asset_id&&a.version===p.version);
    if(prior)requireRule(prior.object_ref===p.object_ref&&prior.digest===p.digest,'asset_version_conflict');
    else data.assets.push({id:String(p.asset_id),name:String(p.name),version:String(p.version),validation:String(p.validation),object_ref:p.object_ref,digest:String(p.digest),byte_length:Number(p.byte_length),object_version:String(p.object_version),producer_attempt:p.producer_attempt as string|null});break;
   }
   case 'ReopenProject':requireRule(p.user_choice==='reopen'&&['accepted','archived'].includes(data.lifecycle),'explicit_reopen_required');data.lifecycle='active';data.acceptance.push({actor:command.actor,decision:'reopened',evidence:[]});break;
   case 'RequestApproval':{
    // C-UI approval request: the PM keeps the authoritative record of what was asked for and until when.
    const work=data.workitems.find(w=>w.id===p.workitem_id);requireRule(work,'workitem_not_found');
    requireRule(Array.isArray(p.actions)&&p.actions.length>0&&Array.isArray(p.targets)&&p.targets.length>0,'approval_scope_required');
    requireRule(Number.isSafeInteger(p.ttl_seconds)&&Number(p.ttl_seconds)>0,'approval_expiry_invalid');
    const request={id:`request:${command.id}`,project_id:command.projectId,workitem_id:String(p.workitem_id),plan_digest:String(data.plan_digest),actions:(p.actions as string[]).map(String),targets:(p.targets as string[]).map(String),expires_at:Date.now()+Number(p.ttl_seconds)*1000,reason:typeof p.reason==='string'?p.reason:null,state:'requested' as const};
    this.requests.set(this.key(command.tenant,request.id),structuredClone(request));break;
   }
   case 'RequestCancellation':data.lifecycle='cancelled';break;
   case 'AcceptProject':requireRule(data.workitems.filter(w=>!w.id.startsWith('__')&&w.state!=='cancelled'&&w.state!=='superseded').every(w=>w.accepted)&&Array.isArray(p.evidence),'acceptance_evidence_required');data.lifecycle='accepted';data.acceptance.push({actor:command.actor,decision:'accepted',evidence:p.evidence as string[]});break;
   case 'RejectProject':data.lifecycle='active';data.acceptance.push({actor:command.actor,decision:'rejected',evidence:[]});break;
   default:throw new DomainError('unsupported_fixture_command');
  }
  project.revision++;this.projects.set(pk,project);
  const result:AdapterResult={status:'confirmed',receipt:{fixture:true,command_id:command.id,source_revision:project.revision},projection:{projectId:command.projectId,teamId:project.teamId,sourceRevision:project.revision,data:structuredClone(data),nativeRef:{backend:'fixture',workspace:command.tenant,type:'project',id:command.projectId}}};
  this.outcomes.set(key,{payload,result:structuredClone(result)});return result;
 }
 async reconcile(command:AdapterCommand):Promise<AdapterResult|{status:'not_found'}> {return structuredClone(this.outcomes.get(this.key(command.tenant,command.id))?.result??{status:'not_found'});}
 async setPolicy(input:{tenant:string;scope:string;mode:PermissionMode|null;expectedVersion:number;actor:string;requestKey:string}):Promise<{mode:PermissionMode|null;version:number;receipt:string}> {
  const k=this.key(input.tenant,input.scope),key=this.key(input.tenant,input.requestKey),request=JSON.stringify(input),old=this.policyKeys.get(key);if(old){requireRule(old.request===request,'policy_idempotency_conflict');return old.result;}
  const prior=this.policies.get(k);requireRule((prior?.version??input.expectedVersion)===input.expectedVersion,'policy_revision_conflict');const result={mode:input.mode,version:input.expectedVersion+1,receipt:input.requestKey};this.policies.set(k,result);this.policyKeys.set(key,{request,result});return result;
 }
 async recordApproval(input:{tenant:string;projectId:string;approval:Approval;actor:string;requestKey:string}):Promise<{approval:Approval;receipt:string}> {const k=this.key(input.tenant,input.approval.id),old=this.approvals.get(k);requireRule(!old||JSON.stringify(old)===JSON.stringify(input.approval),'approval_idempotency_conflict');this.approvals.set(k,structuredClone(input.approval));return {approval:structuredClone(input.approval),receipt:input.requestKey};}
}
export class ToolFixture implements ToolAdapter {
 readonly profile={...FIXTURE_PROFILE}; readonly results=new Map<string,AdapterResult>(); readonly requests=new Map<string,string>(); readonly calls:{effectId:string;action:string;target:string}[]=[];
 async execute(input:{tenant:string;projectId:string;effectId:string;action:string;target:string;payload:Record<string,unknown>}):Promise<AdapterResult> {
  const key=JSON.stringify([input.tenant,input.effectId]);const old=this.results.get(key);const semantic=digest({projectId:input.projectId,action:input.action,target:input.target,payload:input.payload});if(old){requireRule(this.requests.get(key)===semantic,'tool_key_payload_conflict');return structuredClone(old);}this.requests.set(key,semantic);
  this.calls.push(input);const result:AdapterResult={status:'confirmed',receipt:{fixture:true,effect_id:input.effectId,artifact:`fixture:${input.effectId}`}};this.results.set(key,result);return structuredClone(result);
 }
 async reconcile(input:{tenant:string;effectId:string}):Promise<AdapterResult|{status:'not_found'}> {return structuredClone(this.results.get(JSON.stringify([input.tenant,input.effectId]))??{status:'not_found'});}
}
