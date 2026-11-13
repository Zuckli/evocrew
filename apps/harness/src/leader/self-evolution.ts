/**
 * Post-Delivery Hermes Self-Evolution Loop (WBS-7.3).
 *
 * Whenever a Worker completes a workitem on a `sandbox_v1` project and Leader review marks it `accept`,
 * the harness schedules a bounded `worker_reflection` turn (`__reflect__:<workitemId>:<attemptId>`)
 * on that exact member. The Worker reflects on its workitem execution, writes or patches its `SKILL.md`
 * in `member_skills`, updates `bounded_memory` and `specialty_tags`, and graduates from blank-slate!
 */
import { createHash } from 'node:crypto';
import { appendEvent, id, type Audit, type Database, type DbRow } from '@harness/db';
import { DomainError } from '@harness/domain';

function boundedKey(rawKey: string): string {
  if (rawKey.length <= 190) return rawKey;
  const hash = createHash('sha256').update(rawKey).digest('hex').slice(0, 24);
  return `${rawKey.slice(0, 160)}:${hash}`;
}
import type { Actor, CommandInput, ProjectProjection } from '@harness/contracts';
import { isReservedSystemWorkitem, LEADER_DELIVER_WORKITEM_ID, WORKER_REFLECT_PREFIX } from './activation.js';
import { awaitCommandSettled } from './command.js';
import { STALE_TURN_CODES, planReservedWorkitem } from './reserved-workitem.js';
import { retireMember } from '../members/lifecycle.js';

/**
 * Automatically retires an on-demand blank-slate worker if, after finishing its task & reflection,
 * it still has zero active skills (`is_blank_slate === true`) and zero open bindings.
 * Workers that distilled at least one active skill graduate to `core` and stay on the team roster.
 */
export async function maybeAutoRetireBlankSlate(
  db: Database,
  a: Audit,
  memberId: string,
  context: { projectId?: string; workitemId?: string; requestKeySuffix: string },
): Promise<boolean> {
  const row = (
    await db.query(
      `SELECT m.role, m.lifecycle, COALESCE(p.is_blank_slate, true) AS is_blank_slate,
              (SELECT count(*)::int FROM member_skills ms WHERE ms.tenant_id=m.tenant_id AND ms.member_id=m.id AND ms.status='active') AS active_skills,
              (SELECT count(*)::int FROM bindings b WHERE b.tenant_id=m.tenant_id AND b.member_id=m.id AND b.state<>'released') AS open_bindings
       FROM members m
       LEFT JOIN member_profiles p ON p.tenant_id=m.tenant_id AND p.member_id=m.id
       WHERE m.tenant_id=$1 AND m.id=$2`,
      [a.tenant, memberId],
    )
  ).rows[0];
  if (
    !row ||
    row.role !== 'member' ||
    row.lifecycle !== 'active' ||
    !Boolean(row.is_blank_slate) ||
    Number(row.active_skills ?? 0) > 0 ||
    Number(row.open_bindings ?? 0) > 0
  ) {
    return false;
  }
  const retired = await retireMember(db, a, {
    memberId,
    requestId: boundedKey(`auto-retire-blank:${memberId}:${context.requestKeySuffix}`),
    reason: 'blank_slate_no_skill_retired',
  });
  if (retired.changed && context.projectId) {
    await db.transaction(c =>
      appendEvent(c, a, context.projectId!, 'blank_slate_auto_retired', {
        member_id: memberId,
        ...(context.workitemId ? { workitem_id: context.workitemId } : {}),
        reason: 'no_active_skill_after_reflection',
      }),
    );
  }
  return retired.changed;
}

export interface SelfEvolutionRuntime {
  db: Database;
  submit(actor: Actor, projectId: string, input: CommandInput, key: string): Promise<DbRow>;
  processOne(owner: string): Promise<boolean>;
  claimLeader(a: Audit, projectId: string, holder: string, ttlMs: number, slot?: 'decision' | 'direct_execution'): Promise<DbRow>;
  finishLeader(a: Audit, projectId: string, holder: string, epoch: number, cursor: string): Promise<void>;
  assign(a: Audit, projectId: string, input: { member_id: string; workitem_id: string; work_revision: number; holder: string; leader_epoch: number; request_id: string }): Promise<DbRow>;
}

