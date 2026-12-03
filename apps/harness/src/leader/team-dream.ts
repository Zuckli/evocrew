/**
 * Nighttime Team Dream Consolidation Loop (WBS-8.2).
 *
 * Inspired by two-stage memory consolidation (NREM deterministic filtering + REM active synthesis):
 * After `__leader_deliver__` publishes `project_delivery_published`:
 *   1. NREM Deterministic Filter (zero LLM tokens):
 *      Checks incremental friction since the project's last dream event (`replan_count`, `rework_count`,
 *      `failure_count`), the team's active `ephemeral_fork` clones, and `projects_since_last_dream` cadence (every 3 projects).
 *      If zero friction, zero ephemeral forks, and below cadence -> increments counter and records `team_dream_skipped`.
 *   2. REM Consolidation (`__team_dream__` on Team Leader):
 *      Assembles a compact `dream_digest` (friction log + skill evolutions + fork ancestry) and runs
 *      the Leader with `view_team_skill`, `manage_team_playbook`, `harmonize_member_skill`,
 *      `consolidate_fork_member`, and `complete_team_dream`.
 */
import { PersonaStore, appendEvent, type Audit, type Database, type DbRow, type PoolClient } from '@harness/db';
import { DomainError } from '@harness/domain';
import type { Actor, CommandInput, ProjectProjection } from '@harness/contracts';
import { TEAM_DREAM_WORKITEM_ID } from './activation.js';
import { awaitCommandSettled } from './command.js';
import { STALE_TURN_CODES, planReservedWorkitem } from './reserved-workitem.js';

export const TEAM_DREAM_CADENCE_PROJECTS = 3;

export interface TeamDreamRuntime {
  db: Database;
  submit(actor: Actor, projectId: string, input: CommandInput, key: string): Promise<DbRow>;
  processOne(owner: string): Promise<boolean>;
  claimLeader(a: Audit, projectId: string, holder: string, ttlMs: number, slot?: 'decision' | 'direct_execution'): Promise<DbRow>;
  finishLeader(a: Audit, projectId: string, holder: string, epoch: number, cursor: string): Promise<void>;
  assign(a: Audit, projectId: string, input: { member_id: string; workitem_id: string; work_revision: number; holder: string; leader_epoch: number; request_id: string }): Promise<DbRow>;
}

const laneActor = (tenant: string, projectId: string): Actor => ({
  tenant,
  id: 'team-dream-lane',
  role: 'user',
  projects: [projectId],
  canApprove: false,
});

