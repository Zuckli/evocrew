import { requireRule } from './common.js';
export interface SessionTree {header:Record<string,unknown>;entries:Record<string,unknown>[];active_leaf_id:string|null}
export interface SessionSnapshot extends SessionTree {
 schema_version:1;pi_version:string;attempt_id:string;manifest_digest:string;mailbox_highwater:string;entry_count:number;last_appended_entry_id:string|null;context_rebuilt:boolean;
}
export function validateTree(tree:SessionTree):void {
 requireRule(tree.header.type==='session'&&typeof tree.header.id==='string'&&tree.header.version===3,'session_header_invalid');
 const seen=new Set<string>();
 for(const entry of tree.entries){requireRule(typeof entry.id==='string'&&!seen.has(entry.id),'session_entry_invalid');requireRule(entry.parentId===null||typeof entry.parentId==='string'&&seen.has(entry.parentId),'session_parent_invalid');seen.add(entry.id);}
 requireRule(tree.active_leaf_id===null||seen.has(tree.active_leaf_id),'session_leaf_invalid');
}
export function hasUnpairedToolCalls(tree:SessionTree):boolean {
 const calls=new Set<string>(),results=new Set<string>();
 // Only the active branch determines resumable context; abandoned branch calls are retained for audit.
 const byId=new Map(tree.entries.map(e=>[e.id,e]));const branch:Record<string,unknown>[]=[];let cursor=tree.active_leaf_id;
 while(cursor){const e=byId.get(cursor);if(!e)break;branch.unshift(e);cursor=e.parentId as string|null;}
 for(const e of branch){const m=e.message as {role?:string;stopReason?:string;toolCallId?:string;content?:{type?:string;id?:string}[]}|undefined;if(!m)continue;if(m.role==='assistant'&&m.stopReason!=='error'&&m.stopReason!=='aborted'&&Array.isArray(m.content))for(const c of m.content)if(c.type==='toolCall'&&c.id)calls.add(c.id);if(m.role==='toolResult'&&m.toolCallId)results.add(m.toolCallId);}
 return [...calls].some(c=>!results.has(c));
}
export function parseSnapshot(bytes:Uint8Array):SessionSnapshot {
 const s=JSON.parse(new TextDecoder().decode(bytes)) as SessionSnapshot;
 requireRule(s.schema_version===1&&s.pi_version==='1.4.0'&&Array.isArray(s.entries),'snapshot_version_invalid');validateTree(s);
 requireRule(s.entry_count===s.entries.length&&s.last_appended_entry_id===(s.entries.at(-1)?.id??null),'snapshot_watermark_invalid');return s;
}
