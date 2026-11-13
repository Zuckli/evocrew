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
import { MAX_ACTIVE_SKILLS_PER_MEMBER, PersonaStore, appendEvent, type Audit, type Database, type DbRow, type PoolClient } from '@harness/db';
import { DomainError, formatRankTierLabel, rankTier } from '@harness/domain';
import type { Actor, CommandInput, ProjectProjection } from '@harness/contracts';
import { TEAM_DREAM_WORKITEM_ID } from './activation.js';
import { awaitCommandSettled } from './command.js';
import {
  GLOBAL_ORG_DREAM_CORE_DELTA,
  GLOBAL_ORG_DREAM_MAX_COOLDOWN_PROJECTS,
  GLOBAL_ORG_DREAM_MIN_COOLDOWN_PROJECTS,
  buildProjectHealthReport,
  evaluateDreamTriggers,
  type ProjectHealthReport,
} from './health-report.js';
import { STALE_TURN_CODES, planReservedWorkitem } from './reserved-workitem.js';
import { maybeAutoRetireBlankSlate } from './self-evolution.js';

export const TEAM_DREAM_CADENCE_PROJECTS = Math.max(2, Number(process.env.TEAM_DREAM_CADENCE_PROJECTS ?? 5) || 5);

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
      'SELECT playbook_md, shared_assets, projects_since_last_dream, COALESCE(last_global_dream_core_baseline, 0) AS last_global_dream_core_baseline, COALESCE(projects_since_last_global_dream, 0) AS projects_since_last_global_dream FROM team_playbooks WHERE tenant_id=$1 AND team_id=$2',
      [tenant, teamId],
    )
  ).rows[0];
  const playbookMd = String(pbRow?.playbook_md ?? '');
  const sharedAssets = (pbRow?.shared_assets && typeof pbRow.shared_assets === 'object' ? pbRow.shared_assets : {}) as Record<string, unknown>;
  const lastGlobalDreamCoreBaseline = Number(pbRow?.last_global_dream_core_baseline ?? 0);
  const projectsSinceLastGlobalDream = Number(pbRow?.projects_since_last_global_dream ?? 0);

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
         AND COALESCE(data->'report'->>'failure_category', '') <> 'infra_lease_expired'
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
              COALESCE(p.roster_tier, 'core') AS roster_tier,
              COALESCE(p.is_blank_slate, true) AS is_blank_slate,
              COALESCE(p.rank_level, 1) AS rank_level,
              COALESCE(p.bio, '') AS bio,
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
          `SELECT member_id, slug, description, category, use_count, pinned, locked, skill_md, source_project_id, created_at, updated_at
           FROM member_skills
           WHERE tenant_id=$1 AND member_id=ANY($2::text[]) AND status='active'
           ORDER BY use_count DESC, updated_at DESC, slug ASC`,
          [tenant, memberIds],
        )
      ).rows
    : [];

  const healthReport = await buildProjectHealthReport(q, tenant, projectId, teamId, afterSeq);
  const participantSet = new Set(healthReport.member_diagnostics.map(d => d.member_id));

  const compactSkillsOf = (mid: string) =>
    allSkills
      .filter(s => String(s.member_id) === mid)
      .map(s => ({
        slug: String(s.slug),
        cat: String(s.category ?? 'general'),
        chars: String(s.skill_md ?? '').length,
        ...(Boolean(s.pinned) ? { pinned: true } : {}),
        ...(Boolean(s.locked) ? { locked: true } : {}),
        desc: String(s.description ?? '').slice(0, 60),
      }));

  // Members whose earliest active skill originated in THIS project graduated to `core` in this project.
  const earliestSkillProjectByMember = new Map<string, { projectId: string | null; ts: number }>();
  for (const s of allSkills) {
    const mid = String(s.member_id);
    const ts = new Date(String(s.created_at)).getTime();
    const prev = earliestSkillProjectByMember.get(mid);
    if (!prev || ts < prev.ts) {
      earliestSkillProjectByMember.set(mid, {
        projectId: s.source_project_id ? String(s.source_project_id) : null,
        ts,
      });
    }
  }

  const coreMembers = memberRows
    .filter(r => r.roster_tier !== 'ephemeral_fork')
    .map(r => {
      const mid = String(r.id);
      const skills = compactSkillsOf(mid);
      const isBlank = Boolean(r.is_blank_slate);
      const normalizedTier = r.roster_tier === 'reserve' || isBlank ? 'reserve' : 'core';
      const level = Math.max(1, Number(r.rank_level ?? 1) || 1);
      const graduatedHere =
        normalizedTier === 'core' &&
        participantSet.has(mid) &&
        earliestSkillProjectByMember.get(mid)?.projectId === projectId;
      return {
        member_id: mid,
        display_name: String(r.display_name),
        roster_tier: normalizedTier,
        // STRICT VISIBILITY RULE: Leader ONLY sees `rank_tier` ("1段" / "2段"), NEVER sublevel (`1-1`..`1-3`).
        ...(normalizedTier === 'core' ? { rank_tier: rankTier(level), rank_tier_label: formatRankTierLabel(level) } : {}),
        participated_in_this_project: participantSet.has(mid),
        graduated_in_this_project: graduatedHere,
        bio: String(r.bio).slice(0, 180),
        active_skill_count: skills.length,
        skill_slot_limit: MAX_ACTIVE_SKILLS_PER_MEMBER,
        skills,
      };
    });

  // Legacy ephemeral forks (if any remain from pre-v2.4 data)
  const ephemeralForks = memberRows
    .filter(r => r.roster_tier === 'ephemeral_fork')
    .map(r => ({
      member_id: String(r.id),
      parent_member_id: (r.parent_member_id as string | null) ?? null,
      display_name: String(r.display_name),
      occupied: Boolean(r.occupied),
      bio: String(r.bio).slice(0, 160),
      delta_skills: compactSkillsOf(String(r.id)),
    }));

  const activeCoreCount = coreMembers.filter(m => m.roster_tier === 'core').length;
  const activeReserveCount = coreMembers.filter(m => m.roster_tier === 'reserve').length;
  const newlyGraduatedCount = coreMembers.filter(m => m.graduated_in_this_project).length;
  const netNewCoreSinceGlobal = activeCoreCount - lastGlobalDreamCoreBaseline;
  const projectsInclCurrentGlobal = projectsSinceLastGlobalDream + 1;
  const dreamMode: 'project_dream' | 'global_org_dream' =
    (projectsInclCurrentGlobal >= GLOBAL_ORG_DREAM_MIN_COOLDOWN_PROJECTS &&
      netNewCoreSinceGlobal >= GLOBAL_ORG_DREAM_CORE_DELTA) ||
    projectsInclCurrentGlobal >= GLOBAL_ORG_DREAM_MAX_COOLDOWN_PROJECTS
      ? 'global_org_dream'
      : 'project_dream';

  // Priority-ordered layout: dream_mode, objective health report, roster overview, friction, playbook, roster
  return {
    project_id: projectId,
    team_id: teamId,
    dream_mode: dreamMode,
    project_health_report: healthReport,
    roster_overview: {
      core_count: activeCoreCount,
      reserve_count: activeReserveCount,
      last_global_dream_core_baseline: lastGlobalDreamCoreBaseline,
      net_new_core_since_global_dream: netNewCoreSinceGlobal,
      projects_since_last_global_dream: projectsSinceLastGlobalDream,
      newly_graduated_in_project_count: newlyGraduatedCount,
      ...(ephemeralForks.length > 0 ? { ephemeral_fork_count: ephemeralForks.length } : {}),
    },
    ...(ephemeralForks.length > 0 ? { ephemeral_forks: ephemeralForks } : {}),
    friction_summary: {
      replan_count: replans.length,
      replans,
      rework_count: reworkRows.length,
      reworks: reworkRows,
      failure_count: failRows.length,
      failures: failRows,
    },
    project_skill_evolutions: {
      phase: 'post_delivery_async_reflection',
      note: '以下均为项目结项交付后的异步反思产出。',
      events: skillLedgerRows.slice(0, 30),
    },
    team_playbook: {
      chars_used: playbookMd.length,
      char_limit: 2000,
      content: playbookMd,
      shared_asset_paths: Object.keys(sharedAssets).sort(),
      projects_since_last_dream: Number(pbRow?.projects_since_last_dream ?? 0),
    },
    core_members: coreMembers,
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

    const a: Audit = { tenant, actor: options.owner, correlation: `team-dream:${projectId}:${deliveryAttemptId}` };

    // Sweep any on-demand blank-slate members from this project that have no pending reflection, 0 active skills, and 0 open bindings (e.g., failed & reassigned workers).
    const leftoverBlanks = (
      await runtime.db.query(
        `SELECT DISTINCT b.member_id
         FROM bindings b
         JOIN members m ON m.tenant_id=b.tenant_id AND m.id=b.member_id
         LEFT JOIN member_profiles p ON p.tenant_id=m.tenant_id AND p.member_id=m.id
         WHERE b.tenant_id=$1 AND b.project_id=$2 AND b.role='member'
           AND m.lifecycle='active' AND COALESCE(p.is_blank_slate, true) = true
           AND NOT EXISTS (
             SELECT 1 FROM project_events pe
             WHERE pe.tenant_id=b.tenant_id AND pe.project_id=b.project_id
               AND pe.kind='leader_review' AND pe.data->>'decision'='accept'
               AND pe.data->>'attempt_id' IN (
                 SELECT att.id FROM attempts att
                 WHERE att.tenant_id=b.tenant_id AND att.binding_id=b.id AND att.binding_generation=b.generation
               )
               AND NOT EXISTS (
                 SELECT 1 FROM project_events r
                 WHERE r.tenant_id=pe.tenant_id AND r.project_id=pe.project_id
                   AND r.kind IN ('worker_reflection_completed', 'worker_reflection_skipped')
                   AND r.data->>'source_attempt_id'=pe.data->>'attempt_id'
               )
           )`,
        [tenant, projectId],
      )
    ).rows;
    for (const lb of leftoverBlanks) {
      await maybeAutoRetireBlankSlate(runtime.db, a, String(lb.member_id), {
        projectId,
        requestKeySuffix: `project-sweep:${deliveryAttemptId}`,
      }).catch(() => {});
    }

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
    const forks = (Array.isArray(digestData.ephemeral_forks) ? digestData.ephemeral_forks : []) as unknown[];
    const pbInfo = digestData.team_playbook as { projects_since_last_dream: number };
    const rosterOverview = digestData.roster_overview as {
      core_count: number;
      reserve_count?: number;
      last_global_dream_core_baseline: number;
      projects_since_last_global_dream: number;
      newly_graduated_in_project_count: number;
    };
    const healthReport = digestData.project_health_report as ProjectHealthReport;

    const triggerEval = evaluateDreamTriggers(healthReport, {
      ephemeralForkCount: forks.length,
      projectsSinceLastDream: pbInfo.projects_since_last_dream,
      cadenceProjects: TEAM_DREAM_CADENCE_PROJECTS,
      activeCoreCount: rosterOverview.core_count,
      lastGlobalDreamCoreBaseline: rosterOverview.last_global_dream_core_baseline,
      globalOrgDreamCoreDelta: GLOBAL_ORG_DREAM_CORE_DELTA,
      projectsSinceLastGlobalDream: rosterOverview.projects_since_last_global_dream,
      globalOrgDreamMinCooldown: GLOBAL_ORG_DREAM_MIN_COOLDOWN_PROJECTS,
      globalOrgDreamMaxCooldown: GLOBAL_ORG_DREAM_MAX_COOLDOWN_PROJECTS,
      newlyGraduatedInProject: rosterOverview.newly_graduated_in_project_count,
    });
    const forcePostMortem = ['1', 'true', 'yes'].includes(
      String(process.env.TEAM_DREAM_ALWAYS_POST_MORTEM ?? '').trim().toLowerCase(),
    );

    // NREM Fast-Path: Clean project with zero triggers and below cadence!
    if (!forcePostMortem && !triggerEval.should_trigger) {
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

    // REM Team Dream Consolidation Path (`__team_dream__` on Team Leader)
    const dreamMode = triggerEval.dream_mode;
    const triggerLabels = forcePostMortem ? [...triggerEval.triggers, 'always_post_mortem'] : [...triggerEval.triggers];
    const projData = row.project_data as ProjectProjection;
    const isGlobal = dreamMode === 'global_org_dream';
    const planned = planReservedWorkitem(projData.workitems ?? [], {
      id: TEAM_DREAM_WORKITEM_ID,
      title: isGlobal ? 'Leader 全局组织整编（Global Org Dream）' : 'Leader 结项团队整编（Project Dream）',
      meta: {
        description: isGlobal
          ? `本轮为【全局组织整编（global_org_dream）】（当前常驻专才 ${rosterOverview.core_count} 人 / 储备池 ${rosterOverview.reserve_count ?? 0} 人，较上次全局整编净增 ${rosterOverview.core_count - rosterOverview.last_global_dream_core_baseline} 人，已历经 ${rosterOverview.projects_since_last_global_dream + 1} 个项目；本轮业务项 ${healthReport.business_workitem_count} / 返工 ${friction.rework_count} / 异常 ${friction.failure_count}）：审视全队组织图谱与本轮健康报告，完全自主判断是否需要维持现状、将窄域低频专才降入储备池（move_to_reserve）、发起合岗交接（plan_merge_handover，注意 role_expectation 只写单一清晰长期角色，严禁堆砌“承接A/B/C”大满贯清单且勿强求接收方全盘保留退役同事内容）、整理超长技能或微调公约；团队没有人数上限，0 合并完全合理，最后调用 complete_team_dream 收口。`
          : `本轮为【结项团队整编（project_dream）】（本轮业务项 ${healthReport.business_workitem_count} / 上阵 ${healthReport.active_worker_count} 人 / 新毕业专才 ${rosterOverview.newly_graduated_in_project_count} 人 / 返工 ${friction.rework_count} / 异常 ${friction.failure_count}，触发信号：${triggerLabels.join(', ') || 'manual'}）：聚焦本轮上阵与新毕业专才的表现及全队名片，自主判断是否需要对高度重叠成员立即合岗（plan_merge_handover，仅写清晰单一长期角色、鼓励接收方做减法）、将冷门窄域专才移入储备池（move_to_reserve）、整理超长技能或微调公约；无需改动则直接轻量收口，最后调用 complete_team_dream 结束。`,
        acceptance_criteria: ['自主决定是否调整团队并调用 complete_team_dream 收口'],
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
          dream_mode: dreamMode,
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
        `SELECT data->>'source_delivery_attempt_id' AS deliv_id, data->>'dream_mode' AS dream_mode
         FROM project_events
         WHERE tenant_id=$1 AND project_id=$2 AND kind='team_dream_attempt_created' AND data->>'attempt_id'=$3
         ORDER BY seq DESC LIMIT 1`,
        [tenant, projectId, attemptId],
      )
    ).rows[0];
    const dreamMode: 'project_dream' | 'global_org_dream' =
      createdEvt?.dream_mode === 'global_org_dream' ? 'global_org_dream' : 'project_dream';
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
    const donePayload = (doneEvt?.payload ?? {}) as { summary?: unknown; team_adjustment_needed?: unknown };
    const summary = String(donePayload.summary ?? '已完成结项团队整编。');
    const teamAdjustmentNeeded = typeof donePayload.team_adjustment_needed === 'boolean' ? donePayload.team_adjustment_needed : undefined;

    await personas.recordTeamDreamOutcome(a, teamId, {
      mode: 'completed',
      projectId,
      attemptId,
      summary,
      dreamMode,
    });
    await runtime.db.transaction((c: PoolClient) =>
      appendEvent(c, a, projectId, 'team_dream_completed', {
        attempt_id: attemptId,
        source_delivery_attempt_id: sourceDeliveryAttemptId,
        dream_mode: dreamMode,
        summary,
        ...(teamAdjustmentNeeded !== undefined ? { team_adjustment_needed: teamAdjustmentNeeded } : {}),
      }),
    );
    settled += 1;
  }

  return settled;
}
