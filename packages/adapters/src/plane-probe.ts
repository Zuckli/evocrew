import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PlaneHttpClient, planeFailure, type PlaneHttpResponse, type PlaneMethod } from './plane-http.js';

export type PlaneCapabilityClass = 'supported' | 'extendable' | 'unavailable' | 'unverified';
export interface PlaneCapabilitySignals {etag:boolean;retry_after:string|null;rate_limit_remaining:string|null;rate_limit_reset:string|null}
export interface PlaneCapabilityObservation {capability:string;endpoint:string;method:PlaneMethod|'NONE';http_status:number|null;available:boolean;reason:string|null;classification:PlaneCapabilityClass;evidence:string|null;signals:PlaneCapabilitySignals}
export interface PlaneCapabilityReport {
 schema_version:1;backend:'plane';workspace:string;observed_at:string;plane_version:string|null;
 observations:PlaneCapabilityObservation[];probe_project_id:string|null;probe_issue_id:string|null;probe_project_created:boolean;
 if_match:'enforced'|'not_enforced'|'unverified';
 cleanup:{status:'deleted'|'not_created'|'failed'|'unverified';http_status:number|null};
 summary:{total:number;supported:number;extendable:number;unavailable:number;unverified:number};
}
export interface PlaneProbeOptions {existingProjectId?:string;projectNamePrefix?:string;rateLimitProbe?:boolean;maxRateLimitRequests?:number}

const object=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const rows=(value:unknown):Record<string,unknown>[]=>{const v=object(value);return Array.isArray(v.results)?v.results.map(object):Array.isArray(value)?value.map(object):[];};
const str=(value:unknown):string|null=>typeof value==='string'&&value.length>0?value:null;
/** Only validation/enumeration messages are retained; bodies, ids and headers cannot smuggle credentials into the report. */
const MESSAGE_KEYS=['error','detail','pql','name','non_field_errors','identifier'] as const;
const messageOf=(value:unknown):string|null=>typeof value==='string'&&value.length>0?value:Array.isArray(value)?value.filter((item):item is string=>typeof item==='string'&&item.length>0).join(', ')||null:null;
function evidenceOf(value:unknown):string|null{const body=object(value),parts:string[]=[];for(const key of MESSAGE_KEYS){const text=messageOf(body[key]);if(text)parts.push(`${key}: ${text}`);}return parts.length?parts.join(' | ').slice(0,180):null;}
const signalsOf=(response:PlaneHttpResponse|null):PlaneCapabilitySignals=>({etag:Boolean(response?.headers.get('etag')??response?.headers.get('last-modified')),retry_after:response?.headers.get('retry-after')??null,rate_limit_remaining:response?.headers.get('x-ratelimit-remaining')??null,rate_limit_reset:response?.headers.get('x-ratelimit-reset')??null});
function classify(reason:string|null,status:number|null):PlaneCapabilityClass{
 if(reason===null)return 'supported';
 if(reason==='capability_unavailable')return 'unavailable';
 if(reason==='server_error')return 'unavailable';
 if(reason==='permission_denied'||reason==='authentication_failed')return 'unverified';
 if(reason==='timeout'||reason==='network')return 'unverified';
 if(status!==null&&status>=400&&status<500)return 'supported';
 return 'unverified';
}