export async function buildTeamDreamDigest(
  q: { query: (sql: string, values?: unknown[]) => Promise<{ rows: DbRow[] }> },
  tenant: string,
  projectId: string,
  teamId: string,
  afterSeq = 0,
): Promise<Record<string, unknown>> {
  const pbRow = (
    await q.query(
      'SELECT playbook_md, shared_assets, projects_since_last_dream FROM team_playbooks WHERE tenant_id=$1 AND team_id=$2',
      [tenant, teamId],
    )
  ).rows[0];
  const playbookMd = String(pbRow?.playbook_md ?? '');
  const sharedAssets = (pbRow?.shared_assets && typeof pbRow.shared_assets === 'object' ? pbRow.shared_assets : {}) as Record<string, unknown>;

  const replanRows = (
    await q.query(
      `SELECT seq, data->>'plan_revision' AS plan_rev, data->>'rationale' AS rationale
       FROM project_events
       WHERE tenant_id=$1 AND project_id=$2 AND kind='plan.recorded' AND seq>$3
       ORDER BY seq ASC`,
      [tenant, projectId, afterSeq],
    )
  ).rows;
  const replans = (afterSeq === 0 ? replanRows.slice(1) : replanRows).map(r => ({
    plan_revision: Number(r.plan_rev ?? 0),
    rationale_excerpt: String(r.rationale ?? '').slice(0, 500),
  }));

  const reworkRows = (
    await q.query(
      `SELECT data->>'work_item_id' AS workitem_id, data->>'reason' AS reason
       FROM project_events
       WHERE tenant_id=$1 AND project_id=$2 AND kind='leader_review' AND data->>'decision'='rework' AND seq>$3
       ORDER BY seq ASC`,
      [tenant, projectId, afterSeq],
    )
  ).rows.map(r => ({
    workitem_id: String(r.workitem_id ?? ''),
    reason: String(r.reason ?? '').slice(0, 300),
  }));

  const failRows = (
    await q.query(
      `SELECT data->>'workitem_id' AS workitem_id,
              data->'report'->>'failure_category' AS category,
              data->'report'->>'root_cause' AS root_cause
       FROM project_events
       WHERE tenant_id=$1 AND project_id=$2 AND kind='worker_failure_reflection_completed' AND seq>$3
       ORDER BY seq ASC`,
      [tenant, projectId, afterSeq],
    )
  ).rows.map(r => ({
    workitem_id: String(r.workitem_id ?? ''),
    category: String(r.category ?? 'other'),
    root_cause: String(r.root_cause ?? '').slice(0, 300),
  }));

  const skillLedgerRows = (
    await q.query(
      `SELECT member_id, slug, action, diff_summary
       FROM member_skill_ledger
       WHERE tenant_id=$1 AND source_project_id=$2
       ORDER BY created_at ASC LIMIT 40`,
      [tenant, projectId],
    )
  ).rows.map(r => ({
    member_id: String(r.member_id),
    slug: String(r.slug),
    action: String(r.action),
    summary: String(r.diff_summary ?? ''),
  }));

  const memberRows = (
    await q.query(
      `SELECT m.id, m.parent_member_id, COALESCE(p.display_name, m.id) AS display_name,
              COALESCE(p.roster_tier, 'core') AS roster_tier, COALESCE(p.bio, '') AS bio,
              COALESCE(p.specialty_tags, '{}'::text[]) AS specialty_tags,
              EXISTS (SELECT 1 FROM bindings b WHERE b.tenant_id=m.tenant_id AND b.member_id=m.id AND b.state<>'released') AS occupied
       FROM members m
       LEFT JOIN member_profiles p ON p.tenant_id=m.tenant_id AND p.member_id=m.id
       WHERE m.tenant_id=$1 AND m.team_id=$2 AND m.role='member' AND m.lifecycle='active'
       ORDER BY m.created_at ASC`,
      [tenant, teamId],
    )
  ).rows;

  const memberIds = memberRows.map(r => String(r.id));
  const allSkills = memberIds.length
    ? (
        await q.query(
          "SELECT member_id, slug, description, category FROM member_skills WHERE tenant_id=$1 AND member_id=ANY($2::text[]) AND status='active' ORDER BY slug ASC",
          [tenant, memberIds],
        )
      ).rows
    : [];

  const skillsOf = (mid: string) =>
    allSkills
      .filter(s => String(s.member_id) === mid)
      .map(s => ({ slug: String(s.slug), category: String(s.category ?? 'general'), description: String(s.description) }));

  const coreMembers = memberRows
    .filter(r => r.roster_tier !== 'ephemeral_fork')
    .map(r => ({
      member_id: String(r.id),
      display_name: String(r.display_name),
      bio: String(r.bio),
      skills: skillsOf(String(r.id)),
    }));

  const ephemeralForks = memberRows
    .filter(r => r.roster_tier === 'ephemeral_fork')
    .map(r => ({
      member_id: String(r.id),
      parent_member_id: (r.parent_member_id as string | null) ?? null,
      display_name: String(r.display_name),
      occupied: Boolean(r.occupied),
      bio: String(r.bio),
      skills: skillsOf(String(r.id)),
    }));

  return {
    project_id: projectId,
    team_id: teamId,
    team_playbook: {
      chars_used: playbookMd.length,
      char_limit: 2000,
      content: playbookMd,
      shared_asset_paths: Object.keys(sharedAssets).sort(),
      projects_since_last_dream: Number(pbRow?.projects_since_last_dream ?? 0),
    },
    friction_summary: {
      replan_count: replans.length,
      replans,
      rework_count: reworkRows.length,
      reworks: reworkRows,
      failure_count: failRows.length,
      failures: failRows,
    },
    project_skill_evolutions: skillLedgerRows,
    core_members: coreMembers,
    ephemeral_forks: ephemeralForks,
  };
}

