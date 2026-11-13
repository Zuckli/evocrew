/**
 * v2.4 Worker Autonomous Merge Handover Orchestrator (`__merge__:<group_id>`).
 *
 * Lifecycle:
 *   1. During `__team_dream__`, Leader calls `manage_team_roster(action="plan_merge_handover")`
 *      to register 1..K mutually disjoint `member_merge_groups` rows (`status = 'pending'`).
 *      Source members are NOT retired yet and Leader does NOT micromanage skill merging.
 *   2. Once `__team_dream__` finishes (`team_dream_completed`), `tickTeamMerges` dispatches all
 *      pending groups IN PARALLEL as reserved `__merge__:<group_id>` workitems owned by each
 *      group's retained `target_member_id` (mounting read-only `handover/` for autonomous absorption).
 *   3. When each `__merge__:<group_id>` attempt settles, `settleTeamMerges` atomically:
 *      - On `succeeded`: promotes `target_member_id` by +1 sublevel (`rank_level + 1`), retires all
 *        `source_member_ids`, and archives all source `member_skills` AND `member_notes`.
 *      - On `failed`/`cancelled`: marks group failed WITHOUT retiring any source members.
 *      - Once all merge groups for a `global_org_dream` project reach terminal state, syncs
 *        `team_playbooks.last_global_dream_core_baseline` to the post-merge active core count.
 */
import { PersonaStore, appendEvent, type Audit, type Database, type DbRow, type PoolClient } from '@harness/db';
import { DomainError } from '@harness/domain';
import type { Actor, CommandInput, ProjectProjection } from '@harness/contracts';
import { WORKER_MERGE_PREFIX } from './activation.js';
import { awaitCommandSettled } from './command.js';
import { STALE_TURN_CODES, planReservedWorkitem } from './reserved-workitem.js';

export interface TeamMergeRuntime {
  db: Database;
  submit(actor: Actor, projectId: string, input: CommandInput, key: string): Promise<DbRow>;
  processOne(owner: string): Promise<boolean>;
  claimLeader(a: Audit, projectId: string, holder: string, ttlMs: number, slot?: 'decision' | 'direct_execution'): Promise<DbRow>;
  finishLeader(a: Audit, projectId: string, holder: string, epoch: number, cursor: string): Promise<void>;
  assign(
    a: Audit,
    projectId: string,
    input: { member_id: string; workitem_id: string; work_revision: number; holder: string; leader_epoch: number; request_id: string },
  ): Promise<DbRow>;
}

const laneActor = (tenant: string, projectId: string): Actor => ({
  tenant,
  id: 'team-merge-lane',
  role: 'user',
  projects: [projectId],
  canApprove: false,
});

async function maybeResyncGlobalBaselineAfterMerges(
  db: Database,
  personas: PersonaStore,
  a: Audit,
  projectId: string,
  teamId: string,
): Promise<void> {
  const remaining = Number(
    (
      await db.query(
        `SELECT count(*)::int AS n FROM member_merge_groups
         WHERE tenant_id=$1 AND project_id=$2 AND status IN ('pending', 'running')`,
        [a.tenant, projectId],
      )
    ).rows[0]?.n ?? 0,
  );
  if (remaining > 0) return;

  const wasGlobalDream = (
    await db.query(
      `SELECT 1 FROM project_events
       WHERE tenant_id=$1 AND project_id=$2 AND kind='team_dream_completed'
         AND data->>'dream_mode'='global_org_dream'
       ORDER BY seq DESC LIMIT 1`,
      [a.tenant, projectId],
    )
  ).rowCount;
  if (wasGlobalDream) {
    await personas.syncGlobalDreamCoreBaseline(a, teamId);
  }
}

