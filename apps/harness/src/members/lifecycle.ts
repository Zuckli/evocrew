import { DomainError, checkMemberRetirable, memberLifecycleTransition, type MemberLifecycle, type Role } from '@harness/domain';
import { appendOutbox, ensureMemberProfileTx, id, lockScope, type Audit, type Database, type DbRow, type PoolClient } from '@harness/db';

export interface LifecycleMember {
  readonly id: string; readonly teamId: string; readonly role: Role;
  readonly parentMemberId: string | null; readonly memoryHead: string | null;
  readonly lifecycle: MemberLifecycle; readonly hireRequestId: string | null;
}
const memberView = (row: DbRow): LifecycleMember => ({
  id: String(row.id), teamId: String(row.team_id), role: row.role as Role,
  parentMemberId: (row.parent_member_id as string | null) ?? null,
  memoryHead: (row.memory_head as string | null) ?? null,
  lifecycle: row.lifecycle as MemberLifecycle,
  hireRequestId: (row.hire_request_id as string | null) ?? null,
});
export interface HireInput { readonly teamId: string; readonly requestId: string; readonly memberId?: string; readonly parentMemberId?: string | null; readonly displayName?: string; readonly bio?: string; readonly specialtyTags?: readonly string[] }
export interface LifecycleChange { readonly memberId: string; readonly requestId?: string; readonly reason?: string | null }
export interface TeamArchiveInput { readonly teamId: string; readonly reason?: string | null }
export interface LifecycleTeam {
  readonly id: string;
  readonly name: string;
  readonly leader_id: string;
  readonly lifecycle: 'active' | 'suspended' | 'retired';
  readonly revision: number;
  readonly created_at: string;
}

const teamView = (row: DbRow): LifecycleTeam => ({
  id: String(row.id),
  name: String(row.name),
  leader_id: String(row.leader_id),
  lifecycle: row.lifecycle as LifecycleTeam['lifecycle'],
  revision: Number(row.revision ?? 1),
  created_at: new Date(String(row.created_at)).toISOString(),
});

/**
 * Post-archive listener (the conversation handoff coordinator closes every active handoff of the team).
 * A registry instead of a direct import keeps `lifecycle.ts` free of a `gateway.ts` runtime cycle — the
 * same pattern `plane-intake.ts` uses for `registerPlanConfirmedHook`.
 */
export type TeamArchivedHook = (tenant: string, teamId: string, projectIds: readonly string[]) => Promise<void>;

const teamArchivedHooks: TeamArchivedHook[] = [];

/** Registers a listener once per function identity; hooks must never fail the archive that already committed. */
export function registerTeamArchivedHook(hook: TeamArchivedHook): void {
  if (!teamArchivedHooks.includes(hook)) teamArchivedHooks.push(hook);
}

/**
 * Archives (`lifecycle='retired'`) an entire team so neither the team nor any of its members can ever
 * be matched to future projects, while preserving 100% of its historical projects, personas, skills,
 * and ledgers for post-mortem review under `/teams`.
 */
