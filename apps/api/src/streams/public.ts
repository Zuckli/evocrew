import { publicEventData } from '@harness/domain';
import { HarnessHttpError, type HarnessClient } from '../client.js';

/**
 * WBS-6.2 public stream projection for `GET /v1/projects/:id/events`.
 *
 * 1. Replay is cursor based over the transactional `public_stream_events` table (`seq` is gapless per
 *    project), so a client that reconnects with `Last-Event-ID` never re-reads or skips a commit.
 * 2. Only allowlisted, redacted scalar fields reach a client: tokens, digests and host-local paths are
 *    dropped even when an internal producer writes them.
 * 3. When a project has no public stream rows yet the projection falls back to the legacy project
 *    event feed and marks every event `legacy: true` - clients never see a blank screen.
 * 4. The legacy envelope (`id`/`event`/`{data,observed_at}`) is preserved; `legacy` is added only.
 */

/** Public event payload allowlist: ids/outcomes only. Digests, tokens, traces and prompts are never here. */
export const PUBLIC_EVENT_FIELDS:ReadonlySet<string>=new Set([
 'action','tool','tool_call_id','status','outcome','duration_ms','reason_code','reason','next_action',
 'phase','epoch','state','lease_state','work_revision','accepted','aborted','code','kind','count',
 'asset_id','version','validation','producer_attempt','effect_id','decision','workitem_id','attempt_id',
 'binding_id','member_id','job_id','command_id','approval_id','barrier_id','pm_sync','plan_revision',
 'source_revision','step_id','target','capacity','active','previous','current','comment_html',
]);

/** Redact, then keep only allowlisted keys (`plan_digest`, `token`, `tool_calls`, `evidence` disappear). */
export function trimPublicEventData(data:unknown):Record<string,unknown> {
 const redacted=publicEventData(data),out:Record<string,unknown>={};
 for(const [key,value] of Object.entries(redacted)) if(PUBLIC_EVENT_FIELDS.has(key))out[key]=value;
 return out;
}

export interface PublicStreamEvent { seq:string; kind:string; data:Record<string,unknown>; observed_at:string; legacy:boolean }
export interface PublicStreamPage { items:PublicStreamEvent[]; max_seq:string; legacy:boolean }
export interface PublicStreamMeta { min_seq:string|null; max_seq:string|null; legacy:boolean }
export interface PublicStreamSource {
 /** Exclusive `after` cursor in the *active* sequence space of this page. */
 page(projectId:string,after:string,limit?:number):Promise<PublicStreamPage>;
 meta(projectId:string):Promise<PublicStreamMeta>;
}

const enc=(value:string)=>encodeURIComponent(value);
const isMissingRoute=(error:unknown):boolean=>error instanceof HarnessHttpError&&error.status===404;

/** Preserves the legacy wire envelope; `legacy` is an additive field, event names are untouched. */
export function formatPublicSse(events:PublicStreamEvent[]):string {
 return events.map(e=>`id: ${e.seq}\nevent: ${e.kind}\ndata: ${JSON.stringify({data:e.data,observed_at:e.observed_at,legacy:e.legacy})}\n\n`).join('');
}

export function createHarnessPublicStream(client:HarnessClient):PublicStreamSource {
 const legacyPage=async(projectId:string,after:string,limit:number):Promise<PublicStreamPage>=>{
  const rows=await client.request<{seq:string;kind:string;data:unknown;created_at:string}[]>('GET',`/internal/projects/${enc(projectId)}/events?after=${enc(after)}`);
  const items=rows.slice(0,limit).map(row=>({seq:row.seq,kind:row.kind,data:trimPublicEventData(row.data),observed_at:row.created_at,legacy:true}));
  return {items,max_seq:items.at(-1)?.seq??after,legacy:true};
 };
 const legacyMeta=async(projectId:string):Promise<PublicStreamMeta>=>{
  const meta=await client.request<{min_seq:string|null;max_seq:string|null}>('GET',`/internal/projects/${enc(projectId)}/events/meta`);
  return {min_seq:meta.min_seq,max_seq:meta.max_seq,legacy:true};
 };
 return {
  async page(projectId,after,limit=200) {
   try {
    const result=await client.request<{items:{seq:string;kind:string;data:unknown;committed_at:string}[];max_seq:string}>('GET',`/internal/projects/${enc(projectId)}/public-events?after=${enc(after)}&limit=${String(limit)}`);
    // An empty *stream* (no committed rows at all) falls back; an empty *page* inside a live stream must not,
    // otherwise the legacy sequence space would be spliced into the public one.
    if(result.max_seq==='0')return legacyPage(projectId,after,limit);
    return {items:result.items.map(row=>({seq:row.seq,kind:row.kind,data:trimPublicEventData(row.data),observed_at:row.committed_at,legacy:false})),max_seq:result.max_seq,legacy:false};
   } catch(error) {if(isMissingRoute(error))return legacyPage(projectId,after,limit);throw error;}
  },
  async meta(projectId) {
   try {
    const meta=await client.request<{min_seq:string|null;max_seq:string|null}>('GET',`/internal/projects/${enc(projectId)}/public-events/meta`);
    if(meta.max_seq===null||BigInt(meta.max_seq)===0n)return legacyMeta(projectId);
    return {min_seq:meta.min_seq,max_seq:meta.max_seq,legacy:false};
   } catch(error) {if(isMissingRoute(error))return legacyMeta(projectId);throw error;}
  },
 };
}

export type OpenStreamResult =
 | {kind:'cursor_expired'|'invalid_cursor'}
 | {kind:'stream';initial:string;poll:()=>Promise<string>;legacy:boolean};

export interface OpenStreamOptions { heartbeatMs:number; pageLimit?:number }

/**
 * Opens a resumable projection. `cursor_expired`/`invalid_cursor` keep their existing 409 semantics so
 * the client reloads the snapshot instead of silently continuing from an ambiguous position.
 */
export async function openProjectEventStream(source:PublicStreamSource,projectId:string,initialCursor:string,options:OpenStreamOptions):Promise<OpenStreamResult> {
 const limit=options.pageLimit??200,meta=await source.meta(projectId);
 if(initialCursor!=='0'&&(meta.min_seq===null||BigInt(initialCursor)<BigInt(meta.min_seq)-1n))return {kind:'cursor_expired'};
 if(meta.max_seq!==null&&BigInt(initialCursor)>BigInt(meta.max_seq))return {kind:'invalid_cursor'};
 let cursor=initialCursor,legacy=meta.legacy;
 const next=async()=>{
  let page=await source.page(projectId,cursor,limit);
  // A project can start on the legacy feed and gain public rows later; restart the public cursor at 0
  // instead of comparing a legacy (global) seq against a public (per-project) seq.
  if(legacy&&!page.legacy){cursor='0';page=await source.page(projectId,'0',limit);}
  legacy=page.legacy;
  if(page.items.length)cursor=page.items.at(-1)!.seq;
  return page;
 };
 const initial=await next();
 return {kind:'stream',initial:formatPublicSse(initial.items),legacy,poll:async()=>formatPublicSse((await next()).items)};
}