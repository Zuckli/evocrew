import type { ProjectProjection, WorkItemProjection } from '@harness/contracts';
export interface ProjectSummary {id:string;team_id:string;data:ProjectProjection;source_revision:number;observed_at:string;stale_reason:string|null}
export interface Team {id:string;name:string;leader_id:string}
export interface Member {id:string;role:string;team_id:string;parent_member_id:string|null;memory_head:string|null;lifecycle:string}
export interface Binding {id:string;member_id:string;workitem_id:string;generation:number;state:string}
export interface Attempt {id:string;binding_id:string;phase:string;epoch:number;writable:boolean;snapshot_ref:{key:string;generation:number}|null;recovery_cursor:{evidence?:string[]}}
export interface Policy {scope:string;mode:'request_approval'|'full_access'|null;version:number;epoch:number;barrier:boolean;confirmed:boolean;fresh:boolean}
export interface Snapshot {
 project:ProjectSummary;members:Member[];bindings:Binding[];attempts:Attempt[];approvals:{id:string;plan_digest:string;decision:string;expires_at:string;data:{actions:string[];targets:string[]}}[];
 jobs:{id:string;external_job_id:string;workitem_id:string;observed_state:string;desired_state:string;observed_at:string;reconciliation_state:string;lease_ref:string;data?:{lease_state?:string}}[];policies:Policy[];commands:{id:string;kind:string;status:string;receipt:unknown;unknown_reason:string|null}[];barriers:{id:string;state:string;epoch:number}[];plane_view?:{status:string;retry_cursor:string|null;reason:string|null;plane_project_id:string|null}|null;snapshot_at:string;source_observed_at:string;stale_reason:string|null;
}
export interface Accepted {command_id:string;status:string;status_url:string;events_url:string}
export interface SideReply {read_only:true;answer:string;snapshot_at:string;source_observed_at:string;stale_reason:string|null}
export interface FeedEvent {id:string;kind:string;data:unknown}
export interface Capabilities {fixture:boolean;pm:{backend:string;fixture:boolean;unknownCapabilities:string[]};tools:{backend:string};job:{adapter:string;runner:string|null;dry_run:boolean;backend:string};inference:{engine:'fixture'|'pi'|'unknown';model:{provider:string;id:string}|null}}
export class ApiError extends Error {constructor(readonly status:number,readonly body:{error?:string}){super(body.error??`HTTP ${status}`);}}
export interface PendingRequest {signature:string;path:string;body:unknown;key:string}
export class ApiClient {
 private readonly pending=new Set<AbortController>();private readonly uncertain=new Map<string,PendingRequest>();private storageKey:string|null=null;
 get pendingRequests():PendingRequest[]{return [...this.uncertain.values()];}
 private savePending():void {if(this.storageKey)try{sessionStorage.setItem(this.storageKey,JSON.stringify([...this.uncertain.values()]));}catch{}}
 private loadPending(tenant:string,actor:string):void {this.storageKey=`harness-pending:${tenant}:${actor}`;try{const records=JSON.parse(sessionStorage.getItem(this.storageKey)??'[]') as PendingRequest[];for(const record of records.slice(0,20))if(typeof record.signature==='string'&&typeof record.key==='string'&&record.path.startsWith('/v1/'))this.uncertain.set(record.signature,record);}catch{} }
 retryPending(record:PendingRequest){return this.request<Accepted>('POST',record.path,record.body,record.key);}
 constructor(readonly token:string,readonly baseUrl=''){}
 cancelPending():void {for(const controller of this.pending)controller.abort();this.pending.clear();}
 async request<T>(method:'GET'|'POST',path:string,body?:unknown,key?:string):Promise<T> {
  const signature=JSON.stringify([path,body]);let requestKey=key;
  if(method==='POST') {
   const old=this.uncertain.get(signature);
   if(!key&&[...this.uncertain.values()].some(p=>p.path===path&&p.signature!==signature))throw new Error('此入口有受理结果未确认的请求，请先沿用原标识重试。');
   if(!old&&this.uncertain.size>=20)throw new Error('未确认请求过多，请先处理已有请求。');
   requestKey=key??old?.key??crypto.randomUUID();this.uncertain.set(signature,{signature,path,body:structuredClone(body),key:requestKey});this.savePending();
  }
  const controller=new AbortController();this.pending.add(controller);const timer=setTimeout(()=>controller.abort(),15000);
  try {const response=await fetch(this.baseUrl+path,{method,headers:{authorization:`Bearer ${this.token}`,...(body===undefined?{}:{'content-type':'application/json','idempotency-key':requestKey!})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:controller.signal});
  const data=await response.json();if(method==='POST'&&response.status<500){this.uncertain.delete(signature);this.savePending();}if(!response.ok)throw new ApiError(response.status,data);return data as T;}finally{clearTimeout(timer);this.pending.delete(controller);}
 }
 projects(){return this.request<ProjectSummary[]>('GET','/v1/projects');}
 teams(){return this.request<Team[]>('GET','/v1/teams');}
 async me(){const me=await this.request<{actor_id:string;tenant_id:string;can_approve:boolean}>('GET','/v1/me');this.loadPending(me.tenant_id,me.actor_id);return me;}
 capabilities(){return this.request<Capabilities>('GET','/v1/capabilities');}
 snapshot(id:string){return this.request<Snapshot>('GET',`/v1/projects/${encodeURIComponent(id)}`);}
 submit(id:string,kind:string,payload:Record<string,unknown>,revision?:number){return this.request<Accepted>('POST',`/v1/projects/${encodeURIComponent(id)}/commands`,{kind,payload,...(revision===undefined?{}:{expected_revision:revision})});}
 sideChat(id:string,question:string){return this.request<SideReply>('POST',`/v1/projects/${encodeURIComponent(id)}/side-chat`,{question});}
 async stream(id:string,cursor:string,signal:AbortSignal,receive:(event:FeedEvent)=>void):Promise<string> {
  const response=await fetch(`${this.baseUrl}/v1/projects/${encodeURIComponent(id)}/events`,{headers:{authorization:`Bearer ${this.token}`,'Last-Event-ID':cursor},signal});
  if(!response.ok)throw new ApiError(response.status,await response.json());const reader=response.body!.getReader(),decoder=new TextDecoder();let buffer='';
  try {while(!signal.aborted){const chunk=await reader.read();if(chunk.done)break;buffer+=decoder.decode(chunk.value,{stream:true});let boundary:number;while((boundary=buffer.indexOf('\n\n'))>=0){const block=buffer.slice(0,boundary);buffer=buffer.slice(boundary+2);const lines=block.split('\n'),eventId=lines.find(l=>l.startsWith('id: '))?.slice(4),kind=lines.find(l=>l.startsWith('event: '))?.slice(7),data=lines.find(l=>l.startsWith('data: '))?.slice(6);if(eventId&&kind&&data){cursor=eventId;receive({id:eventId,kind,data:JSON.parse(data)});}}}}finally {await reader.cancel().catch(()=>{});}return cursor;
 }
}
export const labels:Record<string,string>={active:'进行中',accepted:'已验收',cancelled:'已取消',paused:'已暂停',ready:'可执行',in_progress:'执行中',awaiting_leader_review:'待结果审查',done:'已接受',blocked:'已阻塞',failed:'失败',reserved:'已预留',quiescing:'清理中',released:'已释放',created:'待领取',running:'运行中',succeeded:'已结算',unknown:'结果未知',outcome_unknown:'结果未知',awaiting_pm:'等待项目系统',awaiting_approval:'等待审批',confirmed:'已确认',rejected:'已拒绝',conflict:'版本冲突',request_approval:'请求审批',full_access:'完全访问',member:'执行成员',leader:'固定 Leader',revocation_pending:'撤销待同步'};
export const label=(value:string)=>labels[value]??value;
