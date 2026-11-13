import { DomainError, forkMember, requireRule, type Binding, type ExperienceVersion, type Member } from '@harness/domain';
import type { ProjectProjection } from '@harness/contracts';
import { appendEvent, appendOutbox, Database, ensureMemberProfileTx, id, inheritMemberPersonaOnForkTx, lockScope, planeProjectIdOf, type Audit, type DbRow, type PoolClient } from './index.js';
import { digest } from '@harness/domain';
export { digest, canonical } from '@harness/domain';
const nowMs=(): number => Date.now();
export interface DecisionApplicationPatch { attempts: number; applied_at: Date | string | null; application_error: string | null; unknown_state: boolean }
export type ApprovalRequestState = 'requested' | 'presented' | 'approved' | 'rejected' | 'expired' | 'revoked';
export interface ApprovalRequestInput { id?: string; projectId: string; workitemId?: string | null; planDigest: string; actions: string[]; targets: string[]; expiresAt: Date | string | number; presentation?: unknown; requestedBy?: string }
export const memberFrom = (r: DbRow): Member => ({id:String(r.id),teamId:String(r.team_id),role:r.role as Member['role'],parentMemberId:r.parent_member_id as string|null,memoryHead:r.memory_head as string|null});
export class Repository {
  constructor(readonly db: Database) {}
  async createTeam(a: Audit, name: string, preset?: { teamId?: string; leaderId?: string; memberId?: string; seedDefaultMember?: boolean }): Promise<{ teamId: string; leaderId: string; memberId: string }> {
    return this.db.transaction(async c => {
      const seedDefaultMember = preset?.seedDefaultMember !== false;
      const teamId=preset?.teamId??id(),leaderId=preset?.leaderId??id(),memberId=seedDefaultMember?(preset?.memberId??id()):'';
      await c.query('INSERT INTO authority(tenant_id,epoch) VALUES($1,$2) ON CONFLICT DO NOTHING',[a.tenant,id()]);
      const inserted=await c.query('INSERT INTO teams(tenant_id,id,leader_id,name,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,id) DO NOTHING RETURNING id',[a.tenant,teamId,leaderId,name,a.actor,a.correlation]);
      if(!inserted.rows[0]){const prior=(await c.query('SELECT name FROM teams WHERE tenant_id=$1 AND id=$2',[a.tenant,teamId])).rows[0];requireRule(prior?.name===name,'team_idempotency_conflict');return {teamId,leaderId,memberId};}
      const initialMembers: readonly (readonly [string, 'leader' | 'member'])[] = seedDefaultMember
        ? [[leaderId,'leader'],[memberId,'member']]
        : [[leaderId,'leader']];
      for(const [key,role] of initialMembers) {
        await c.query('INSERT INTO members(tenant_id,id,team_id,role,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,id) DO NOTHING',[a.tenant,key,teamId,role,a.actor,a.correlation]);
        await ensureMemberProfileTx(c,a,{memberId:key,role,teamId});
      }
      for(const scope of ['*']) await c.query('INSERT INTO policy_projections(tenant_id,scope,mode,version,confirmed,fresh,actor_id,correlation_id) VALUES($1,$2,NULL,1,false,false,$3,$4) ON CONFLICT DO NOTHING',[a.tenant,scope,a.actor,a.correlation]);
      return {teamId,leaderId,memberId};
    });
  }
  async observeProject(a: Audit, projectId: string, teamId: string, sourceRevision: number, data: ProjectProjection, nativeRef: unknown): Promise<boolean> {
    return this.db.transaction(async c=>{
      await lockScope(c,a.tenant,'policy:*');await lockScope(c,a.tenant,`policy:${projectId}`);
      const prior=(await c.query('SELECT source_revision,digest,stale_reason FROM project_projections WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[a.tenant,projectId])).rows[0];
      const planeProjectId=planeProjectIdOf(nativeRef);
      if(prior?.source_revision===sourceRevision){
        if(prior.digest!==digest(data)){await c.query("UPDATE project_projections SET stale_reason='source_revision_digest_conflict',revision=revision+1 WHERE tenant_id=$1 AND id=$2",[a.tenant,projectId]);return false;}
        if(prior.stale_reason==='source_revision_digest_conflict')return false;
        await c.query('UPDATE project_projections SET observed_at=clock_timestamp(),stale_reason=NULL,plane_project_id=COALESCE($3,plane_project_id),revision=revision+1 WHERE tenant_id=$1 AND id=$2',[a.tenant,projectId,planeProjectId]);return false;
      }
      const r=await c.query(`INSERT INTO project_projections(tenant_id,id,team_id,native_ref,plane_project_id,source_revision,digest,data,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT(tenant_id,id) DO UPDATE SET source_revision=excluded.source_revision,digest=excluded.digest,data=excluded.data,plane_project_id=COALESCE(excluded.plane_project_id,project_projections.plane_project_id),observed_at=clock_timestamp(),revision=project_projections.revision+1,stale_reason=NULL WHERE project_projections.source_revision<excluded.source_revision RETURNING id`,[a.tenant,projectId,teamId,nativeRef,planeProjectId,sourceRevision,digest(data),data,a.actor,a.correlation]);
      if(r.rowCount) await appendEvent(c,a,projectId,'ProjectRevisionObserved',{source_revision:sourceRevision});
      return !!r.rowCount;
    });
  }
  async publishMemory(a: Audit, memberId: string, expectedHead: string|null, version: Omit<ExperienceVersion,'id'|'memberId'>): Promise<string> {
    return this.db.transaction(async c=>{
      const result=await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[a.tenant,memberId]);
      const m=result.rows[0]; requireRule(m,'member_not_found');
      requireRule(m.memory_head===expectedHead && version.predecessor===expectedHead,'memory_revision_conflict');
      const key=id();
      await c.query("INSERT INTO memory_entries(tenant_id,id,member_id,predecessor,supersedes,data,validation,validated_by,validated_at,actor_id,correlation_id) VALUES($1,$2,$3,$4,$4,$5,'validated',$6,clock_timestamp(),$7,$8)",[a.tenant,key,memberId,expectedHead,version,a.actor,a.actor,a.correlation]);
      await c.query('UPDATE members SET memory_head=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2',[a.tenant,memberId,key]); return key;
    });
  }
  async fork(a: Audit, sourceId: string, targetTeam: string, requestId: string, readableSources: string[], tx?: PoolClient): Promise<Member> {
    const run=async (c:PoolClient)=>{
      await lockScope(c,a.tenant,`fork:${requestId}`);
      const prior=await c.query('SELECT * FROM members WHERE tenant_id=$1 AND fork_request_id=$2',[a.tenant,requestId]);
      if(prior.rows[0]) {requireRule(prior.rows[0].team_id===targetTeam&&prior.rows[0].parent_member_id===sourceId,'fork_key_payload_conflict');return memberFrom(prior.rows[0]);}
      const r=await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[a.tenant,sourceId]);
      requireRule(r.rows[0],'member_not_found'); const source=memberFrom(r.rows[0]);
      let version: ExperienceVersion|null=null;
      if(source.memoryHead) {
        const v=await c.query('SELECT * FROM memory_entries WHERE tenant_id=$1 AND id=$2',[a.tenant,source.memoryHead]);
        if(v.rows[0]) version={...(v.rows[0].data as Omit<ExperienceVersion,'id'|'memberId'>),id:source.memoryHead,memberId:source.id};
        else {
          const s=await c.query('SELECT data FROM branch_snapshots WHERE tenant_id=$1 AND id=$2',[a.tenant,source.memoryHead]);
          requireRule(s.rows[0],'memory_snapshot_missing');
          version={id:source.memoryHead,memberId:source.id,predecessor:null,entries:(s.rows[0].data as {entries:ExperienceVersion['entries']}).entries};
        }
      }
      const result=forkMember(source,version,{id:id(),teamId:targetTeam,snapshotId:id()},readableSources);
      await c.query('INSERT INTO branch_snapshots(tenant_id,id,source_member_id,memory_version,manifest_digest,data,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[a.tenant,result.snapshot.id,sourceId,source.memoryHead,digest(result.snapshot),result.snapshot,a.actor,a.correlation]);
      await c.query("INSERT INTO members(tenant_id,id,team_id,role,parent_member_id,fork_snapshot_id,memory_head,fork_request_id,actor_id,correlation_id) VALUES($1,$2,$3,'member',$4,$5,$5,$6,$7,$8)",[a.tenant,result.member.id,targetTeam,sourceId,result.snapshot.id,requestId,a.actor,a.correlation]);
      await inheritMemberPersonaOnForkTx(c,a,sourceId,result.member.id);
      await appendOutbox(c,a,result.member.id,1,'MemberForked',{member_id:result.member.id}); return result.member;
    };
    return tx ? run(tx) : this.db.transaction(run);
  }
  async reserve(a: Audit, b: Binding, c?: PoolClient): Promise<void> {
    const run=async(tx:PoolClient)=>{
      await tx.query('INSERT INTO bindings(tenant_id,id,generation,member_id,project_id,workitem_id,work_revision,role,state,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[a.tenant,b.id,b.generation,b.memberId,b.projectId,b.workitemId,b.workRevision,b.role,b.state,a.actor,a.correlation]);
    };
    if(c) await run(c); else await this.db.transaction(run);
  }
  async recoverAttempt(a: Audit, bindingId: string, manifestRef: string|null=null): Promise<DbRow> {    return this.db.transaction(async c=>{
      await lockScope(c,a.tenant,`binding:${bindingId}`);
      const b=await c.query("SELECT * FROM bindings WHERE tenant_id=$1 AND id=$2 AND state<>'released' FOR UPDATE",[a.tenant,bindingId]); requireRule(b.rows[0],'binding_not_active');
      const previous=await c.query('SELECT * FROM attempts WHERE tenant_id=$1 AND binding_id=$2 ORDER BY epoch DESC LIMIT 1 FOR UPDATE',[a.tenant,bindingId]);
      const prior=previous.rows[0];
      await c.query("UPDATE attempts SET writable=false,phase=CASE WHEN phase IN ('created','running') THEN 'recovering' ELSE phase END,revision=revision+1 WHERE tenant_id=$1 AND binding_id=$2 AND writable",[a.tenant,bindingId]);
      const authority=await c.query('SELECT epoch FROM authority WHERE tenant_id=$1',[a.tenant]);
      const lane=await c.query('SELECT epoch FROM leader_sessions WHERE tenant_id=$1 AND project_id=$2',[a.tenant,b.rows[0].project_id]);
      const next=await c.query("INSERT INTO attempts(tenant_id,id,binding_id,binding_generation,predecessor,epoch,authority_epoch,assigned_by_leader_epoch,phase,context_manifest_ref,actor_id,correlation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'created',$9,$10,$11) RETURNING *",[a.tenant,id(),bindingId,b.rows[0].generation,prior?.id??null,Number(prior?.epoch??0)+1,authority.rows[0]?.epoch,Number(lane.rows[0]?.epoch??0),manifestRef,a.actor,a.correlation]);
      const row=next.rows[0]; if(!row) throw new DomainError('attempt_create_failed');
      await appendOutbox(c,a,bindingId,Number(row.epoch),'AttemptCreated',{attempt_id:row.id}); return row;
    });
  }
  /**
   * Decision application is three-state: applied (applied_at), not applied (application_error),
   * outcome unknown (unknown_state). Inconsistent combinations are rejected before touching PG.
   */
  async setDecisionApplication(a: Audit, decisionId: string, patch: DecisionApplicationPatch, tx?: PoolClient): Promise<DbRow> {
    if (!Number.isInteger(patch.attempts) || patch.attempts < 1) throw new DomainError('decision_attempts_invalid');
    const appliedAt=patch.applied_at===null||patch.applied_at===undefined?null:new Date(patch.applied_at);
    if (appliedAt && Number.isNaN(appliedAt.getTime())) throw new DomainError('decision_applied_at_invalid');
    if (appliedAt && (patch.unknown_state || patch.application_error)) throw new DomainError('decision_application_conflict');
    const run=async(c:PoolClient)=>{
      const result=await c.query('UPDATE decisions SET attempts=$3,applied_at=$4,application_error=$5,unknown_state=$6,updated_at=clock_timestamp(),revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING *',[a.tenant,decisionId,patch.attempts,appliedAt,patch.application_error??null,patch.unknown_state]);
      const row=result.rows[0]; if(!row) throw new DomainError('decision_not_found'); return row;
    };
    return tx ? run(tx) : this.db.transaction(run);
  }
  /** Transactional public stream append: seq is gapless per project, assigned under an advisory xact lock. */
  async appendPublicEvent(a: Audit, projectId: string, kind: string, data: unknown, tx?: PoolClient): Promise<number> {
    const run=async(c:PoolClient)=>{
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify([a.tenant,`public-stream:${projectId}`])]);
      const next=await c.query('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM public_stream_events WHERE tenant_id=$1 AND project_id=$2',[a.tenant,projectId]);
      const seq=Number(next.rows[0]?.seq);
      await c.query('INSERT INTO public_stream_events(seq,tenant_id,project_id,kind,data) VALUES($1,$2,$3,$4,$5)',[seq,a.tenant,projectId,kind,data]);
      return seq;
    };
    return tx ? run(tx) : this.db.transaction(run);
  }
  /** Cursor read: `afterSeq` is exclusive, `seq` is monotonically increasing per project. */
  async readPublicEvents(tenant: string, projectId: string, afterSeq: number, limit = 200): Promise<{ items: DbRow[]; max_seq: number }> {
    if (!Number.isInteger(afterSeq) || afterSeq < 0) throw new DomainError('public_stream_cursor_invalid');
    const rows=(await this.db.query('SELECT seq,tenant_id,project_id,kind,data,committed_at FROM public_stream_events WHERE tenant_id=$1 AND project_id=$2 AND seq>$3 ORDER BY seq LIMIT $4',[tenant,projectId,afterSeq,Math.min(Math.max(limit,1),500)])).rows;
    const max=await this.db.query('SELECT COALESCE(MAX(seq),0) AS seq FROM public_stream_events WHERE tenant_id=$1 AND project_id=$2',[tenant,projectId]);
    return { items: rows.map(row=>({ ...row, seq: Number(row.seq) })), max_seq: Number(max.rows[0]?.seq ?? 0) };
  }
  async recordApprovalRequest(a: Audit, input: ApprovalRequestInput): Promise<DbRow> {
    if (!input.actions.length || !input.targets.length) throw new DomainError('approval_scope_required');
    const expiresAt=new Date(input.expiresAt);
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime()<=nowMs()) throw new DomainError('approval_expiry_invalid');
    const requestId=input.id??id();
    return this.db.transaction(async c=>{
      const inserted=await c.query(`INSERT INTO approval_requests(tenant_id,id,project_id,workitem_id,plan_digest,actions,targets,expires_at,requested_by,presentation,state)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'requested') ON CONFLICT(tenant_id,id) DO NOTHING RETURNING *`,[a.tenant,requestId,input.projectId,input.workitemId??null,input.planDigest,JSON.stringify(input.actions),JSON.stringify(input.targets),expiresAt,input.requestedBy??a.actor,input.presentation===undefined?null:JSON.stringify(input.presentation)]);
      if (inserted.rows[0]) return inserted.rows[0];
      const prior=(await c.query('SELECT * FROM approval_requests WHERE tenant_id=$1 AND id=$2',[a.tenant,requestId])).rows[0];
      if (!prior || prior.plan_digest!==input.planDigest || JSON.stringify(prior.actions)!==JSON.stringify(input.actions) || JSON.stringify(prior.targets)!==JSON.stringify(input.targets)) throw new DomainError('approval_request_conflict');
      return prior;
    });
  }
  async presentApprovalRequest(a: Audit, requestId: string, presentation: unknown): Promise<DbRow> {
    if (presentation===undefined||presentation===null) throw new DomainError('approval_presentation_required');
    const result=await this.db.transaction(async c=>{
      const row=(await c.query('SELECT * FROM approval_requests WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[a.tenant,requestId])).rows[0];
      if (!row) throw new DomainError('approval_request_not_found');
      if (await expireIfStale(c,a.tenant,row)) return {expired:true as const};
      if (row.state==='expired') return {expired:true as const};
      if (row.state==='presented') return {row};
      if (row.state!=='requested') throw new DomainError('approval_request_state_invalid');
      return {row:(await c.query("UPDATE approval_requests SET state='presented',presentation=$3,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2 RETURNING *",[a.tenant,requestId,JSON.stringify(presentation)])).rows[0]!};
    });
    // Expiry is committed before failing so the state machine records the terminal state.
    if ('expired' in result) throw new DomainError('approval_request_expired');
    return result.row!;
  }
  async decideApprovalRequest(a: Audit, requestId: string, decision: 'approved' | 'rejected', options: { reason?: string | null } = {}): Promise<DbRow> {
    const reason=options.reason??null;
    if (decision==='rejected'&&!reason) throw new DomainError('approval_reason_required');
    const result=await this.db.transaction(async c=>{
      const row=(await c.query('SELECT * FROM approval_requests WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[a.tenant,requestId])).rows[0];
      if (!row) throw new DomainError('approval_request_not_found');
      if (await expireIfStale(c,a.tenant,row)) return {expired:true as const};
      if (row.state==='expired') return {expired:true as const};
      if (row.state!=='presented') throw new DomainError(row.state==='requested'?'approval_request_not_presented':'approval_request_state_invalid');
      return {row:(await c.query('UPDATE approval_requests SET state=$3,decided_by=$4,decision_reason=$5,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2 RETURNING *',[a.tenant,requestId,decision,a.actor,reason])).rows[0]!};
    });
    if ('expired' in result) throw new DomainError('approval_request_expired');
    return result.row!;
  }
}
async function expireIfStale(c: PoolClient, tenant: string, row: DbRow): Promise<boolean> {
  if (!['requested','presented'].includes(String(row.state))) return false;
  const expired=(await c.query("UPDATE approval_requests SET state='expired',updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2 AND state IN ('requested','presented') AND expires_at<=clock_timestamp() RETURNING id",[tenant,String(row.id)])).rowCount===1;
  if (expired) row.state='expired';
  return expired;
}