export async function tickTeamDreams(
  runtime: TeamDreamRuntime,
  options: { owner: string; tenant?: string; leaseMs?: number },
): Promise<{ scheduled: number; skipped: number }> {
  const personas = new PersonaStore(runtime.db);
  const candidates = (
    await runtime.db.query(
      `SELECT DISTINCT ON (e.tenant_id, e.project_id)
              e.tenant_id, e.project_id, e.seq AS delivery_seq, e.data->>'attempt_id' AS delivery_attempt_id,
              p.team_id, p.data AS project_data
       FROM project_events e
       JOIN project_projections p ON p.tenant_id=e.tenant_id AND p.id=e.project_id
       WHERE ($1::text IS NULL OR e.tenant_id=$1)
         AND e.kind='project_delivery_published'
         AND p.data->>'workspace_mode'='sandbox_v1'
         AND p.data->>'lifecycle'='active'
       ORDER BY e.tenant_id, e.project_id, e.seq DESC
       LIMIT 200`,
      [options.tenant ?? null],
    )
  ).rows;

  let scheduled = 0;
  let skipped = 0;

  for (const row of candidates) {
    const tenant = String(row.tenant_id);
    const projectId = String(row.project_id);
    const teamId = String(row.team_id);
    const deliveryAttemptId = String(row.delivery_attempt_id ?? '');
    if (!deliveryAttemptId) continue;

    // Skip if this delivery wave already completed, skipped, or failed its dream budget
    const alreadyHandled = (
      await runtime.db.query(
        `SELECT 1 FROM project_events
         WHERE tenant_id=$1 AND project_id=$2
           AND kind IN ('team_dream_completed', 'team_dream_skipped', 'team_dream_failed')
           AND data->>'source_delivery_attempt_id'=$3
         LIMIT 1`,
        [tenant, projectId, deliveryAttemptId],
      )
    ).rowCount;
    if (alreadyHandled) continue;

    // Wait until zero writable attempts remain on this project
    const activeAttempts = Number(
      (
        await runtime.db.query(
          `SELECT count(*)::int AS n FROM attempts a
           JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
           WHERE a.tenant_id=$1 AND b.project_id=$2 AND a.writable`,
          [tenant, projectId],
        )
      ).rows[0]?.n ?? 0,
    );
    if (activeAttempts > 0) continue;

    // Wait if an unsettled `__team_dream__` attempt is already waiting to be settled
    const unsettledDream = (
      await runtime.db.query(
        `SELECT a.id FROM attempts a
         JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
         WHERE a.tenant_id=$1 AND b.project_id=$2 AND b.workitem_id=$3
           AND a.phase IN ('succeeded', 'failed', 'cancelled')
           AND NOT EXISTS (
             SELECT 1 FROM project_events e
             WHERE e.tenant_id=a.tenant_id AND e.project_id=b.project_id
               AND e.kind IN ('team_dream_completed', 'team_dream_attempt_failed', 'team_dream_failed')
               AND e.data->>'attempt_id'=a.id
           )
         LIMIT 1`,
        [tenant, projectId, TEAM_DREAM_WORKITEM_ID],
      )
    ).rowCount;
    if (unsettledDream) continue;

    const lastDreamRow = (
      await runtime.db.query(
        `SELECT COALESCE(max(seq), 0)::bigint AS seq FROM project_events
         WHERE tenant_id=$1 AND project_id=$2 AND kind IN ('team_dream_completed', 'team_dream_skipped')`,
        [tenant, projectId],
      )
    ).rows[0];
    const afterSeq = Number(lastDreamRow?.seq ?? 0);

    const digestData = await buildTeamDreamDigest(runtime.db, tenant, projectId, teamId, afterSeq);
    const friction = digestData.friction_summary as { replan_count: number; rework_count: number; failure_count: number };
    const forks = digestData.ephemeral_forks as unknown[];
    const pbInfo = digestData.team_playbook as { projects_since_last_dream: number };

    const hasFriction = friction.replan_count > 0 || friction.rework_count > 0 || friction.failure_count > 0;
    const hasForks = forks.length > 0;
    const reachesCadence = pbInfo.projects_since_last_dream + 1 >= TEAM_DREAM_CADENCE_PROJECTS;

    const a: Audit = { tenant, actor: options.owner, correlation: `team-dream:${projectId}:${deliveryAttemptId}` };

    // NREM Fast-Path: Clean project with zero friction, zero ephemeral forks, and below 3-project cadence!
    if (!hasFriction && !hasForks && !reachesCadence) {
      await personas.recordTeamDreamOutcome(a, teamId, {
        mode: 'skipped_clean',
        projectId,
      });
      await runtime.db.transaction((c: PoolClient) =>
        appendEvent(c, a, projectId, 'team_dream_skipped', {
          source_delivery_attempt_id: deliveryAttemptId,
          reason: 'clean_run_below_cadence',
          projects_since_last_dream: pbInfo.projects_since_last_dream + 1,
        }),
      );
      skipped += 1;
      continue;
    }

    // REM Consolidation Path: schedule `__team_dream__` on Team Leader!
    const projData = row.project_data as ProjectProjection;
    const planned = planReservedWorkitem(projData.workitems ?? [], {
      id: TEAM_DREAM_WORKITEM_ID,
      title: 'Leader 团队做梦整编与编制归并',
      meta: {
        description: `复盘本项目协作摩擦（重规划 ${friction.replan_count} 次 / 返工 ${friction.rework_count} 次 / 异常 ${friction.failure_count} 次）与临时分身（${forks.length} 人），执行去方言修剪、更新 ≤2000 字团队公约并归并分身。`,
        acceptance_criteria: ['完成团队公约/技能去方言/分身归并整编并调用 complete_team_dream'],
      },
    });
    if (planned.changed) {
      const revCmd = await runtime.submit(
        laneActor(tenant, projectId),
        projectId,
        { kind: 'RevisePlan', payload: { workitems: planned.workitems } },
        `team-dream-workitem:${projectId}:${deliveryAttemptId}:r${planned.revision}`,
      );
      const status = await awaitCommandSettled(runtime, tenant, String(revCmd.id), options.owner);
      if (status !== 'confirmed') continue;
    }

    const teamRow = (await runtime.db.query('SELECT leader_id FROM teams WHERE tenant_id=$1 AND id=$2', [tenant, teamId])).rows[0];
    if (!teamRow?.leader_id) continue;

    let lane: DbRow | null = null;
    try {
      lane = await runtime.claimLeader(a, projectId, options.owner, options.leaseMs ?? 60000, 'direct_execution');
      const priorFailCount = Number(
        (
          await runtime.db.query(
            `SELECT count(*)::int AS n FROM project_events
             WHERE tenant_id=$1 AND project_id=$2 AND kind='team_dream_attempt_failed'
               AND data->>'source_delivery_attempt_id'=$3`,
            [tenant, projectId, deliveryAttemptId],
          )
        ).rows[0]?.n ?? 0,
      );
      const attempt = await runtime.assign(a, projectId, {
        member_id: String(teamRow.leader_id),
        workitem_id: TEAM_DREAM_WORKITEM_ID,
        work_revision: planned.revision,
        holder: options.owner,
        leader_epoch: Number(lane.epoch),
        request_id: `team-dream:${projectId}:${deliveryAttemptId}:try-${priorFailCount + 1}`,
      });
      await runtime.db.transaction((c: PoolClient) =>
        appendEvent(c, a, projectId, 'team_dream_attempt_created', {
          attempt_id: String(attempt.id),
          source_delivery_attempt_id: deliveryAttemptId,
          replan_count: friction.replan_count,
          rework_count: friction.rework_count,
          failure_count: friction.failure_count,
          ephemeral_fork_count: forks.length,
        }),
      );
      scheduled += 1;
    } catch (error) {
      if (lane) await runtime.finishLeader(a, projectId, options.owner, Number(lane.epoch), String(lane.mailbox_cursor)).catch(() => {});
      if (error instanceof DomainError && (['concurrency_budget_exhausted'].includes(error.code) || STALE_TURN_CODES.has(error.code))) continue;
      throw error;
    }
  }

  return { scheduled, skipped };
}