export async function tickTeamMerges(
  runtime: TeamMergeRuntime,
  options: { owner: string; tenant?: string; leaseMs?: number },
): Promise<{ scheduled: number; deferred: number }> {
  const pendingRows = (
    await runtime.db.query(
      `SELECT g.*, p.data AS project_data
       FROM member_merge_groups g
       JOIN project_projections p ON p.tenant_id=g.tenant_id AND p.id=g.project_id
       WHERE ($1::text IS NULL OR g.tenant_id=$1)
         AND g.status='pending'
         AND p.data->>'lifecycle'='active'
         AND EXISTS (
           SELECT 1 FROM project_events e
           WHERE e.tenant_id=g.tenant_id AND e.project_id=g.project_id
             AND e.kind='team_dream_completed'
             AND e.data->>'attempt_id'=g.dream_attempt_id
         )
       ORDER BY g.created_at ASC, g.id ASC
       LIMIT 30`,
      [options.tenant ?? null],
    )
  ).rows;

  let scheduled = 0;
  let deferred = 0;

  for (const row of pendingRows) {
    const tenant = String(row.tenant_id);
    const groupId = String(row.id);
    const projectId = String(row.project_id);
    const targetMemberId = String(row.target_member_id);
    const sourceIds = Array.isArray(row.source_member_ids) ? row.source_member_ids.map(String) : [];
    const roleExpectation = String(row.role_expectation ?? '');
    const mergeWorkitemId = `${WORKER_MERGE_PREFIX}${groupId}`;
    const a: Audit = { tenant, actor: options.owner, correlation: `team-merge:${groupId}` };

    // Defer if target member is currently running another evolution task (`__reflect__` / `__fail_reflect__` / `__merge__`)
    const targetEvoBusy = (
      await runtime.db.query(
        `SELECT 1 FROM bindings
         WHERE tenant_id=$1 AND member_id=$2 AND state<>'released'
           AND (workitem_id LIKE '__reflect__:%' OR workitem_id LIKE '__fail_reflect__:%' OR workitem_id LIKE '__merge__:%')
         LIMIT 1`,
        [tenant, targetMemberId],
      )
    ).rowCount;
    if (targetEvoBusy) {
      deferred += 1;
      continue;
    }

    // Defer if any source member still has an unreleased binding (e.g., finishing reflection) so we read its final skills/notes
    const sourceBusy = sourceIds.length
      ? (
          await runtime.db.query(
            `SELECT 1 FROM bindings
             WHERE tenant_id=$1 AND member_id=ANY($2::text[]) AND state<>'released'
             LIMIT 1`,
            [tenant, sourceIds],
          )
        ).rowCount
      : 0;
    if (sourceBusy) {
      deferred += 1;
      continue;
    }

    // Re-read latest project projection before revising plan (multiple groups in same tick share the project)
    const freshProj = (
      await runtime.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])
    ).rows[0];
    if (!freshProj?.data) {
      deferred += 1;
      continue;
    }
    const projData = freshProj.data as ProjectProjection;
    const planned = planReservedWorkitem(projData.workitems ?? [], {
      id: mergeWorkitemId,
      title: `合岗交接与能力晋升（${groupId.slice(0, 8)}）`,
      meta: {
        role_expectation: roleExpectation,
        description: `阅读交接目录 handover/ 中同事在过去真实工作中沉淀的技能与工作笔记，对照 Leader 对你未来角色的期望自主筛选并融入你的技能、笔记与对外画像（严禁脱离已有内容凭空自创）。`,
        acceptance_criteria: ['阅读交接资料并自主完成经验吸收与画像更新'],
      },
    });
    if (planned.changed) {
      const revCmd = await runtime.submit(
        laneActor(tenant, projectId),
        projectId,
        { kind: 'RevisePlan', payload: { workitems: planned.workitems } },
        `merge-workitem:${projectId}:${groupId}:r${planned.revision}`,
      );
      const status = await awaitCommandSettled(runtime, tenant, String(revCmd.id), options.owner);
      if (status !== 'confirmed') {
        deferred += 1;
        continue;
      }
    }

    let lane: DbRow | null = null;
    try {
      lane = await runtime.claimLeader(a, projectId, options.owner, options.leaseMs ?? 30000, 'decision');
      const attempt = await runtime.assign(a, projectId, {
        member_id: targetMemberId,
        workitem_id: mergeWorkitemId,
        work_revision: planned.revision,
        holder: options.owner,
        leader_epoch: Number(lane.epoch),
        request_id: `merge-assign:${groupId}`,
      });
      await runtime.finishLeader(a, projectId, options.owner, Number(lane.epoch), String(lane.mailbox_cursor));
      lane = null;

      await runtime.db.transaction(async (c: PoolClient) => {
        await c.query(
          `UPDATE member_merge_groups
           SET status='running', merge_workitem_id=$3, merge_attempt_id=$4, updated_at=clock_timestamp()
           WHERE tenant_id=$1 AND id=$2 AND status='pending'`,
          [tenant, groupId, mergeWorkitemId, String(attempt.id)],
        );
        await appendEvent(c, a, projectId, 'team_merge_group_scheduled', {
          group_id: groupId,
          merge_workitem_id: mergeWorkitemId,
          merge_attempt_id: String(attempt.id),
          target_member_id: targetMemberId,
          source_member_ids: sourceIds,
        });
      });
      scheduled += 1;
    } catch (error) {
      if (lane) await runtime.finishLeader(a, projectId, options.owner, Number(lane.epoch), String(lane.mailbox_cursor)).catch(() => {});
      if (
        error instanceof DomainError &&
        (['concurrency_budget_exhausted', 'evolution_member_busy', 'reflection_member_busy'].includes(error.code) ||
          STALE_TURN_CODES.has(error.code))
      ) {
        deferred += 1;
        continue;
      }
      throw error;
    }
  }

  return { scheduled, deferred };
}

