/**
 * Objective Project Health Report & Skill Diagnostics.
 *
 * Architectural boundary:
 *   - NEVER injected into planning-time staffing cards, `inspect_member_dossier`, or `worker_reflection`.
 *   - EXCLUSIVELY provided to Post-Mortem Team Dream (`buildProjectHealthReport`).
 *   - `member_diagnostics` ONLY covers members who actively participated in THIS project (zero idle-streak flags).
 *   - Intentionally reports ONLY collaboration quality & skill health (no wall-clock, latency, concurrency, serial-ratio, or tool-call telemetry).
 */
import type { DbRow } from '@harness/db';
import type { ManifestSkillUtilityFeedback } from '@harness/contracts';

export interface QueryLike {
  query: (sql: string, values?: unknown[]) => Promise<{ rows: DbRow[] }>;
}

// Hermes progressive-disclosure skill watermarks (v2.5):
// - 10,000 chars: soft diagnostic watermark (flag for future modularization into `references/`)
// - 14,000 chars: Team Dream curation trigger (nudge Worker/Leader to split into concise SKILL.md + `references/`)
export const SKILL_BLOAT_DIAGNOSTIC_CHARS = Math.max(4000, Number(process.env.SKILL_BLOAT_DIAGNOSTIC_CHARS ?? 10000) || 10000);
export const SKILL_BLOAT_TRIGGER_CHARS = Math.max(SKILL_BLOAT_DIAGNOSTIC_CHARS, Number(process.env.SKILL_BLOAT_TRIGGER_CHARS ?? 14000) || 14000);

export interface MemberHealthDiagnostic {
  readonly member_id: string;
  readonly display_name: string;
  readonly roster_tier: 'reserve' | 'core' | 'ephemeral_fork';
  readonly project_workitems_handled: number;
  readonly project_attempts: number;
  readonly project_reworks: number;
  readonly project_failures: number;
  readonly team_history_projects: number;
  readonly team_history_workitems: number;
  readonly team_history_first_pass_rate: number | null;
  readonly anomaly_flags: readonly string[];
}

export interface SkillHealthDiagnostic {
  readonly member_id: string;
  readonly member_name: string;
  readonly slug: string;
  readonly name: string;
  readonly skill_md_chars: number;
  readonly use_count: number;
  readonly observed_attempts: number;
  readonly first_pass_rate: number | null;
  readonly locked: boolean;
  readonly pinned: boolean;
  readonly is_bloated: boolean;
}

export interface ProjectHealthReport {
  readonly project_id: string;
  readonly team_id: string;
  readonly business_workitem_count: number;
  readonly total_business_attempts: number;
  readonly active_worker_count: number;
  readonly first_pass_rate: number | null;
  readonly rework_count: number;
  readonly replan_count: number;
  readonly failure_count: number;
  readonly member_diagnostics: readonly MemberHealthDiagnostic[];
  readonly skill_diagnostics: readonly SkillHealthDiagnostic[];
}

export interface DreamTriggerEvaluation {
  readonly should_trigger: boolean;
  readonly dream_mode: 'project_dream' | 'global_org_dream';
  readonly triggers: readonly string[];
}

export const GLOBAL_ORG_DREAM_CORE_DELTA = Math.max(
  1,
  Number(process.env.GLOBAL_ORG_DREAM_CORE_DELTA ?? 5) || 5,
);
export const GLOBAL_ORG_DREAM_MIN_COOLDOWN_PROJECTS = Math.max(
  1,
  Number(process.env.GLOBAL_ORG_DREAM_MIN_COOLDOWN_PROJECTS ?? 4) || 4,
);
export const GLOBAL_ORG_DREAM_MAX_COOLDOWN_PROJECTS = Math.max(
  GLOBAL_ORG_DREAM_MIN_COOLDOWN_PROJECTS,
  Number(process.env.GLOBAL_ORG_DREAM_MAX_COOLDOWN_PROJECTS ?? 8) || 8,
);

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