export async function settleTeamDreams(
  runtime: Pick<TeamDreamRuntime, 'db'>,
  options: { owner: string; tenant?: string },
): Promise<number> {
  const personas = new PersonaStore(runtime.db);
  const rows = (
    await runtime.db.query(
      `SELECT a.tenant_id, a.id AS attempt_id, a.phase, b.project_id, p.team_id
       FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       JOIN project_projections p ON p.tenant_id=b.tenant_id AND p.id=b.project_id
       WHERE ($1::text IS NULL OR a.tenant_id=$1)
         AND b.workitem_id=$2
         AND NOT a.writable
         AND a.phase IN ('succeeded', 'failed', 'cancelled')
         AND NOT EXISTS (
           SELECT 1 FROM project_events e
           WHERE e.tenant_id=a.tenant_id AND e.project_id=b.project_id
             AND e.kind IN ('team_dream_completed', 'team_dream_attempt_failed', 'team_dream_failed')
             AND e.data->>'attempt_id'=a.id
         )
       ORDER BY a.created_at ASC
       LIMIT 20`,
      [options.tenant ?? null, TEAM_DREAM_WORKITEM_ID],
    )
  ).rows;

  let settled = 0;
  for (const row of rows) {
    const tenant = String(row.tenant_id);
    const projectId = String(row.project_id);
    const teamId = String(row.team_id);
    const attemptId = String(row.attempt_id);
    const phase = String(row.phase);
    const a: Audit = { tenant, actor: options.owner, correlation: `settle-dream:${attemptId}` };

    const createdEvt = (
      await runtime.db.query(
        `SELECT data->>'source_delivery_attempt_id' AS deliv_id
         FROM project_events
         WHERE tenant_id=$1 AND project_id=$2 AND kind='team_dream_attempt_created' AND data->>'attempt_id'=$3
         ORDER BY seq DESC LIMIT 1`,
        [tenant, projectId, attemptId],
      )
    ).rows[0];
    const sourceDeliveryAttemptId = String(
      createdEvt?.deliv_id ??
        (
          await runtime.db.query(
            "SELECT data->>'attempt_id' AS aid FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind='project_delivery_published' ORDER BY seq DESC LIMIT 1",
            [tenant, projectId],
          )
        ).rows[0]?.aid ??
        '',
    );

    if (phase !== 'succeeded') {
      const priorFails = Number(
        (
          await runtime.db.query(
            `SELECT count(*)::int AS n FROM project_events
             WHERE tenant_id=$1 AND project_id=$2 AND kind='team_dream_attempt_failed'
               AND data->>'source_delivery_attempt_id'=$3`,
            [tenant, projectId, sourceDeliveryAttemptId],
          )
        ).rows[0]?.n ?? 0,
      );
      if (priorFails >= 1) {
        // Bounded retry: after 1 retry failure, record terminal `team_dream_failed` so delivery is never blocked forever
        await runtime.db.transaction((c: PoolClient) =>
          appendEvent(c, a, projectId, 'team_dream_failed', {
            attempt_id: attemptId,
            source_delivery_attempt_id: sourceDeliveryAttemptId,
            phase,
          }),
        );
      } else {
        await runtime.db.transaction((c: PoolClient) =>
          appendEvent(c, a, projectId, 'team_dream_attempt_failed', {
            attempt_id: attemptId,
            source_delivery_attempt_id: sourceDeliveryAttemptId,
            phase,
          }),
        );
      }
      settled += 1;
      continue;
    }

    const doneEvt = (
      await runtime.db.query(
        "SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='team_dream.completed' ORDER BY local_seq DESC LIMIT 1",
        [tenant, attemptId],
      )
    ).rows[0];
    const summary = String((doneEvt?.payload as { summary?: unknown } | undefined)?.summary ?? '已完成团队做梦整编。');

    await personas.recordTeamDreamOutcome(a, teamId, {
      mode: 'completed',
      projectId,
      attemptId,
      summary,
    });
    await runtime.db.transaction((c: PoolClient) =>
      appendEvent(c, a, projectId, 'team_dream_completed', {
        attempt_id: attemptId,
        source_delivery_attempt_id: sourceDeliveryAttemptId,
        summary,
      }),
    );
    settled += 1;
  }

  return settled;
}