export async function archiveTeam(
  db: Database,
  a: Audit,
  input: TeamArchiveInput,
): Promise<{ team: LifecycleTeam; changed: boolean }> {
  const archived = await db.transaction(async c => {
    await lockScope(c, a.tenant, `team:${input.teamId}`);
    const team = (await c.query('SELECT * FROM teams WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [a.tenant, input.teamId])).rows[0];
    if (!team) throw new DomainError('team_not_found');
    if (team.lifecycle === 'retired') {
      return { team: teamView(team), changed: false };
    }

    const openBindings = Number(
      (
        await c.query(
          `SELECT count(*)::int AS open
           FROM bindings b
           JOIN members m ON m.tenant_id=b.tenant_id AND m.id=b.member_id
           WHERE m.tenant_id=$1 AND m.team_id=$2 AND b.state<>'released'`,
          [a.tenant, input.teamId],
        )
      ).rows[0]?.open ?? 0,
    );
    if (openBindings > 0) {
      throw new DomainError('team_occupied');
    }

    const updated = (
      await c.query(
        "UPDATE teams SET lifecycle='retired', revision=revision+1, actor_id=$3, correlation_id=$4 WHERE tenant_id=$1 AND id=$2 RETURNING *",
        [a.tenant, input.teamId, a.actor, a.correlation],
      )
    ).rows[0];
    if (!updated) throw new DomainError('team_not_found');
    await appendOutbox(c, a, input.teamId, Number(updated.revision), 'TeamArchived', {
      team_id: input.teamId,
      reason: input.reason ?? null,
    });
    return { team: teamView(updated), changed: true };
  });
  if (!archived.changed) return archived;
  // A retired team can no longer answer anyone: close every live conversation handoff of its projects.
  const projectIds = (
    await db.query('SELECT id FROM project_projections WHERE tenant_id=$1 AND team_id=$2 ORDER BY id', [a.tenant, input.teamId])
  ).rows.map(row => String(row.id));
  for (const hook of [...teamArchivedHooks]) {
    await hook(a.tenant, input.teamId, projectIds).catch(error => console.error('team archived hook failed:', error));
  }
  return archived;
}

/** Idempotent hire: one member per request id; the fixed team Leader is never created here. */
export async function hireMember(db: Database, a: Audit, input: HireInput): Promise<{ member: LifecycleMember; created: boolean }> {
  if (!input.requestId.trim()) throw new DomainError('hire_request_required');
  return db.transaction(async c => {
    await lockScope(c, a.tenant, `hire:${input.requestId}`);
    const prior = (await c.query('SELECT * FROM members WHERE tenant_id=$1 AND hire_request_id=$2', [a.tenant, input.requestId])).rows[0];
    if (prior) {
      if (String(prior.team_id) !== input.teamId || prior.role !== 'member' || input.memberId !== undefined && String(prior.id) !== input.memberId) throw new DomainError('hire_request_conflict');
      return { member: memberView(prior), created: false };
    }
    const team = (await c.query('SELECT * FROM teams WHERE tenant_id=$1 AND id=$2', [a.tenant, input.teamId])).rows[0];
    if (!team) throw new DomainError('team_not_found');
    if (team.lifecycle !== 'active') throw new DomainError('team_not_active');
    const memberId = input.memberId ?? id();
    const inserted = await c.query("INSERT INTO members(tenant_id,id,team_id,role,parent_member_id,hire_request_id,actor_id,correlation_id) VALUES($1,$2,$3,'member',$4,$5,$6,$7) RETURNING *",
      [a.tenant, memberId, input.teamId, input.parentMemberId ?? null, input.requestId, a.actor, a.correlation]);
    const member = inserted.rows[0];
    if (!member) throw new DomainError('member_hire_failed');
    await ensureMemberProfileTx(c, a, {
      memberId,
      role: 'member',
      teamId: input.teamId,
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
      ...(input.bio !== undefined ? { bio: input.bio } : {}),
      ...(input.specialtyTags !== undefined ? { specialtyTags: input.specialtyTags } : {}),
    });
    await appendLifecycleEvent(c, a, member, 'hired', null, 'active', input.requestId, null);
    await appendOutbox(c, a, memberId, 1, 'MemberHired', { member_id: memberId, team_id: input.teamId, request_id: input.requestId });
    return { member: memberView(member), created: true };
  });
}

export async function suspendMember(db: Database, a: Audit, input: LifecycleChange): Promise<{ member: LifecycleMember; changed: boolean }> {
  return db.transaction(async c => {
    const member = await lockMember(c, a.tenant, input.memberId);
    if (await replayRequest(c, a.tenant, input, 'suspended')) return { member: memberView(member), changed: false };
    if (member.lifecycle === 'suspended') return { member: memberView(member), changed: false };
    memberLifecycleTransition(member.lifecycle as MemberLifecycle, 'suspended');
    const updated = (await c.query("UPDATE members SET lifecycle='suspended',suspended_at=clock_timestamp(),lifecycle_reason=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING *",
      [a.tenant, input.memberId, input.reason ?? null])).rows[0];
    if (!updated) throw new DomainError('member_not_found');
    await appendLifecycleEvent(c, a, member, 'suspended', member.lifecycle as MemberLifecycle, 'suspended', input.requestId ?? null, input.reason ?? null);
    await appendOutbox(c, a, input.memberId, Number(updated.revision), 'MemberSuspended', { member_id: input.memberId, reason: input.reason ?? null });
    return { member: memberView(updated), changed: true };
  });
}

/** Retirement keeps every row; it is refused while a binding is still open and for the fixed Leader. */
export async function retireMember(db: Database, a: Audit, input: LifecycleChange): Promise<{ member: LifecycleMember; changed: boolean }> {
  return db.transaction(async c => {
    const member = await lockMember(c, a.tenant, input.memberId);
    if (await replayRequest(c, a.tenant, input, 'retired')) return { member: memberView(member), changed: false };
    if (member.lifecycle === 'retired') return { member: memberView(member), changed: false };
    const open = await c.query("SELECT count(*) AS open FROM bindings WHERE tenant_id=$1 AND member_id=$2 AND state<>'released'", [a.tenant, input.memberId]);
    checkMemberRetirable({ role: member.role as Role, lifecycle: member.lifecycle as MemberLifecycle }, Number(open.rows[0]?.open ?? 0));
    const updated = (await c.query("UPDATE members SET lifecycle='retired',retired_at=clock_timestamp(),lifecycle_reason=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2 RETURNING *",
      [a.tenant, input.memberId, input.reason ?? null])).rows[0];
    if (!updated) throw new DomainError('member_not_found');
    await appendLifecycleEvent(c, a, member, 'retired', member.lifecycle as MemberLifecycle, 'retired', input.requestId ?? null, input.reason ?? null);
    await appendOutbox(c, a, input.memberId, Number(updated.revision), 'MemberRetired', { member_id: input.memberId, reason: input.reason ?? null });
    return { member: memberView(updated), changed: true };
  });
}

export async function lifecycleEvents(db: Database, tenant: string, memberId: string): Promise<DbRow[]> {
  return (await db.query('SELECT * FROM member_lifecycle_events WHERE tenant_id=$1 AND member_id=$2 ORDER BY created_at,id', [tenant, memberId])).rows;
}

async function lockMember(c: PoolClient, tenant: string, memberId: string): Promise<DbRow> {
  await lockScope(c, tenant, `member:${memberId}`);
  const member = (await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenant, memberId])).rows[0];
  if (!member) throw new DomainError('member_not_found');
  return member;
}
/** Same request id on the same transition replays instead of writing a second event. */
async function replayRequest(c: PoolClient, tenant: string, input: LifecycleChange, kind: 'suspended' | 'retired'): Promise<boolean> {
  if (!input.requestId) return false;
  const event = (await c.query('SELECT id FROM member_lifecycle_events WHERE tenant_id=$1 AND member_id=$2 AND kind=$3 AND request_id=$4', [tenant, input.memberId, kind, input.requestId])).rows[0];
  return !!event;
}
async function appendLifecycleEvent(c: PoolClient, a: Audit, member: DbRow, kind: 'hired' | 'suspended' | 'retired', from: MemberLifecycle | null, to: MemberLifecycle, requestId: string | null, reason: string | null): Promise<void> {
  await c.query(`INSERT INTO member_lifecycle_events(tenant_id,id,member_id,team_id,kind,from_lifecycle,to_lifecycle,request_id,reason,member_revision,actor_id,correlation_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [a.tenant, id(), String(member.id), String(member.team_id), kind, from, to, requestId, reason, Number(member.revision), a.actor, a.correlation]);
}