const BUSINESS_WORKITEM_SQL_FILTER = `
  b.role = 'member'
  AND b.workitem_id NOT LIKE '__reflect__:%'
  AND b.workitem_id NOT LIKE '__fail_reflect__:%'
  AND b.workitem_id NOT LIKE '__merge__:%'
  AND b.workitem_id NOT IN ('__team_dream__', '__leader__', '__leader_plan__', '__leader_deliver__')
`;

/**
 * Computes per-skill quality diagnostics for a single Worker.
 */
export async function computeSkillUtilityFeedback(
  q: QueryLike,
  tenant: string,
  memberId: string,
): Promise<ManifestSkillUtilityFeedback[]> {
  const skillRows = (
    await q.query(
      `SELECT slug, name, use_count, skill_md
       FROM member_skills
       WHERE tenant_id=$1 AND member_id=$2 AND status='active'
       ORDER BY use_count DESC, updated_at DESC, slug ASC`,
      [tenant, memberId],
    )
  ).rows;
  if (skillRows.length === 0) return [];

  const usageRows = (
    await q.query(
      `WITH attempt_stats AS (
         SELECT a.id AS attempt_id,
                a.phase,
                EXISTS (
                  SELECT 1 FROM project_events pe
                  WHERE pe.tenant_id=a.tenant_id AND pe.project_id=b.project_id
                    AND pe.kind='leader_review'
                    AND pe.data->>'decision'='rework'
                    AND pe.data->>'attempt_id'=a.id
                ) AS reworked
         FROM attempts a
         JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
         WHERE a.tenant_id=$1 AND b.member_id=$2 AND ${BUSINESS_WORKITEM_SQL_FILTER}
       )
       SELECT DISTINCT
              COALESCE(we.payload->>'skill', we.payload->>'slug', we.payload->>'name') AS slug,
              s.attempt_id,
              s.phase,
              s.reworked
       FROM worker_events we
       JOIN attempt_stats s ON s.attempt_id = we.attempt_id
       WHERE we.tenant_id=$1
         AND we.kind IN ('tool.finished', 'skill.viewed')
         AND (
           (we.kind='tool.finished' AND we.payload->>'tool'='skill_view')
           OR we.kind='skill.viewed'
         )`,
      [tenant, memberId],
    )
  ).rows;

  const bySlug = new Map<string, { attempts: Set<string>; cleanPasses: number }>();
  for (const r of usageRows) {
    const slug = typeof r.slug === 'string' ? r.slug.trim().toLowerCase() : '';
    if (!slug) continue;
    let bucket = bySlug.get(slug);
    if (!bucket) {
      bucket = { attempts: new Set(), cleanPasses: 0 };
      bySlug.set(slug, bucket);
    }
    const aid = String(r.attempt_id);
    if (bucket.attempts.has(aid)) continue;
    bucket.attempts.add(aid);
    if (r.phase === 'succeeded' && !r.reworked) bucket.cleanPasses += 1;
  }

  return skillRows.map(sr => {
    const slug = String(sr.slug);
    const stats = bySlug.get(slug.toLowerCase());
    const observed = stats?.attempts.size ?? 0;
    return {
      slug,
      name: String(sr.name),
      skill_md_chars: String(sr.skill_md ?? '').length,
      use_count: Math.max(0, Number(sr.use_count ?? 0)),
      observed_attempts: observed,
      first_pass_rate: observed > 0 ? round3(stats!.cleanPasses / observed) : null,
    };
  });
}

/**
 * Builds the objective Project Health Report for Post-Mortem Team Dream consolidation.
 */
