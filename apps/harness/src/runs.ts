import type { Database } from '@harness/db';
import { publicEventData } from '@harness/domain';
import { readRunView, runSummaryFromSnapshot } from './read-models/run-view.js';
import { workitemRunFromSnapshot } from './read-models/run-view.js';
export type {
 RunPhase, RunProgress, RunBlocked, RunEvent, RunSummary, WorkitemRunAttempt, WorkitemRun,
 RunCounts, DeliveryBlocker, ReleaseProof, RunViewSnapshot, SnapshotAttempt, SnapshotEvent,
} from './read-models/run-view.js';
export { computeProgress, deriveRunPhase, readRunView } from './read-models/run-view.js';
export type { Database };
import type { RunSummary, WorkitemRun } from './read-models/run-view.js';

/**
 * WBS-6.3: `run-summary` and `workitem run` are projections over one snapshot (`readRunView`),
 * so phase/progress/counts/blocked/delivery_ready cannot diverge and the query count stays fixed.
 */
export async function runSummary(db:Database,tenant:string,projectId:string,freshnessMs=900000):Promise<RunSummary> {
 return runSummaryFromSnapshot(await readRunView(db,tenant,projectId,{freshnessMs}));
}
export async function workitemRun(db:Database,tenant:string,projectId:string,workitemId:string,freshnessMs=900000):Promise<WorkitemRun> {
 return workitemRunFromSnapshot(await readRunView(db,tenant,projectId,{freshnessMs,workitemId}),workitemId);
}
/**
 * WBS-6.2 public stream read projection.
 *
 * `public_stream_events.seq` is gapless per project (WF1 append port), so replaying `seq>$after`
 * never skips or duplicates a committed change. Payloads are already redacted here; the API adds the
 * public field allowlist on top before anything reaches a client.
 */
export interface PublicStreamEventRow { seq:string; kind:string; data:Record<string,unknown>; committed_at:string }
export interface PublicStreamPage { items:PublicStreamEventRow[]; max_seq:string }
export interface PublicStreamMeta { min_seq:string|null; max_seq:string|null }
function requireSeq(value:string):number {
 if(!/^\d+$/.test(value))throw new Error('public_stream_cursor_invalid');
 const parsed=Number(value);if(!Number.isSafeInteger(parsed))throw new Error('public_stream_cursor_invalid');return parsed;
}
export async function publicStreamPage(db:Database,tenant:string,projectId:string,afterSeq:string,limit=200):Promise<PublicStreamPage> {
 const after=requireSeq(afterSeq);
 const rows=(await db.query('SELECT seq,kind,data,committed_at FROM public_stream_events WHERE tenant_id=$1 AND project_id=$2 AND seq>$3 ORDER BY seq LIMIT $4',[tenant,projectId,after,Math.min(Math.max(limit,1),500)])).rows;
 const max=(await db.query('SELECT COALESCE(MAX(seq),0) AS seq FROM public_stream_events WHERE tenant_id=$1 AND project_id=$2',[tenant,projectId])).rows[0];
 return {
  items:rows.map(row=>({seq:String(row.seq),kind:String(row.kind),data:publicEventData(row.data),committed_at:new Date(String(row.committed_at)).toISOString()})),
  max_seq:String(max?.seq??'0'),
 };
}
export async function publicStreamMeta(db:Database,tenant:string,projectId:string):Promise<PublicStreamMeta> {
 const row=(await db.query('SELECT min(seq) AS min_seq,max(seq) AS max_seq FROM public_stream_events WHERE tenant_id=$1 AND project_id=$2',[tenant,projectId])).rows[0];
 return {min_seq:row?.min_seq===null||row?.min_seq===undefined?null:String(row.min_seq),max_seq:row?.max_seq===null||row?.max_seq===undefined?null:String(row.max_seq)};
}