const laneActor = (tenant: string, projectId: string): Actor => ({ tenant, id: 'self-evolution-lane', role: 'user', projects: [projectId], canApprove: false });

export async function tickPostDeliveryReflections(
  runtime: SelfEvolutionRuntime,
  options: { owner: string; tenant?: string; leaseMs?: number },
): Promise<{ scheduled: number; deferred: number }> {
  const candidates = (
    await runtime.db.query(
      `SELECT e.tenant_id, e.project_id, e.data AS review_data, p.data AS project_data
       FROM project_events e
       JOIN project_projections p ON p.tenant_id=e.tenant_id AND p.id=e.project_id
       WHERE ($1::text IS NULL OR e.tenant_id=$1)
         AND e.kind='leader_review'
         AND e.data->>'decision'='accept'
         AND p.data->>'workspace_mode'='sandbox_v1'
         AND p.data->>'lifecycle'='active'
         AND NOT EXISTS (
           SELECT 1 FROM project_events r
           WHERE r.tenant_id=e.tenant_id AND r.project_id=e.project_id
             AND r.kind IN ('worker_reflection_scheduled', 'worker_reflection_skipped')
             AND r.data->>'source_attempt_id'=e.data->>'attempt_id'
         )
       ORDER BY e.seq ASC
       LIMIT 20`,
      [options.tenant ?? null],
    )
  ).rows;

  let scheduled = 0;
  let deferred = 0;

  for (const row of candidates) {
    const tenant = String(row.tenant_id);
    const projectId = String(row.project_id);
    const reviewData = (row.review_data ?? {}) as { attempt_id?: string; work_item_id?: string; reason?: string };
    const sourceAttemptId = String(reviewData.attempt_id ?? '');
    const workitemId = String(reviewData.work_item_id ?? '');
    if (!sourceAttemptId || !workitemId) continue;

    const a: Audit = { tenant, actor: options.owner, correlation: `reflect:${sourceAttemptId}` };
    if (isReservedSystemWorkitem(workitemId) && workitemId !== LEADER_DELIVER_WORKITEM_ID) {
      await runtime.db.transaction(c =>
        appendEvent(c, a, projectId, 'worker_reflection_skipped', {
          source_attempt_id: sourceAttemptId,
          workitem_id: workitemId,
          reason: 'reserved_system_workitem',
        }),
      );
      continue;
    }
    const attemptInfo = (
      await runtime.db.query(
        `SELECT b.member_id, m.role AS member_role, m.lifecycle, mp.runner_config,
                COALESCE(mp.is_blank_slate, true) AS is_blank_slate,
                COALESCE(mp.roster_tier, 'core') AS roster_tier
         FROM attempts a
         JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
         JOIN members m ON m.tenant_id=b.tenant_id AND m.id=b.member_id
         LEFT JOIN member_profiles mp ON mp.tenant_id=m.tenant_id AND mp.member_id=m.id
         WHERE a.tenant_id=$1 AND a.id=$2`,
        [tenant, sourceAttemptId],
      )
    ).rows[0];

    if (!attemptInfo || attemptInfo.lifecycle !== 'active' || attemptInfo.member_role !== 'member') {
      await runtime.db.transaction(c =>
        appendEvent(c, a, projectId, 'worker_reflection_skipped', { source_attempt_id: sourceAttemptId, workitem_id: workitemId, reason: 'member_inactive' }),
      );
      continue;
    }

    const runnerCfg = (attemptInfo.runner_config ?? {}) as { enable_self_evolution?: boolean; always_reflect?: boolean };
    if (runnerCfg.enable_self_evolution === false) {
      await runtime.db.transaction(c =>
        appendEvent(c, a, projectId, 'worker_reflection_skipped', { source_attempt_id: sourceAttemptId, workitem_id: workitemId, reason: 'disabled_in_profile' }),
      );
      await maybeAutoRetireBlankSlate(runtime.db, a, String(attemptInfo.member_id), {
        projectId,
        workitemId,
        requestKeySuffix: `skip-disabled:${sourceAttemptId}`,
      }).catch(() => {});
      continue;
    }

    const memberId = String(attemptInfo.member_id);
    const isBlankSlate = Boolean(attemptInfo.is_blank_slate);
    const forceReflect = runnerCfg.always_reflect === true || process.env.HARNESS_REFLECTION_POLICY === 'always';
    const projSnapshot = (row.project_data ?? {}) as ProjectProjection;
    const srcWorkMeta = (projSnapshot.workitems ?? []).find(w => w.id === workitemId)?.meta;
    const roleExpectation = typeof srcWorkMeta?.role_expectation === 'string' ? srcWorkMeta.role_expectation.trim() : '';

    // NREM Deterministic Reflection Gate (zero LLM tokens on smooth routine passes by already-graduated specialists):
    // Wake `worker_reflection` when there is a genuine learning / cultivation signal:
    //   1) Member is blank-slate (`reserve`) -> first post-delivery reflection opportunity (spontaneous distillation -> `core`)
    //   2) Explicit Leader `role_expectation` on this workitem -> targeted role alignment & growth
    //   3) Friction occurred: Leader rework, failure recovery, contract verify/delivery gate rejection, or live steering
    //   4) Explicit opt-in (`runner_config.always_reflect` or `HARNESS_REFLECTION_POLICY=always`)
    let triggerReason = forceReflect
      ? 'always_reflect_override'
      : isBlankSlate
        ? 'blank_slate_graduation'
        : roleExpectation
          ? 'role_expectation_growth'
          : '';
    if (!triggerReason) {
      const [reworkHit, failHit, verifyFrictionHit, steerHit] = await Promise.all([
        runtime.db.query(
          `SELECT 1 FROM project_events
           WHERE tenant_id=$1 AND project_id=$2 AND kind='leader_review'
             AND data->>'decision'='rework' AND data->>'work_item_id'=$3 LIMIT 1`,
          [tenant, projectId, workitemId],
        ),
        runtime.db.query(
          `SELECT 1 FROM project_events
           WHERE tenant_id=$1 AND project_id=$2 AND kind='worker_failure_reflection_completed'
             AND data->>'workitem_id'=$3 LIMIT 1`,
          [tenant, projectId, workitemId],
        ),
        runtime.db.query(
          `SELECT 1 FROM worker_events
           WHERE tenant_id=$1 AND attempt_id=$2 AND kind='tool.finished'
             AND (
               payload->>'outcome' IN ('contract_verification_failed', 'abridged_inline_rejected', 'delivery_readability_rejected')
               OR (payload->>'outcome' = 'error' AND COALESCE(payload->>'tool', '') <> 'bash')
               OR (
                 payload->>'outcome' = 'error'
                 AND (
                   SELECT count(*) FROM worker_events we2
                   WHERE we2.tenant_id=$1 AND we2.attempt_id=$2 AND we2.kind='tool.finished'
                     AND we2.payload->>'outcome' = 'error'
                 ) >= 3
               )
             )
           LIMIT 1`,
          [tenant, sourceAttemptId],
        ),
        runtime.db.query(
          `SELECT 1 FROM attempt_steers
           WHERE tenant_id=$1 AND project_id=$2 AND workitem_id=$3 AND delivered_at IS NOT NULL LIMIT 1`,
          [tenant, projectId, workitemId],
        ),
      ]);
      if ((reworkHit.rowCount ?? 0) > 0) triggerReason = 'rework_recovery';
      else if ((failHit.rowCount ?? 0) > 0) triggerReason = 'failure_recovery';
      else if ((verifyFrictionHit.rowCount ?? 0) > 0) triggerReason = 'verify_friction_recovery';
      else if ((steerHit.rowCount ?? 0) > 0) triggerReason = 'leader_steering_adaptation';
    }

    if (!triggerReason) {
      await runtime.db.transaction(c =>
        appendEvent(c, a, projectId, 'worker_reflection_skipped', {
          source_attempt_id: sourceAttemptId,
          workitem_id: workitemId,
          member_id: memberId,
          reason: 'clean_pass_nrem_skip',
        }),
      );
      continue;
    }
    // Self-heal any orphaned unreleased binding on an already-accepted/done workitem with zero writable attempts
    await runtime.db.query(
      `UPDATE bindings b
       SET state='released', revision=b.revision+1
       FROM project_projections p
       WHERE b.tenant_id=$1 AND b.member_id=$2 AND b.state<>'released'
         AND p.tenant_id=b.tenant_id AND p.id=b.project_id
         AND EXISTS (
           SELECT 1 FROM jsonb_array_elements(COALESCE(p.data->'workitems', '[]'::jsonb)) w
           WHERE w->>'id'=b.workitem_id AND (w->>'accepted')::boolean = true
         )
         AND NOT EXISTS (
           SELECT 1 FROM attempts a WHERE a.tenant_id=b.tenant_id AND a.binding_id=b.id AND a.writable
         )`,
      [tenant, memberId],
    );
    // Serialize personal evolution tasks (`__reflect__` / `__fail_reflect__` / `__merge__`) per member_id
    // while allowing concurrent business workitems to keep running on the same specialist.
    const busyEvo = (
      await runtime.db.query(
        `SELECT 1 FROM bindings
         WHERE tenant_id=$1 AND member_id=$2 AND state<>'released'
           AND (workitem_id LIKE '__reflect__:%' OR workitem_id LIKE '__fail_reflect__:%' OR workitem_id LIKE '__merge__:%')
         LIMIT 1`,
        [tenant, memberId],
      )
    ).rowCount;
    if (busyEvo) {
      deferred += 1;
      continue;
    }

    const reflectWorkId = `${WORKER_REFLECT_PREFIX}${workitemId}:${sourceAttemptId}`;
    const projRow = (await runtime.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0];
    if (!projRow?.data) continue;
    const projData = projRow.data as ProjectProjection;
    const srcWork = (projData.workitems ?? []).find(w => w.id === workitemId);
    // The reflect turn is a reserved item the plan never mentions: if it is gone or was superseded by a
    // later plan revision, re-declare it at a new revision instead of assigning a revision the
    // projection no longer has (that failure used to abort the whole control cycle, every cycle).
    const planned = planReservedWorkitem(projData.workitems ?? [], {
      id: reflectWorkId,
      title: `${srcWork?.title ?? workitemId}`,
      meta: {
        ...(roleExpectation ? { role_expectation: roleExpectation } : {}),
        description: `已完成工作项「${srcWork?.title ?? workitemId}」（验收意见：${String(reviewData.reason ?? '通过')}）。如认为本次实战有值得今后复用的方法论、脚本模板或经验门道，可自发整理保留；如无新增经验，直接简短收口即可。`,
        acceptance_criteria: ['回顾已完成工作项；若确有值得保留的经验则自发整理，否则直接简短收口'],
      },
    });
    if (planned.changed) {
      const revCmd = await runtime.submit(
        laneActor(tenant, projectId),
        projectId,
        { kind: 'RevisePlan', payload: { workitems: planned.workitems } },
        boundedKey(`reflect-workitem:${projectId}:${sourceAttemptId}:r${planned.revision}`),
      );
      const revStatus = await awaitCommandSettled(runtime, tenant, String(revCmd.id), options.owner);
      if (revStatus !== 'confirmed') { deferred += 1; continue; }
    }

    let lane: DbRow | null = null;
    try {
      lane = await runtime.claimLeader(a, projectId, options.owner, options.leaseMs ?? 30000, 'decision');
      const reflectAttempt = await runtime.assign(a, projectId, {
        member_id: memberId,
        workitem_id: reflectWorkId,
        work_revision: planned.revision,
        holder: options.owner,
        leader_epoch: Number(lane.epoch),
        request_id: `reflect-assign:${sourceAttemptId}`,
      });
      await runtime.finishLeader(a, projectId, options.owner, Number(lane.epoch), String(lane.mailbox_cursor));
      lane = null;
      await runtime.db.transaction(c =>
        appendEvent(c, a, projectId, 'worker_reflection_scheduled', {
          source_attempt_id: sourceAttemptId,
          reflection_attempt_id: String(reflectAttempt.id),
          workitem_id: workitemId,
          member_id: memberId,
          trigger_reason: triggerReason,
        }),
      );
      scheduled += 1;
    } catch (error) {
      if (lane) await runtime.finishLeader(a, projectId, options.owner, Number(lane.epoch), String(lane.mailbox_cursor)).catch(() => {});
      if (error instanceof DomainError && ['concurrency_budget_exhausted', 'reflection_member_busy', 'evolution_member_busy'].includes(error.code)) {
        deferred += 1;
        continue;
      }
      // A stale turn (superseded item, aged projection, lost lane) is retried by the next tick, never
      // fatal: rethrowing here aborted the whole control cycle, so nothing could refresh or dispatch again.
      if (error instanceof DomainError && STALE_TURN_CODES.has(error.code)) {
        deferred += 1;
        continue;
      }
      throw error;
    }
  }

  return { scheduled, deferred };
}

