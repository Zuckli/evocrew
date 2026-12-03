import { requireRule } from '@harness/domain';
import type { Approval, PermissionMode } from '@harness/domain';
import type { AdapterCommand, AdapterResult, CapabilityProfile, PmAdapter, ProjectionReceipt } from './ports.js';
export interface PlaneResponse {status:number;headers:Record<string,string>;body:unknown}
export interface PlaneRequest {method:'GET'|'POST'|'PATCH';path:string;headers:Record<string,string>;body?:unknown}
export interface PlaneTransport {request(input:PlaneRequest):Promise<PlaneResponse>}
/** Deployment-specific binding. Protected plan/policy/asset APIs are NOT assumed to exist in stock Plane CE. */
export interface PlaneContract {
 command(command:AdapterCommand):{method:'POST'|'PATCH';path:string;body:unknown};
 project(tenant:string,projectId:string):string;
 requestKey(tenant:string,id:string):string;
 policy(tenant:string,scope:string):string;
 approval(tenant:string,projectId:string):string;
 projection(body:unknown):ProjectionReceipt;
 receipt(body:unknown):Record<string,unknown>;
}
export class PlaneAdapter implements PmAdapter {
 readonly profile:CapabilityProfile;
 constructor(readonly transport:PlaneTransport,readonly contract:PlaneContract|null=null,verified?:CapabilityProfile){this.profile=verified?structuredClone(verified):{backend:'plane',version:'unverified',fixture:false,conditionalWrites:false,protectedPolicy:false,idempotency:{atomic:false,scope:'unknown',retentionMs:0,parameterConflict:false},evidenceDate:'unverified',unknownCapabilities:['project_lifecycle','conditional_writes','protected_policy','external_request_lookup','assets','webhook_replay']};}
 private unavailable(capability:string):void {this.profile.unavailableCapabilities??=[];if(!this.profile.unavailableCapabilities.includes(capability))this.profile.unavailableCapabilities.push(capability);this.profile.unknownCapabilities=this.profile.unknownCapabilities.filter(item=>item!==capability);if(capability==='protected_policy')this.profile.protectedPolicy=false;if(capability==='conditional_writes')this.profile.conditionalWrites=false;}
 async probe(capability:string,path:string):Promise<'available'|'unknown'|'denied'|'capability_unavailable'>{
  const r=await this.transport.request({method:'GET',path,headers:{}});
  if(r.status===404){this.unavailable(capability);return 'capability_unavailable';}
  if(r.status===401||r.status===403)return 'denied';
  // A successful GET establishes only endpoint reachability, not CAS, policy protection or idempotency guarantees.
  return r.status>=200&&r.status<300?'available':'unknown';
 }
 private executable():PlaneContract {requireRule(this.contract&&this.profile.conditionalWrites&&this.profile.protectedPolicy&&this.profile.idempotency.atomic&&this.profile.idempotency.parameterConflict&&this.profile.idempotency.retentionMs>0&&this.profile.evidenceDate!=='unverified','plane_capability_unverified');return this.contract;}
 async execute(command:AdapterCommand):Promise<AdapterResult> {
  if(!this.contract||!this.profile.conditionalWrites||!this.profile.protectedPolicy)return {status:'rejected',reason:'plane_capability_unverified'};
  const mapping=this.executable(),request=mapping.command(command);
  if(request.method==='PATCH'&&command.expectedRevision===null)return {status:'rejected',reason:'expected_revision_required'};
  try {
   const response=await this.transport.request({...request,headers:{'Idempotency-Key':command.id,...(command.expectedRevision===null?{}:{'If-Match':String(command.expectedRevision)})}});
   if(response.status===404){this.unavailable('command_endpoint');return {status:'capability_unavailable',reason:'capability_unavailable'};}
   if(response.status===409||response.status===412)return {status:'conflict',reason:'plane_revision_conflict'};
   if([400,401,403,422].includes(response.status))return {status:'rejected',reason:`plane_rejected_${response.status}`};
   if(response.status!==200&&response.status!==201)return {status:'outcome_unknown',reason:'plane_acceptance_or_transport_uncertain'};
   return {status:'confirmed',receipt:mapping.receipt(response.body),projection:mapping.projection(response.body)};
  }catch{return {status:'outcome_unknown',reason:'plane_transport_uncertain'};}
 }
 async readProject(tenant:string,projectId:string):Promise<ProjectionReceipt|null>{if(!this.contract)return null;const r=await this.transport.request({method:'GET',path:this.contract.project(tenant,projectId),headers:{}});if(r.status===404){this.unavailable('project_read');return null;}requireRule(r.status===200,'plane_read_unavailable');return this.contract.projection(r.body);}
 async reconcile(command:AdapterCommand):Promise<AdapterResult|{status:'not_found'}>{
  if(!this.contract)return {status:'outcome_unknown',reason:'plane_lookup_unverified'};
  try{const r=await this.transport.request({method:'GET',path:this.contract.requestKey(command.tenant,command.id),headers:{}});if(r.status===404){this.unavailable('external_request_lookup');return {status:'capability_unavailable',reason:'capability_unavailable'};}if(r.status!==200)return {status:'outcome_unknown',reason:'plane_lookup_unavailable'};
   if(Array.isArray(r.body)){if(r.body.length===0)return {status:'not_found'};if(r.body.length!==1)return {status:'outcome_unknown',reason:'plane_multiple_request_matches'};return {status:'confirmed',receipt:this.contract.receipt(r.body[0]),projection:this.contract.projection(r.body[0])};}
   return {status:'confirmed',receipt:this.contract.receipt(r.body),projection:this.contract.projection(r.body)};
  }catch{return {status:'outcome_unknown',reason:'plane_lookup_uncertain'};}
 }
 async readPolicy(tenant:string,scope:string):Promise<{mode:PermissionMode|null;version:number}|null>{
  if(!this.contract||!this.profile.protectedPolicy)return null;
  const r=await this.transport.request({method:'GET',path:this.contract.policy(tenant,scope),headers:{}});if(r.status===404){this.unavailable('protected_policy');return null;}requireRule(r.status===200,'plane_policy_unavailable');const body=r.body as {mode:PermissionMode|null;version:number};requireRule([null,'request_approval','full_access'].includes(body.mode)&&Number.isSafeInteger(body.version),'plane_policy_invalid');return body;
 }
 async setPolicy(input:{tenant:string;scope:string;mode:PermissionMode|null;expectedVersion:number;actor:string;requestKey:string}):Promise<{mode:PermissionMode|null;version:number;receipt:string}>{
  const contract=this.executable();const r=await this.transport.request({method:'PATCH',path:contract.policy(input.tenant,input.scope),headers:{'If-Match':String(input.expectedVersion),'Idempotency-Key':input.requestKey},body:input});requireRule(r.status===200,'plane_policy_write_unconfirmed');const observed=await this.readPolicy(input.tenant,input.scope);requireRule(observed&&observed.mode===input.mode&&observed.version>input.expectedVersion,'plane_policy_receipt_unconfirmed');return {...observed,receipt:input.requestKey};
 }
 async recordApproval(input:{tenant:string;projectId:string;approval:Approval;actor:string;requestKey:string}):Promise<{approval:Approval;receipt:string}>{const contract=this.executable(),r=await this.transport.request({method:'POST',path:contract.approval(input.tenant,input.projectId),headers:{'Idempotency-Key':input.requestKey},body:input});requireRule(r.status===200||r.status===201,'plane_approval_write_unconfirmed');const body=r.body as {approval:Approval};requireRule(body.approval?.id===input.approval.id,'plane_approval_receipt_invalid');return {approval:body.approval,receipt:input.requestKey};}
}