export async function buildProjectHealthReport(
  q: QueryLike,
  tenant: string,
  projectId: string,
  teamId: string,
  afterSeq = 0,
): Promise<ProjectHealthReport> {
  // 1. All business worker attempts on this project
  const projectAttempts = (
    await q.query(
      `SELECT a.id AS attempt_id,
              b.member_id,
              b.workitem_id,
              b.work_revision,
              a.phase
       FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       WHERE a.tenant_id=$1 AND b.project_id=$2 AND ${BUSINESS_WORKITEM_SQL_FILTER}
       ORDER BY a.created_at ASC`,
      [tenant, projectId],
    )
  ).rows;

  // 2. Friction counts for this project wave (sequential awaits so single-connection Tx clients never queue concurrently)
  const replanRows = await q.query(
    `SELECT DISTINCT COALESCE(data->>'plan_digest', seq::text) AS plan_key
     FROM project_events
     WHERE tenant_id=$1 AND project_id=$2 AND kind='plan.recorded' AND seq>$3`,
    [tenant, projectId, afterSeq],
  );
  const reworkRows = await q.query(
    `SELECT data->>'work_item_id' AS workitem_id, data->>'attempt_id' AS attempt_id
     FROM project_events
     WHERE tenant_id=$1 AND project_id=$2 AND kind='leader_review' AND data->>'decision'='rework' AND seq>$3`,
    [tenant, projectId, afterSeq],
  );
  const failRows = await q.query(
    `SELECT data->>'workitem_id' AS workitem_id, data->>'member_id' AS member_id
     FROM project_events
     WHERE tenant_id=$1 AND project_id=$2 AND kind='worker_failure_reflection_completed' AND seq>$3
       AND COALESCE(data->'report'->>'failure_category', '') <> 'infra_lease_expired'`,
    [tenant, projectId, afterSeq],
  );

  const replanCount = Math.max(0, afterSeq === 0 ? replanRows.rows.length - 1 : replanRows.rows.length);
  const reworkedAttemptIds = new Set(reworkRows.rows.map(r => String(r.attempt_id ?? '')).filter(Boolean));
  const reworkedWorkitemIds = new Set(reworkRows.rows.map(r => String(r.workitem_id ?? '')).filter(Boolean));

  // 3. Project-level collaboration quality & per-member aggregation
  const workitemAttemptCount = new Map<string, number>();
  const workitemFirstAttemptFailedOrReworked = new Set<string>();
  const perMemberProj = new Map<
    string,
    {
      workitems: Set<string>;
      attempts: number;
      reworks: number;
      failures: number;
    }
  >();

  for (const r of projectAttempts) {
    const aid = String(r.attempt_id);
    const mid = String(r.member_id);
    const wid = String(r.workitem_id);

    const prevCount = workitemAttemptCount.get(wid) ?? 0;
    workitemAttemptCount.set(wid, prevCount + 1);
    if (reworkedAttemptIds.has(aid) || r.phase === 'failed' || r.phase === 'cancelled') {
      workitemFirstAttemptFailedOrReworked.add(wid);
    }

    let mStat = perMemberProj.get(mid);
    if (!mStat) {
      mStat = { workitems: new Set(), attempts: 0, reworks: 0, failures: 0 };
      perMemberProj.set(mid, mStat);
    }
    mStat.workitems.add(wid);
    mStat.attempts += 1;
    if (reworkedAttemptIds.has(aid)) mStat.reworks += 1;
    if (r.phase === 'failed' || r.phase === 'cancelled') mStat.failures += 1;
  }

  for (const wid of reworkedWorkitemIds) {
    workitemFirstAttemptFailedOrReworked.add(wid);
  }

  const businessWorkitemCount = workitemAttemptCount.size;
  const firstPassWorkitems = Math.max(0, businessWorkitemCount - workitemFirstAttemptFailedOrReworked.size);
  const firstPassRate = businessWorkitemCount > 0 ? round3(firstPassWorkitems / businessWorkitemCount) : null;

  // 4. Active team roster & cross-project historical member quality diagnostics
  const memberRows = (
    await q.query(
      `SELECT m.id, COALESCE(p.display_name, m.id) AS display_name,
              COALESCE(p.roster_tier, 'core') AS roster_tier
       FROM members m
       LEFT JOIN member_profiles p ON p.tenant_id=m.tenant_id AND p.member_id=m.id
       WHERE m.tenant_id=$1 AND m.team_id=$2 AND m.role='member' AND m.lifecycle='active'
       ORDER BY m.created_at ASC`,
      [tenant, teamId],
    )
  ).rows;
  const activeMemberIds = memberRows.map(r => String(r.id));
  const participantMemberIds = activeMemberIds.filter(mid => perMemberProj.has(mid));

  const historyRows = participantMemberIds.length
    ? (
        await q.query(
          `SELECT b.member_id,
                  b.project_id,
                  b.workitem_id,
                  a.id AS attempt_id,
                  a.phase,
                  EXISTS (
                    SELECT 1 FROM project_events pe
                    WHERE pe.tenant_id=a.tenant_id AND pe.project_id=b.project_id
                      AND pe.kind='leader_review'
                      AND pe.data->>'decision'='rework'
                      AND pe.data->>'work_item_id'=b.workitem_id
                  ) AS had_rework
           FROM attempts a
           JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
           JOIN project_projections p ON p.tenant_id=b.tenant_id AND p.id=b.project_id
           WHERE a.tenant_id=$1 AND p.team_id=$2 AND b.member_id=ANY($3::text[]) AND ${BUSINESS_WORKITEM_SQL_FILTER}`,
          [tenant, teamId, participantMemberIds],
        )
      ).rows
    : [];

  const historyByMember = new Map<
    string,
    { projects: Set<string>; workitems: Map<string, boolean> }
  >();
  for (const hr of historyRows) {
    const mid = String(hr.member_id);
    const pid = String(hr.project_id);
    const wkKey = `${pid}:${String(hr.workitem_id)}`;
    let bucket = historyByMember.get(mid);
    if (!bucket) {
      bucket = { projects: new Set(), workitems: new Map() };
      historyByMember.set(mid, bucket);
    }
    bucket.projects.add(pid);
    const clean = hr.phase === 'succeeded' && !hr.had_rework;
    const prev = bucket.workitems.get(wkKey);
    bucket.workitems.set(wkKey, prev === undefined ? clean : prev && clean);
  }

  // 5. Team-wide skill diagnostics (exact Unicode char count + use_count + observed quality; avoids SQL_ASCII byte inflation)
  const skillRows = activeMemberIds.length
    ? (
        await q.query(
          `SELECT ms.member_id, ms.slug, ms.name, ms.use_count, ms.pinned, ms.locked, ms.skill_md
           FROM member_skills ms
           WHERE ms.tenant_id=$1 AND ms.member_id=ANY($2::text[]) AND ms.status='active'
           ORDER BY ms.use_count ASC, ms.slug ASC`,
          [tenant, activeMemberIds],
        )
      ).rows
    : [];

  const memberNameMap = new Map(memberRows.map(r => [String(r.id), String(r.display_name)]));
  const teamSkillUsageRows = activeMemberIds.length
    ? (
        await q.query(
          `WITH attempt_stats AS (
             SELECT a.id AS attempt_id,
                    b.member_id,
                    a.phase,
                    EXISTS (
                      SELECT 1 FROM project_events pe
                      WHERE pe.tenant_id=a.tenant_id AND pe.project_id=b.project_id
                        AND pe.kind='leader_review'
                        AND pe.data->>'decision'='rework'
                        AND pe.data->>'attempt_id'=a.id
                    ) AS reworked
             FROM attempts a
             JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
             JOIN project_projections p ON p.tenant_id=b.tenant_id AND p.id=b.project_id
             WHERE a.tenant_id=$1 AND p.team_id=$2 AND b.member_id=ANY($3::text[]) AND ${BUSINESS_WORKITEM_SQL_FILTER}
           )
           SELECT DISTINCT
                  s.member_id,
                  COALESCE(we.payload->>'skill', we.payload->>'slug', we.payload->>'name') AS slug,
                  s.attempt_id,
                  s.phase,
                  s.reworked
           FROM worker_events we
           JOIN attempt_stats s ON s.attempt_id = we.attempt_id
           WHERE we.tenant_id=$1
             AND we.kind IN ('tool.finished', 'skill.viewed')
             AND (
               (we.kind='tool.finished' AND we.payload->>'tool'='skill_view')
               OR we.kind='skill.viewed'
             )`,
          [tenant, teamId, activeMemberIds],
        )
      ).rows
    : [];

  const skillUsageByKey = new Map<string, { attempts: Set<string>; cleanPasses: number }>();
  for (const ur of teamSkillUsageRows) {
    const slug = typeof ur.slug === 'string' ? ur.slug.trim().toLowerCase() : '';
    if (!slug) continue;
    const key = `${String(ur.member_id)}::${slug}`;
    let bucket = skillUsageByKey.get(key);
    if (!bucket) {
      bucket = { attempts: new Set(), cleanPasses: 0 };
      skillUsageByKey.set(key, bucket);
    }
    const aid = String(ur.attempt_id);
    if (bucket.attempts.has(aid)) continue;
    bucket.attempts.add(aid);
    if (ur.phase === 'succeeded' && !ur.reworked) bucket.cleanPasses += 1;
  }

  const bloatedMemberIds = new Set<string>();
  const skillDiagnostics: SkillHealthDiagnostic[] = [];
  for (const sr of skillRows) {
    const mid = String(sr.member_id);
    const slug = String(sr.slug);
    const chars = String(sr.skill_md ?? '').length;
    const locked = Boolean(sr.locked);
    const isBloated = !locked && chars >= SKILL_BLOAT_DIAGNOSTIC_CHARS;
    if (isBloated) bloatedMemberIds.add(mid);
    const uStat = skillUsageByKey.get(`${mid}::${slug.toLowerCase()}`);
    const observed = uStat?.attempts.size ?? 0;
    skillDiagnostics.push({
      member_id: mid,
      member_name: memberNameMap.get(mid) ?? mid,
      slug,
      name: String(sr.name),
      skill_md_chars: chars,
      use_count: Math.max(0, Number(sr.use_count ?? 0)),
      observed_attempts: observed,
      first_pass_rate: observed > 0 ? round3(uStat!.cleanPasses / observed) : null,
      locked,
      pinned: Boolean(sr.pinned),
      is_bloated: isBloated,
    });
  }

  // Only report members who actively participated in THIS project (never flag off-topic specialists as "idle").
  const memberDiagnostics: MemberHealthDiagnostic[] = memberRows
    .filter(r => perMemberProj.has(String(r.id)))
    .map(r => {
      const mid = String(r.id);
      const tier = (r.roster_tier === 'reserve' || r.roster_tier === 'ephemeral_fork'
        ? r.roster_tier
        : 'core') as MemberHealthDiagnostic['roster_tier'];
      const pStat = perMemberProj.get(mid)!;
      const hStat = historyByMember.get(mid);
      const histProjects = hStat?.projects.size ?? 0;
      const histWorkCount = hStat?.workitems.size ?? 0;
      const histCleanCount = hStat ? [...hStat.workitems.values()].filter(Boolean).length : 0;
      const histFirstPass = histWorkCount > 0 ? round3(histCleanCount / histWorkCount) : null;

      const flags: string[] = [];
      if (pStat.reworks > 0) flags.push('rework_in_project');
      if (pStat.failures > 0) flags.push('failure_in_project');
      if (bloatedMemberIds.has(mid)) flags.push('bloated_skill');

      return {
        member_id: mid,
        display_name: String(r.display_name),
        roster_tier: tier,
        project_workitems_handled: pStat.workitems.size,
        project_attempts: pStat.attempts,
        project_reworks: pStat.reworks,
        project_failures: pStat.failures,
        team_history_projects: histProjects,
        team_history_workitems: histWorkCount,
        team_history_first_pass_rate: histFirstPass,
        anomaly_flags: flags,
      };
    });

  return {
    project_id: projectId,
    team_id: teamId,
    business_workitem_count: businessWorkitemCount,
    total_business_attempts: projectAttempts.length,
    active_worker_count: perMemberProj.size,
    first_pass_rate: firstPassRate,
    rework_count: reworkRows.rows.length,
    replan_count: replanCount,
    failure_count: failRows.rows.length,
    member_diagnostics: memberDiagnostics,
    skill_diagnostics: skillDiagnostics,
  };
}