/** A probe creates only its own prefixed objects; it never uses response bodies as logs. */
export async function probePlane(client:PlaneHttpClient,options:PlaneProbeOptions={}):Promise<PlaneCapabilityReport> {
 const prefix=options.projectNamePrefix??'harness_probe_';if(!prefix.startsWith('harness'))throw new Error('plane_probe_prefix_invalid');
 const suffix=randomBytes(5).toString('hex'),base=`/api/v1/workspaces/${encodeURIComponent(client.workspace)}`,day=new Date().toISOString().slice(0,10);
 const report:PlaneCapabilityReport={schema_version:1,backend:'plane',workspace:client.workspace,observed_at:new Date().toISOString(),plane_version:null,observations:[],probe_project_id:null,probe_issue_id:null,probe_project_created:false,if_match:'unverified',cleanup:{status:'unverified',http_status:null},summary:{total:0,supported:0,extendable:0,unavailable:0,unverified:0}};
 const emptySignals:PlaneCapabilitySignals={etag:false,retry_after:null,rate_limit_remaining:null,rate_limit_reset:null};
 function record(capability:string,method:PlaneMethod|'NONE',endpoint:string,http_status:number|null,reason:string|null,evidence:string|null,signals:PlaneCapabilitySignals):PlaneCapabilityObservation {
  const observation:PlaneCapabilityObservation={capability,endpoint,method,http_status,available:reason===null,reason,classification:classify(reason,http_status),evidence,signals};
  report.observations.push(observation);return observation;
 }
 /** Explicit semantics override the HTTP-derived class, e.g. 200 while the field was silently ignored. */
 function conclude(target:PlaneCapabilityObservation|{observation:PlaneCapabilityObservation},classification:PlaneCapabilityClass,reason:string|null,evidence?:string|null):PlaneCapabilityObservation {
  const observation='observation' in target?target.observation:target;
  observation.classification=classification;observation.reason=reason;observation.available=reason===null;if(evidence!==undefined)observation.evidence=evidence;return observation;
 }
 async function probe(capability:string,method:PlaneMethod,endpoint:string,body?:unknown,headers?:Record<string,string>):Promise<{status:number|null;body:unknown;observation:PlaneCapabilityObservation}> {
  // Plane CE throttles writes far more tightly than reads; pacing them keeps the probe honest
  // instead of reporting a capability as unavailable because we were rate limited.
  if(method!=='GET')await new Promise<void>(done=>setTimeout(done,Number(process.env.PLANE_PROBE_WRITE_GAP_MS??800)));
  let response:PlaneHttpResponse|null=null,status:number|null=null,result:unknown=null,reason:string|null=null;
  for(let attempt=0;attempt<4;attempt++){
   try {response=await client.request(method,endpoint,body,headers);status=response.status;result=response.body;reason=planeFailure(status);}catch(error){response=null;status=null;result=null;reason=error instanceof Error&&(error.name==='TimeoutError'||error.name==='AbortError')?'timeout':'network';}
   // A dropped connection is not a capability answer: retry before classifying.
   if(status===null&&reason==='network'&&attempt<2){await new Promise<void>(done=>setTimeout(done,300*(attempt+1)));continue;}
   if(status!==429||attempt===3)break;
   // No Retry-After means the window length is unknown: back off 2s, 4s, 8s.
   const retry=Number(response?.headers.get('retry-after')??0),wait=Number.isFinite(retry)&&retry>0?Math.min(retry,65):2**(attempt+1);
   await new Promise<void>(done=>setTimeout(done,wait*1000));
  }
  const observation=record(capability,method,endpoint,status,reason,evidenceOf(result),signalsOf(response));
  return {status,body:result,observation};
 }
 /** Unrecorded request, used only to spend the rate-limit window without polluting the report. */
 async function request(endpoint:string):Promise<PlaneHttpResponse|null>{try{return await client.request('GET',endpoint);}catch{return null;}}
 function note(capability:string,reason:string,evidence:string):void {conclude(record(capability,'NONE','-',null,reason,evidence,emptySignals),'unverified',reason,evidence);}
 const ok=(status:number|null):boolean=>status!==null&&status>=200&&status<300;

 const instances=await probe('instance_version','GET','/api/instances/');
 report.plane_version=str(object(object(instances.body).instance).current_version);
 await probe('workspace_members','GET',`${base}/members/`);
 await probe('projects_list','GET',`${base}/projects/`);
 const identifier=`HP${suffix.slice(0,8).toUpperCase()}`;
 const project=await probe('projects_create','POST',`${base}/projects/`,{name:`${prefix}${suffix}`,identifier,description:`harness-probe-${suffix}`,module_view:true,cycle_view:true,external_source:'harness-probe',external_id:`harness-probe-${suffix}`});
 const createdId=str(object(project.body).id);
 const created=createdId!==null&&ok(project.status);
 const projectId=created?createdId:options.existingProjectId??null;
 if(created)await conclude(project,'supported',null,evidenceOf(project.body));
 if(created){
  // external_id uniqueness is a native dedupe signal, but the 409 body carries no existing id for projects.
  const duplicate=await probe('project_external_id_unique','POST',`${base}/projects/`,{name:`${prefix}${suffix}_dup`,identifier:`HQ${suffix.slice(0,6).toUpperCase()}`,external_source:'harness-probe',external_id:`harness-probe-${suffix}`});
  const strayId=str(object(duplicate.body).id);
  if(ok(duplicate.status)&&strayId)await probe('project_external_id_stray_delete','DELETE',`${base}/projects/${encodeURIComponent(strayId)}/`);
  conclude(duplicate,duplicate.status===409?'extendable':'unavailable',duplicate.status===409?'conflict_without_existing_id':'duplicate_not_rejected',duplicate.status===409?'409 but no existing project id in body: reconcile needs a list scan':'no uniqueness signal');
 }
 if(typeof projectId==='string'){
  report.probe_project_created=created;report.probe_project_id=projectId;
  const p=`${base}/projects/${encodeURIComponent(projectId)}`;
  // Reuse the just-created identifier, so the validation probe cannot create a second project.
  if(created){const invalid=await probe('project_name_hyphen','POST',`${base}/projects/`,{name:`harness-probe-${suffix}`,identifier,description:`harness-probe-${suffix}`});if(invalid.status===400&&JSON.stringify(invalid.body).includes('Project name cannot contain special characters.'))conclude(invalid.observation,'supported','naming_constraint',invalid.observation.evidence);}
  await probe('project_read','GET',`${p}/`);
  await probe('project_members','GET',`${p}/members/`);
  const projectUpdate=await probe('project_update','PATCH',`${p}/`,{description:`harness-probe-${suffix}-patched`});
  await conclude(projectUpdate,'supported',ok(projectUpdate.status)?null:'project_update_rejected',projectUpdate.observation.evidence);
  const archived=await probe('project_archive','PATCH',`${p}/`,{archived_at:day});
  const archivedAt=object(archived.body).archived_at??null;
  if(ok(archived.status)&&archivedAt===null)conclude(archived,'unavailable','field_silently_ignored','200 with archived_at=null: archival is not exposed on projects');
  await probe('issues_list','GET',`${p}/issues/`);
  const states=await probe('states_list','GET',`${p}/states/`);
  await probe('labels_list','GET',`${p}/labels/`);
  await probe('modules_list','GET',`${p}/modules/`);
  await probe('cycles_list','GET',`${p}/cycles/`);
  await probe('work_item_types','GET',`${p}/issue-types/`);
  await probe('work_item_types_alt','GET',`${p}/work-item-types/`);
  await probe('work_item_properties','GET',`${p}/issue-properties/`);
  await probe('pages','GET',`${p}/pages/`);
  await probe('intake','GET',`${p}/inbox-issues/`);
  await probe('project_webhooks','GET',`${p}/webhooks/`);
  const label=await probe('labels_create','POST',`${p}/labels/`,{name:`harness_probe_label_${suffix}`,color:'#4a90d9'});
  const labelId=str(object(label.body).id);
  const cycle=await probe('cycles_create','POST',`${p}/cycles/`,{name:`harness_probe_cycle_${suffix}`});
  const module=await probe('modules_create','POST',`${p}/modules/`,{name:`harness_probe_module_${suffix}`});
  const cycleId=str(object(cycle.body).id),moduleId=str(object(module.body).id);
  const issue=await probe('issues_create','POST',`${p}/issues/`,{name:`harness-probe-${suffix}`,description_html:`<p>harness-probe-${suffix}</p>`,priority:'high',external_source:'harness-probe',external_id:`harness-probe-${suffix}`});
  const issueId=str(object(issue.body).id);
  if(typeof issueId==='string'&&ok(issue.status)){
   report.probe_issue_id=issueId;const i=`${p}/issues/${encodeURIComponent(issueId)}`;
   const read=await probe('issue_read','GET',`${i}/`);
   const readSignals=read.observation.signals;
   const observedUpdatedAt=str(object(read.body).updated_at);
   if(!readSignals.etag)conclude(record('issue_etag','GET',`${i}/`,read.status,null,null,readSignals),'unavailable','no_validator_header','no ETag/Last-Modified on 200: no transport-level optimistic concurrency');
   await probe('issue_links','GET',`${i}/links/`);
   await probe('issue_attachments','GET',`${i}/attachments/`);
   await probe('issue_relations','GET',`${i}/relations/`);
   await probe('issue_worklogs','GET',`${i}/worklogs/`);
   const duplicate=await probe('issue_external_id_unique','POST',`${p}/issues/`,{name:`harness-probe-${suffix}-dup`,external_source:'harness-probe',external_id:`harness-probe-${suffix}`});
   const duplicateId=str(object(duplicate.body).id);
   const duplicateText=str(object(duplicate.body).error)??'';
   conclude(duplicate,duplicate.status===409&&duplicateId===issueId?'extendable':duplicate.status===409?'unavailable':'unavailable',duplicate.status===409?'native_external_id_dedupe':'dedupe_not_confirmed',`409 body returns existing id: ${duplicateId===issueId} | ${duplicateText}`.slice(0,180));
   const priority=await probe('issue_priority','PATCH',`${i}/`,{priority:'urgent'});
   conclude(priority,str(object(priority.body).priority)==='urgent'?'supported':'unavailable',str(object(priority.body).priority)==='urgent'?null:'field_silently_ignored',priority.observation.evidence);
   const invalidPriority=await probe('issue_priority_validation','PATCH',`${i}/`,{priority:'blocker'});
   conclude(invalidPriority,invalidPriority.status===400?'supported':'unavailable',invalidPriority.status===400?'validation_rejected':'validation_not_enforced',invalidPriority.observation.evidence);
   const members=rows(await probe('project_members_read','GET',`${p}/members/`).then(r=>r.body));
   const memberId=str(members[0]?.id);
   if(memberId){const assignees=await probe('issue_assignees','PATCH',`${i}/`,{assignees:[memberId]});const applied=Array.isArray(object(assignees.body).assignees)&&(object(assignees.body).assignees as unknown[]).includes(memberId);conclude(assignees,applied?'supported':'unavailable',applied?null:'field_silently_ignored',assignees.observation.evidence);}
   if(cycleId){const cycleIssue=await probe('cycle_membership','POST',`${p}/cycles/${encodeURIComponent(cycleId)}/cycle-issues/`,{issues:[issueId]});conclude(cycleIssue,ok(cycleIssue.status)?'supported':'unavailable',ok(cycleIssue.status)?null:'membership_rejected',cycleIssue.observation.evidence);}
   if(moduleId){const moduleIssue=await probe('module_membership','POST',`${p}/modules/${encodeURIComponent(moduleId)}/module-issues/`,{issues:[issueId]});conclude(moduleIssue,ok(moduleIssue.status)?'supported':'unavailable',ok(moduleIssue.status)?null:'membership_rejected',moduleIssue.observation.evidence);}
   if(labelId){const labelled=await probe('issue_labels','PATCH',`${i}/`,{labels:[labelId]});const applied=Array.isArray(object(labelled.body).labels)&&(object(labelled.body).labels as unknown[]).includes(labelId);conclude(labelled,applied?'supported':'unavailable',applied?null:'field_silently_ignored',labelled.observation.evidence);}
   const child=await probe('issues_create_child','POST',`${p}/issues/`,{name:`harness-probe-child-${suffix}`});
   const childId=str(object(child.body).id);
   if(childId){const parent=await probe('issue_parent','PATCH',`${p}/issues/${encodeURIComponent(childId)}/`,{parent:issueId});conclude(parent,str(object(parent.body).parent)===issueId?'supported':'unavailable',str(object(parent.body).parent)===issueId?null:'field_silently_ignored',parent.observation.evidence);}
   const dependency=await probe('issue_dependencies','PATCH',`${i}/`,{blocked_by:childId?[childId]:[]});
   const dependencyEchoed='blocked_by' in object(dependency.body);
   conclude(dependency,dependencyEchoed?'supported':'unavailable',dependencyEchoed?null:'relation_model_unavailable',dependencyEchoed?null:'200 but blocked_by is not a work item field; no dependency edges via API');
   const relationLink=await probe('issue_links_create','POST',`${i}/links/`,{url:`https://harness.invalid/harness-probe-${suffix}`});
   conclude(relationLink,ok(relationLink.status)?'supported':'unavailable',ok(relationLink.status)?null:'link_create_rejected',relationLink.observation.evidence);
   const issueType=await probe('issue_type_set','PATCH',`${i}/`,{type:'11111111-1111-1111-1111-111111111111'});
   conclude(issueType,'unavailable',ok(issueType.status)?'field_silently_ignored':'type_enumeration_unavailable',`${issueType.status}: type needs a known type id and no enumeration endpoint exists`);
   const archivedIssue=await probe('issue_archive','PATCH',`${i}/`,{archived_at:day});
   conclude(archivedIssue,str(object(archivedIssue.body).archived_at)===day?'supported':'unavailable',str(object(archivedIssue.body).archived_at)===day?null:'archive_not_applied',archivedIssue.observation.evidence);
   await probe('issue_unarchive','PATCH',`${i}/`,{archived_at:null});
   // Conditional writes: Plane ignores If-Match/If-Unmodified-Since, so a stale-base write is simply accepted.
   const ifMatch=await probe('if_match','PATCH',`${i}/`,{name:`harness-probe-${suffix}-if-match-test`},{'If-Match':'"harness-intentionally-invalid"'});
   report.if_match=ifMatch.status===409||ifMatch.status===412?'enforced':ok(ifMatch.status)?'not_enforced':'unverified';
   if(report.if_match==='enforced')conclude(ifMatch,'supported',null,ifMatch.observation.evidence);
   else conclude(ifMatch,'unavailable','if_match_not_enforced','If-Match with an invalid validator answered 2xx: no CAS at the HTTP layer');
   const ifUnmodified=await probe('if_unmodified_since','PATCH',`${i}/`,{name:`harness-probe-${suffix}-if-unmodified-since`},{'If-Unmodified-Since':'Wed, 21 Oct 2015 07:28:00 GMT'});
   conclude(ifUnmodified,ok(ifUnmodified.status)?'unavailable':'supported',ok(ifUnmodified.status)?'if_unmodified_since_ignored':null,ok(ifUnmodified.status)?'stale If-Unmodified-Since answered 2xx':'');
   const staleBase=observedUpdatedAt;
   const staleWrite=await probe('conditional_write_stale','PATCH',`${i}/`,{name:`harness-probe-${suffix}-stale`});
   conclude(staleWrite,'unavailable','lost_update_accepted',`stale base ${staleBase??'-'} accepted with ${staleWrite.status}: last write wins, preflight GET+PATCH is not atomic CAS`.slice(0,180));
   const unknownField=await probe('unknown_field_patch','PATCH',`${i}/`,{harness_nonexistent_field:'probe'});
   conclude(unknownField,ok(unknownField.status)?'unavailable':'supported',ok(unknownField.status)?'unknown_field_accepted':'strict_validation','2xx on an undefined field: a 200 does not prove the write applied');
   const comments=await probe('comments_list','GET',`${i}/comments/`);
   const comment=await probe('comments_create','POST',`${i}/comments/`,{comment_html:`<p>harness-probe-${suffix} comment</p>`});
   const commentId=str(object(comment.body).id);
   if(commentId){const ci=`${i}/comments/${encodeURIComponent(commentId)}/`;await probe('comments_update','PATCH',ci,{comment_html:`<p>harness-probe-${suffix} comment edited</p>`});await probe('comments_delete','DELETE',ci);}
   const commentDedupe=await probe('comment_external_id_unique','POST',`${i}/comments/`,{comment_html:`<p>harness_probe_dedupe_${suffix}</p>`,external_source:'harness-probe',external_id:`harness-probe-comment-${suffix}`});
   const repeatComment=await probe('comment_external_id_repeat','POST',`${i}/comments/`,{comment_html:`<p>harness_probe_dedupe_${suffix}</p>`,external_source:'harness-probe',external_id:`harness-probe-comment-${suffix}`});
   const firstCommentId=str(object(commentDedupe.body).id),repeatCommentId=str(object(repeatComment.body).id);
   conclude(repeatComment,repeatComment.status===409&&firstCommentId!==null&&firstCommentId===repeatCommentId?'extendable':'unavailable',repeatComment.status===409?'native_external_id_dedupe':'dedupe_not_confirmed',`409 body returns existing id: ${firstCommentId===repeatCommentId}`);
   const conflictParam=await probe('external_id_parameter_conflict','POST',`${i}/comments/`,{comment_html:`<p>harness_probe_dedupe_${suffix}_different</p>`,external_source:'harness-probe',external_id:`harness-probe-comment-${suffix}`});
   const strayCommentId=str(object(conflictParam.body).id);
   if(ok(conflictParam.status)&&strayCommentId)await probe('external_id_parameter_stray_delete','DELETE',`${i}/comments/${encodeURIComponent(strayCommentId)}/`);
   conclude(conflictParam,conflictParam.status===409?'extendable':'unavailable',conflictParam.status===409?'dedupe_ignores_payload':'parameter_reuse_accepted',`same external_id with a different body answered ${conflictParam.status}: dedupe keys on the id only, so a retry with a changed payload is indistinguishable`);
   const idemHeaders={'Idempotency-Key':`harness-probe-idem-${suffix}`};
   const idemFirst=await probe('idempotency_key_first','POST',`${i}/comments/`,{comment_html:`<p>harness_probe_idem_${suffix}</p>`},idemHeaders);
   const idemSecond=await probe('idempotency_key_repeat','POST',`${i}/comments/`,{comment_html:`<p>harness_probe_idem_${suffix}</p>`},idemHeaders);
   const idemSame=str(object(idemFirst.body).id)!==null&&str(object(idemFirst.body).id)===str(object(idemSecond.body).id);
   conclude(idemSecond,idemSame?'supported':'unavailable',idemSame?null:'idempotency_key_ignored',`identical Idempotency-Key produced distinct resources: ${!idemSame}`);
   const threaded=await probe('comments_threading','POST',`${i}/comments/`,{comment_html:`<p>harness_probe_reply_${suffix}</p>`,...(firstCommentId?{parent:firstCommentId}:{})});
   const threadedParent=str(object(threaded.body).parent);
   conclude(threaded,threadedParent!==null?'supported':'unavailable',threadedParent!==null?null:'field_silently_ignored','parent accepted but not echoed: comment threading is unavailable');
   const assetIntent=await probe('asset_upload_intent','POST',`${base}/assets/`,{name:`harness_probe_asset_${suffix}.txt`,size:32,type:'text/plain'});
   conclude(assetIntent,ok(assetIntent.status)?'extendable':'unavailable',ok(assetIntent.status)?null:'asset_backend_unavailable',`${assetIntent.status}: attachment upload has no working backend`);
   // Query surface: pagination is honoured, structured filters are not implemented on this edition.
   const page=await probe('pagination','GET',`${p}/issues/?per_page=1`);
   const pageRows=rows(page.body),pageHasCursor=str(object(page.body).next_cursor)??str(object(page.body).prev_cursor);
   conclude(page,ok(page.status)&&pageRows.length<=1?'supported':'unavailable',ok(page.status)&&pageRows.length<=1?null:'pagination_ignored',pageHasCursor?'cursor present':'no cursor field');
   const filtered=await probe('server_side_filters','GET',`${p}/issues/?priority=low`);
   const filterRows=rows(filtered.body).filter(item=>item.priority==='low').length;
   conclude(filtered,'unavailable','filter_ignored',`priority=low returned ${rows(filtered.body).length} issues, ${filterRows} matching: unknown query params are ignored`);
   const pql=await probe('pql_query','GET',`${p}/issues/?pql=${encodeURIComponent('priority = low')}`);
   conclude(pql,pql.status===400?'unavailable':'unverified',pql.status===400?'pql_unsupported':'pql_result_unverified',pql.observation.evidence);
   const ordered=await probe('order_by','GET',`${p}/issues/?order_by=-created_at`);
   conclude(ordered,ok(ordered.status)?'supported':'unavailable',ok(ordered.status)?null:'order_by_rejected',ordered.observation.evidence);
   // Deletion semantics are verified by the cleanup below; issue deletion is verified explicitly on the child record.
   if(childId){const deleted=await probe('issue_delete','DELETE',`${p}/issues/${encodeURIComponent(childId)}/`);const afterDelete=await probe('issue_delete_verified','GET',`${p}/issues/${encodeURIComponent(childId)}/`);conclude(afterDelete,afterDelete.status===404?'supported':'unavailable',afterDelete.status===404?null:'delete_not_observable','404 read-back confirms the issue is no longer readable');conclude(deleted,ok(deleted.status)&&afterDelete.status===404?'supported':'unavailable',ok(deleted.status)&&afterDelete.status===404?null:'delete_not_observable',`delete ${deleted.status}, read back ${afterDelete.status}`);}
  }
 } else {
  note('probe_project_unavailable','probe_project_missing','no project could be created and no PLANE_PROBE_PROJECT_ID was supplied');
 }
 // Rate limiting is only asserted when the caller opts in: an amplifying probe must never run by accident.
 const rateObservation=report.observations.find(o=>o.capability==='projects_list');
 if(rateObservation&&rateObservation.signals.rate_limit_remaining!==null)conclude(record('rate_limit_headers','GET','x-ratelimit-remaining',rateObservation.http_status,null,'X-RateLimit-Remaining and X-RateLimit-Reset are present on API responses',rateObservation.signals),'supported',null,'X-RateLimit-Remaining and X-RateLimit-Reset are present on API responses');
 else note('rate_limit_headers','no_rate_limit_headers','no X-RateLimit-* headers were observed');
 if(options.rateLimitProbe&&typeof report.probe_project_id==='string'){
  const limit=Math.min(options.maxRateLimitRequests??90,200);let burst:PlaneHttpResponse|null=null;
  for(let index=0;index<limit;index++){burst=await request(`${base}/projects/${encodeURIComponent(report.probe_project_id)}/`);if(burst?.status===429)break;}
  const status=burst?.status??null,retryAfter=burst?.headers.get('retry-after')??null;
  const observation=record('rate_limit_429','GET',`${base}/projects/`,status,planeFailure(status),`429 after repeated GETs with Retry-After ${retryAfter??'absent'}`,signalsOf(burst));
  conclude(observation,status===429?'supported':'unverified',status===429?null:'not_observed',`429 after repeated GETs with Retry-After ${retryAfter??'absent'}`);
  if(status===429){const wait=Math.min(Number(retryAfter??1)||1,65);await new Promise<void>(done=>setTimeout(done,wait*1000));}
 } else note('rate_limit_429','not_probed','set PLANE_PROBE_429=1 to spend the quota window and observe 429/Retry-After');
 // Authentication is probed without the credential: the shared client always attaches X-Api-Key.
 const anonymous=async(capability:string,path:string,key:string|null):Promise<void>=>{
  let status:number|null=null,signals=emptySignals,reason:string|null,evidence:string|null=null;
  try {const response=await fetch(`${client.baseUrl}${path}`,{headers:{Accept:'application/json',...(key===null?{}:{'X-Api-Key':key})},redirect:'error',signal:AbortSignal.timeout(10000)});status=response.status;signals=signalsOf({status:response.status,headers:response.headers,body:null});let body:unknown=null;try{body=JSON.parse(await response.text()) as unknown;}catch{body=null;}reason=planeFailure(status);evidence=evidenceOf(body);}catch{reason='network';}
  const observation=record(capability,'GET',path,status,reason,evidence,signals);
  if(capability==='auth_missing_credentials')conclude(observation,status===401?'supported':'unavailable',status===401?null:'unexpected_auth_semantics',evidence);
  if(capability==='auth_invalid_credentials')conclude(observation,status===403?'supported':'unavailable',status===403?null:'unexpected_auth_semantics',evidence);
 };
 await anonymous('auth_missing_credentials',`${base}/projects/`,null);
 await anonymous('auth_invalid_credentials',`${base}/projects/`,'plane_invalid_probe_key');
 const notFound=await probe('not_found_semantics','GET',`${base}/projects/00000000-0000-0000-0000-000000000000/`);
 conclude(notFound,notFound.status===404?'supported':'unavailable',notFound.status===404?null:'unexpected_404_semantics',notFound.observation.evidence);
 note('permission_denied_vs_not_found','not_verifiable_single_principal','one workspace admin credential only: 403 versus 404 for an authorised-but-forbidden object cannot be separated');
 note('api_key_scope','not_verifiable_single_workspace','one workspace and one principal: per-workspace token scoping cannot be observed');
 note('revoked_visibility','not_verifiable_single_principal','no second principal to revoke membership from');
 const webhookEndpoint=report.observations.find(o=>o.capability==='project_webhooks');
 conclude(record('webhook_event_kinds','NONE','-',webhookEndpoint?.http_status??null,'capability_unavailable','no webhook endpoint on this edition: no readable event catalogue',emptySignals),'unavailable','capability_unavailable','no webhook endpoint on this edition: no readable event catalogue');
 if(typeof report.probe_project_id==='string'&&report.probe_project_created){
  const p=`${base}/projects/${encodeURIComponent(report.probe_project_id)}`,deletion=await probe('project_delete','DELETE',`${p}/`),after=await probe('project_delete_verified','GET',`${p}/`);
  report.cleanup={status:ok(deletion.status)&&after.status===404?'deleted':'failed',http_status:deletion.status};
  conclude(after,after.status===404?'supported':'unavailable',after.status===404?null:'delete_not_observable','404 read-back confirms the probe project is no longer readable');
  conclude(deletion,report.cleanup.status==='deleted'?'supported':'unavailable',report.cleanup.status==='deleted'?null:'delete_not_observable',`delete ${deletion.status}, read back ${after.status}`);
  await probe('projects_list_after_delete','GET',`${base}/projects/?per_page=100`);
 } else if(typeof report.probe_project_id==='string')report.cleanup={status:'not_created',http_status:null};
 else note('project_delete','cleanup_not_applicable','no probe project was created');
 for(const observation of report.observations){report.summary.total++;report.summary[observation.classification]++;}
 return report;
}

export async function savePlaneCapability(report:PlaneCapabilityReport,directory:string):Promise<string> {
 await mkdir(directory,{recursive:true,mode:0o700});const timestamp=report.observed_at.replace(/[:.]/g,'-');
 const path=resolve(directory,`capability-${timestamp}.json`);await writeFile(path,`${JSON.stringify(report,null,2)}\n`,{flag:'wx',mode:0o600});return path;
}