export async function settlePostDeliveryReflections(
  runtime: Pick<SelfEvolutionRuntime, 'db'>,
  options: { owner: string; tenant?: string },
): Promise<number> {
  const rows = (
    await runtime.db.query(
      `SELECT a.tenant_id, a.id AS attempt_id, a.phase, b.project_id, b.workitem_id, b.member_id
       FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       WHERE ($1::text IS NULL OR a.tenant_id=$1)
         AND b.workitem_id LIKE '__reflect__:%'
         AND NOT a.writable
         AND a.phase IN ('succeeded', 'failed', 'cancelled')
         AND NOT EXISTS (
           SELECT 1 FROM project_events e
           WHERE e.tenant_id=a.tenant_id AND e.project_id=b.project_id
             AND e.kind='worker_reflection_completed'
             AND e.data->>'reflection_attempt_id'=a.id
         )
       ORDER BY a.created_at ASC
       LIMIT 30`,
      [options.tenant ?? null],
    )
  ).rows;

  let settledCount = 0;
  for (const row of rows) {
    const tenant = String(row.tenant_id);
    const projectId = String(row.project_id);
    const attemptId = String(row.attempt_id);
    const memberId = String(row.member_id);
    const rawWid = String(row.workitem_id);
    const parts = rawWid.split(':');
    const workitemId = parts[1] ?? rawWid;
    const sourceAttemptId = parts[2] ?? null;

    const managedEvents = (
      await runtime.db.query(
        "SELECT kind, payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind IN ('skill.managed', 'note.managed') ORDER BY local_seq ASC",
        [tenant, attemptId],
      )
    ).rows;
    const distilledSkills = managedEvents
      .filter(r => r.kind === 'skill.managed')
      .map(r => {
        const p = (r.payload ?? {}) as { slug?: string; name?: string; action?: string };
        return { slug: String(p.slug ?? ''), name: String(p.name ?? ''), action: String(p.action ?? 'create') };
      });
    const distilledNotes = managedEvents
      .filter(r => r.kind === 'note.managed')
      .map(r => {
        const p = (r.payload ?? {}) as { note_id?: string; topic?: string; action?: string };
        return { note_id: String(p.note_id ?? ''), topic: String(p.topic ?? ''), action: String(p.action ?? 'add') };
      });

    const a: Audit = { tenant, actor: options.owner, correlation: id() };
    await runtime.db.transaction(c =>
      appendEvent(c, a, projectId, 'worker_reflection_completed', {
        reflection_attempt_id: attemptId,
        source_attempt_id: sourceAttemptId,
        workitem_id: workitemId,
        member_id: memberId,
        phase: String(row.phase),
        distilled_skills: distilledSkills,
        ...(distilledNotes.length > 0 ? { distilled_notes: distilledNotes } : {}),
      }),
    );
    await maybeAutoRetireBlankSlate(runtime.db, a, memberId, {
      projectId,
      workitemId,
      requestKeySuffix: `reflect:${attemptId}`,
    }).catch(() => {});
    settledCount += 1;
  }
  return settledCount;
}