/**
 * Rule-based triggers for Two-Layer Team Dream consolidation (v2.5):
 *   - Layer 1 (`project_dream`): project friction, bloated skill, newly graduated specialist(s) in this project,
 *     or periodic cadence.
 *   - Layer 2 (`global_org_dream`): dual cooldown gate — triggered when EITHER
 *       `(projects_since_last_global_dream >= minCooldown(4) && net_new_core >= coreDelta(5))`
 *     OR
 *       `projects_since_last_global_dream >= maxCooldown(8)` (periodic organizational review).
 */
export function evaluateDreamTriggers(
  report: ProjectHealthReport,
  opts: {
    ephemeralForkCount?: number;
    projectsSinceLastDream: number;
    cadenceProjects: number;
    activeCoreCount?: number;
    lastGlobalDreamCoreBaseline?: number;
    globalOrgDreamCoreDelta?: number;
    projectsSinceLastGlobalDream?: number;
    globalOrgDreamMinCooldown?: number;
    globalOrgDreamMaxCooldown?: number;
    newlyGraduatedInProject?: number;
  },
): DreamTriggerEvaluation {
  const triggers: string[] = [];
  const coreDeltaThreshold = Math.max(1, opts.globalOrgDreamCoreDelta ?? GLOBAL_ORG_DREAM_CORE_DELTA);
  const minCooldown = Math.max(1, opts.globalOrgDreamMinCooldown ?? GLOBAL_ORG_DREAM_MIN_COOLDOWN_PROJECTS);
  const maxCooldown = Math.max(minCooldown, opts.globalOrgDreamMaxCooldown ?? GLOBAL_ORG_DREAM_MAX_COOLDOWN_PROJECTS);
  const netNewCore =
    typeof opts.activeCoreCount === 'number' && typeof opts.lastGlobalDreamCoreBaseline === 'number'
      ? opts.activeCoreCount - opts.lastGlobalDreamCoreBaseline
      : 0;
  // `projectsSinceLastGlobalDream` is the number of completed projects BEFORE this project finishes.
  const projectsInclCurrent =
    typeof opts.projectsSinceLastGlobalDream === 'number' ? opts.projectsSinceLastGlobalDream + 1 : null;
  const growthTriggered =
    projectsInclCurrent !== null
      ? projectsInclCurrent >= minCooldown && netNewCore >= coreDeltaThreshold
      : netNewCore >= coreDeltaThreshold;
  const periodicGlobalTriggered = projectsInclCurrent !== null && projectsInclCurrent >= maxCooldown;
  const globalTriggered = growthTriggered || periodicGlobalTriggered;
  if (growthTriggered) {
    triggers.push('global_org_core_growth');
  }
  if (periodicGlobalTriggered) {
    triggers.push('global_org_periodic_review');
  }

  if (report.replan_count > 0 || report.rework_count > 0 || report.failure_count > 0) {
    triggers.push('collaboration_friction');
  }
  if ((opts.ephemeralForkCount ?? 0) > 0) {
    triggers.push('ephemeral_forks_pending');
  }
  if ((opts.newlyGraduatedInProject ?? 0) > 0) {
    triggers.push('new_core_graduated_in_project');
  }
  if (report.skill_diagnostics.some(s => !s.locked && s.skill_md_chars >= SKILL_BLOAT_TRIGGER_CHARS)) {
    triggers.push('bloated_skill_detected');
  }
  if (opts.projectsSinceLastDream + 1 >= opts.cadenceProjects) {
    triggers.push('periodic_cadence');
  }

  return {
    should_trigger: triggers.length > 0,
    dream_mode: globalTriggered ? 'global_org_dream' : 'project_dream',
    triggers,
  };
}