export async function settleTeamMerges(
  runtime: Pick<TeamMergeRuntime, 'db'>,
  options: { owner: string; tenant?: string },
): Promise<number> {
  const personas = new PersonaStore(runtime.db);
  const rows = (
    await runtime.db.query(
      `SELECT g.tenant_id, g.id AS group_id, g.team_id, g.project_id, g.target_member_id, g.source_member_ids,
              a.id AS attempt_id, a.phase
       FROM member_merge_groups g
       JOIN attempts a ON a.tenant_id=g.tenant_id AND a.id=g.merge_attempt_id
       WHERE ($1::text IS NULL OR g.tenant_id=$1)
         AND g.status='running'
         AND NOT a.writable
         AND a.phase IN ('succeeded', 'failed', 'cancelled')
       ORDER BY g.created_at ASC
       LIMIT 30`,
      [options.tenant ?? null],
    )
  ).rows;

  let settled = 0;
  for (const row of rows) {
    const tenant = String(row.tenant_id);
    const groupId = String(row.group_id);
    const teamId = String(row.team_id);
    const projectId = String(row.project_id);
    const attemptId = String(row.attempt_id);
    const phase = String(row.phase);
    const a: Audit = { tenant, actor: options.owner, correlation: `settle-merge:${groupId}` };

    if (phase === 'succeeded') {
      const res = await personas.completeMergeHandoverGroup(a, { groupId, mergeAttemptId: attemptId });
      if (res.status === 'deferred_busy') continue;
      await runtime.db.transaction((c: PoolClient) =>
        appendEvent(c, a, projectId, 'team_merge_group_completed', {
          group_id: groupId,
          merge_attempt_id: attemptId,
          target_member_id: res.target_member_id,
          target_rank_before: res.target_rank_before,
          target_rank_after: res.target_rank_after,
          retired_source_ids: res.retired_source_ids,
          archived_skills_count: res.archived_skills_count,
          archived_notes_count: res.archived_notes_count,
        }),
      );
      await maybeResyncGlobalBaselineAfterMerges(runtime.db, personas, a, projectId, teamId);
      settled += 1;
    } else {
      await personas.failMergeHandoverGroup(a, {
        groupId,
        mergeAttemptId: attemptId,
        errorMessage: `merge_attempt_${phase}`,
      });
      await runtime.db.transaction((c: PoolClient) =>
        appendEvent(c, a, projectId, 'team_merge_group_failed', {
          group_id: groupId,
          merge_attempt_id: attemptId,
          phase,
          target_member_id: String(row.target_member_id),
          source_member_ids: Array.isArray(row.source_member_ids) ? row.source_member_ids.map(String) : [],
        }),
      );
      await maybeResyncGlobalBaselineAfterMerges(runtime.db, personas, a, projectId, teamId);
      settled += 1;
    }
  }

  return settled;
}
