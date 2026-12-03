/**
 * Leader Targeted Worker Directives (`direct_worker`), Scoped Team Broadcasts (`broadcast_team_notice`),
 * and Live Worker Lease Steering Queue (`attempt_steers`).
 *
 * Enforces the 4 deterministic host guardrails from `docs/architecture/2026-11-17-worker-delivery-steering-and-archive-design.md`:
 *   1. User-Message Wake Gate: `direct_worker` and `broadcast_team_notice` are permitted ONLY when the
 *      Leader attempt was woken by a genuine user message / external comment after initial plan creation.
 *   2. Anti-180-Pivot Exclusivity: `propose_plan` and `broadcast_team_notice` are mutually exclusive in a
 *      single Leader turn; broadcasts are bounded (`<= 600` chars, `1` per turn, `<= 5` per project).
 *   3. Live In-Flight Steering: running Worker attempts receive `attempt_steers` rows and inject them
 *      via `session.steer(...)` without aborting their sandbox turn.
 *   4. Non-Cascading Completed Self-Check: completed (`accepted`) upstream items reopen in-place on the
 *      same Worker + same `SessionTree` snapshot (`reopen_mode = 'broadcast_self_check'`) at most once per
 *      broadcast, without forcing already-running downstream items into `blocked`.
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { appendEvent, id, type Audit, type Database, type DbRow } from '@harness/db';
import { DomainError, requireRule } from '@harness/domain';
import type { Actor, CommandInput, ProjectProjection, TeamBroadcastNotice, WorkItemProjection } from '@harness/contracts';
import type { ExecutionHarness } from '../execution.js';
import { defaultAttemptStreamHub } from '../stream-hub.js';
import { isReservedSystemWorkitem } from './activation.js';
import { awaitCommandSettled } from './command.js';

export const MAX_TEAM_BROADCASTS_PER_PROJECT = 5;
export const MAX_TEAM_BROADCAST_CHARS = 600;

function boundedKey(rawKey: string): string {
  if (rawKey.length <= 190) return rawKey;
  const hash = createHash('sha256').update(rawKey).digest('hex').slice(0, 24);
  return `${rawKey.slice(0, 160)}:${hash}`;
}

export interface LeaderWorkerDirective {
  workitem_id: string;
  instruction: string;
  reason: string;
  digest?: string;
}

export interface LeaderTeamBroadcast {
  notice: string;
  scope_summary: string;
  digest?: string;
}

export interface PendingSteerItem {
  id: string;
  source_kind: 'direct_worker' | 'team_broadcast';
  message: string;
  created_at: string;
}

export interface SteeringApplyRuntime {
  db: Database;
  submit(actor: Actor, projectId: string, input: CommandInput, key: string): Promise<DbRow>;
  processOne(owner: string): Promise<boolean>;
}

/**
 * Determines whether a project may legally expose `direct_worker` / `broadcast_team_notice`.
 *
 * A `sandbox_v1` project that has never been plan-confirmed (e.g. the user exited a `planning` handoff and
 * resumes the conversation later) must NOT unlock steering: nothing is running yet, and the only legal user
 * action is still the explicit 「确认规划并启动执行」 approval. Legacy (non-sandbox) projects never used
 * `plan_confirmed_revision`, so they stay unlocked to preserve existing behaviour.
 */
export function canUnlockLeaderSteering(
  projData: Pick<ProjectProjection, 'plan_confirmed_revision' | 'workspace_mode'> | null | undefined,
): boolean {
  if (!projData) return false;
  if (projData.workspace_mode === 'sandbox_v1') return Number(projData.plan_confirmed_revision ?? 0) > 0;
  return true;
}

/**
 * Determines whether a batch of Leader mailbox inputs carries a genuine post-intake user message
 * or external PM comment (the ONLY legal trigger for steering / broadcasting to assigned Workers).
 */
export function hasGenuineUserMessageWake(
  mailboxInputs: readonly { text?: string }[],
  existingBusinessWorkitemsCount: number,
): boolean {
  if (existingBusinessWorkitemsCount <= 0) return false;
  for (const entry of mailboxInputs) {
    const raw = String(entry.text ?? '').trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { kind?: unknown; text?: unknown; comment_html?: unknown };
      if (parsed.kind === 'Message' && typeof parsed.text === 'string') {
        const msg = parsed.text.trim();
        if (msg && !msg.startsWith('项目上下文与附件已就绪，请纵览')) {
          return true;
        }
      }
      if (parsed.kind === 'comment' && typeof parsed.comment_html === 'string' && parsed.comment_html.trim()) {
        return true;
      }
    } catch {
      /* ignore non-JSON entries */
    }
  }
  return false;
}

export async function loadSettledLeaderDirectivesAndBroadcasts(
  db: Database,
  tenant: string,
  attemptId: string,
): Promise<{ directives: LeaderWorkerDirective[]; broadcasts: LeaderTeamBroadcast[] }> {
  const rows = (
    await db.query(
      `SELECT kind, payload FROM worker_events
       WHERE tenant_id=$1 AND attempt_id=$2
         AND kind IN ('worker_directive.issued', 'team_broadcast.published')
       ORDER BY local_seq ASC`,
      [tenant, attemptId],
    )
  ).rows;

  const directives: LeaderWorkerDirective[] = [];
  const broadcasts: LeaderTeamBroadcast[] = [];

  for (const r of rows) {
    const p = (r.payload ?? {}) as Record<string, unknown>;
    if (r.kind === 'worker_directive.issued') {
      const wid = typeof p.workitem_id === 'string' ? p.workitem_id.trim() : '';
      const instruction = typeof p.instruction === 'string' ? p.instruction.trim() : '';
      const reason = typeof p.reason === 'string' ? p.reason.trim() : '';
      if (!wid || !instruction) continue;
      directives.push({
        workitem_id: wid,
        instruction: instruction.slice(0, 4000),
        reason: reason.slice(0, 1000),
        ...(typeof p.digest === 'string' ? { digest: p.digest } : {}),
      });
    } else if (r.kind === 'team_broadcast.published') {
      const notice = typeof p.notice === 'string' ? p.notice.trim() : '';
      const scopeSummary = typeof p.scope_summary === 'string' ? p.scope_summary.trim() : '';
      if (!notice) continue;
      broadcasts.push({
        notice: notice.slice(0, MAX_TEAM_BROADCAST_CHARS),
        scope_summary: scopeSummary.slice(0, 400),
        ...(typeof p.digest === 'string' ? { digest: p.digest } : {}),
      });
    }
  }

  return { directives, broadcasts };
}

export async function applyLeaderDirectivesAndBroadcast(
  runtime: SteeringApplyRuntime,
  a: Audit,
  actor: Actor,
  projectId: string,
  attemptId: string,
  input: {
    directives: readonly LeaderWorkerDirective[];
    broadcasts: readonly LeaderTeamBroadcast[];
    hasUserMessageWake: boolean;
    hasProposedPlan: boolean;
  },
  owner: string,
): Promise<{
  command_id: string | null;
  steered_attempt_count: number;
  reopened_workitem_count: number;
  broadcast_id: string | null;
}> {
  const { directives, broadcasts, hasUserMessageWake, hasProposedPlan } = input;
  if (directives.length === 0 && broadcasts.length === 0) {
    return { command_id: null, steered_attempt_count: 0, reopened_workitem_count: 0, broadcast_id: null };
  }

  // Guardrail 1: Only permitted when woken by a genuine user message!
  requireRule(hasUserMessageWake, 'steering_requires_user_message_wake');

  // Guardrail 2: Anti-180-degree pivot exclusivity & bounded broadcast count
  if (broadcasts.length > 0) {
    requireRule(!hasProposedPlan, 'broadcast_incompatible_with_replan');
    requireRule(broadcasts.length === 1, 'multiple_broadcasts_per_turn_forbidden');
  }

  const projRow = (
    await runtime.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [a.tenant, projectId])
  ).rows[0];
  requireRule(projRow?.data, 'project_not_found');
  const projData = projRow!.data as ProjectProjection;
  // Guardrail 1b: steering/broadcasting requires a plan the user already approved. An unconfirmed
  // `sandbox_v1` plan must never execute `direct_worker` or `broadcast_team_notice` prematurely.
  requireRule(canUnlockLeaderSteering(projData), 'steering_requires_confirmed_plan');
  const existingBroadcasts = projData.team_broadcasts ?? [];
  if (broadcasts.length > 0) {
    requireRule(
      existingBroadcasts.length + broadcasts.length <= MAX_TEAM_BROADCASTS_PER_PROJECT,
      'project_broadcast_budget_exceeded',
    );
  }

  // Locate live writable attempts & latest settled attempts per business workitem
  const writableRows = (
    await runtime.db.query(
      `SELECT DISTINCT ON (b.workitem_id) b.workitem_id, a.id AS attempt_id
       FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       WHERE a.tenant_id=$1 AND b.project_id=$2 AND b.role='member' AND a.writable
       ORDER BY b.workitem_id, a.created_at DESC`,
      [a.tenant, projectId],
    )
  ).rows;
  const writableAttemptByWork = new Map(writableRows.map(r => [String(r.workitem_id), String(r.attempt_id)]));

  const latestSettledRows = (
    await runtime.db.query(
      `SELECT DISTINCT ON (b.workitem_id) b.workitem_id, a.id AS attempt_id, b.member_id
       FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       WHERE a.tenant_id=$1 AND b.project_id=$2 AND b.role='member' AND NOT a.writable
       ORDER BY b.workitem_id, a.created_at DESC`,
      [a.tenant, projectId],
    )
  ).rows;
  const latestSettledByWork = new Map(
    latestSettledRows.map(r => [String(r.workitem_id), { attempt_id: String(r.attempt_id), member_id: String(r.member_id) }]),
  );

  // Deduplicate directives by workitem_id (last directive in turn wins, concatenating multiple instructions if needed)
  const directiveByWork = new Map<string, LeaderWorkerDirective>();
  for (const dir of directives) {
    const prev = directiveByWork.get(dir.workitem_id);
    directiveByWork.set(
      dir.workitem_id,
      prev
        ? {
            ...dir,
            instruction: `${prev.instruction}\n${dir.instruction}`.slice(0, 4000),
          }
        : dir,
    );
  }

  const broadcastInput = broadcasts[0] ?? null;
  const broadcastRecord: TeamBroadcastNotice | null = broadcastInput
    ? {
        id: `bc-${createHash('sha256').update(`${projectId}:${attemptId}:${broadcastInput.notice}`).digest('hex').slice(0, 14)}`,
        notice: broadcastInput.notice,
        ...(broadcastInput.scope_summary ? { scope_summary: broadcastInput.scope_summary } : {}),
        created_at: new Date().toISOString(),
        source_attempt_id: attemptId,
      }
    : null;

  const steersToInsert: {
    id: string;
    workitem_id: string;
    attempt_id: string;
    source_kind: 'direct_worker' | 'team_broadcast';
    message: string;
  }[] = [];

  let projectionChanged = Boolean(broadcastRecord);
  let reopenedCount = 0;

  const nextWorkitems: WorkItemProjection[] = (projData.workitems ?? []).map(w => {
    if (isReservedSystemWorkitem(w.id) || w.state === 'cancelled' || w.state === 'superseded') {
      return w;
    }

    const dir = directiveByWork.get(w.id);
    const liveAttemptId = writableAttemptByWork.get(w.id);
    const lastSettled = latestSettledByWork.get(w.id);

    // 1. Targeted directive for this specific workitem
    if (dir) {
      const nextSeq = Number(w.meta?.leader_directive_seq ?? 0) + 1;
      if (liveAttemptId) {
        steersToInsert.push({
          id: `steer-${createHash('sha256').update(`${attemptId}:dir:${w.id}:${liveAttemptId}`).digest('hex').slice(0, 20)}`,
          workitem_id: w.id,
          attempt_id: liveAttemptId,
          source_kind: 'direct_worker',
          message: dir.instruction,
        });
        projectionChanged = true;
        return {
          ...w,
          meta: {
            ...(w.meta ?? {}),
            leader_directive: dir.instruction,
            leader_directive_seq: nextSeq,
          },
        };
      }

      if (w.accepted || w.state === 'done') {
        projectionChanged = true;
        reopenedCount += 1;
        return {
          ...w,
          revision: w.revision + 1,
          state: 'ready',
          accepted: false,
          meta: {
            ...(w.meta ?? {}),
            ...(lastSettled?.member_id ? { preferred_member_id: lastSettled.member_id } : {}),
            ...(lastSettled?.attempt_id ? { carry_over_attempt_id: lastSettled.attempt_id, preserve_drafts: true } : {}),
            leader_directive: dir.instruction,
            leader_directive_seq: nextSeq,
            reopen_mode: 'leader_directive',
            review_rework_count: 0,
          },
        };
      }

      projectionChanged = true;
      const nextState = w.state === 'paused' && !w.meta?.user_paused ? 'ready' : w.state;
      return {
        ...w,
        state: nextState,
        meta: {
          ...(w.meta ?? {}),
          leader_directive: dir.instruction,
          leader_directive_seq: nextSeq,
          reopen_mode: 'leader_directive',
        },
      };
    }

    // 2. Scoped team broadcast handling for items not already targeted by an explicit directive
    if (broadcastRecord) {
      if (liveAttemptId) {
        steersToInsert.push({
          id: `steer-${createHash('sha256').update(`${attemptId}:bc:${w.id}:${liveAttemptId}`).digest('hex').slice(0, 20)}`,
          workitem_id: w.id,
          attempt_id: liveAttemptId,
          source_kind: 'team_broadcast',
          message: broadcastRecord.notice,
        });
        return w;
      }

      const checked = w.meta?.checked_broadcast_ids ?? [];
      if ((w.accepted || w.state === 'done') && !checked.includes(broadcastRecord.id)) {
        projectionChanged = true;
        reopenedCount += 1;
        return {
          ...w,
          revision: w.revision + 1,
          state: 'ready',
          accepted: false,
          meta: {
            ...(w.meta ?? {}),
            ...(lastSettled?.member_id ? { preferred_member_id: lastSettled.member_id } : {}),
            ...(lastSettled?.attempt_id ? { carry_over_attempt_id: lastSettled.attempt_id, preserve_drafts: true } : {}),
            reopen_mode: 'broadcast_self_check',
            self_check_broadcast_id: broadcastRecord.id,
            checked_broadcast_ids: [...checked, broadcastRecord.id],
            review_rework_count: 0,
          },
        };
      }
    }

    return w;
  });

  // Persist live attempt steers idempotently
  if (steersToInsert.length > 0) {
    await runtime.db.transaction(async c => {
      for (const st of steersToInsert) {
        await c.query(
          `INSERT INTO attempt_steers(tenant_id, id, project_id, workitem_id, attempt_id, source_kind, message, source_attempt_id)
           VALUES($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (tenant_id, id) DO NOTHING`,
          [a.tenant, st.id, projectId, st.workitem_id, st.attempt_id, st.source_kind, st.message, attemptId],
        );
      }
      await appendEvent(c, a, projectId, 'leader_steers_enqueued', {
        attempt_id: attemptId,
        steers: steersToInsert.map(s => ({
          steer_id: s.id,
          workitem_id: s.workitem_id,
          target_attempt_id: s.attempt_id,
          source_kind: s.source_kind,
        })),
      });
    });
    for (const st of steersToInsert) {
      defaultAttemptStreamHub.publishLocal({ tenant: a.tenant, project_id: projectId, attempt_id: st.attempt_id });
    }
  }

  let commandId: string | null = null;
  if (projectionChanged) {
    const nextBroadcasts = broadcastRecord
      ? [...existingBroadcasts.filter(b => b.id !== broadcastRecord.id), broadcastRecord]
      : existingBroadcasts;
    const revCmd = await runtime.submit(
      actor,
      projectId,
      {
        kind: 'RevisePlan',
        payload: {
          workitems: nextWorkitems,
          ...(broadcastRecord ? { team_broadcasts: nextBroadcasts } : {}),
        },
      },
      boundedKey(`leader-steering:${projectId}:${attemptId}`),
    );
    const status = await awaitCommandSettled(runtime, a.tenant, String(revCmd.id), owner);
    requireRule(status === 'confirmed', 'leader_steering_command_failed');
    commandId = String(revCmd.id);
  }

  await runtime.db.transaction(async c => {
    await appendEvent(c, a, projectId, 'leader_guidance_applied', {
      attempt_id: attemptId,
      command_id: commandId,
      directives_count: directives.length,
      broadcast_id: broadcastRecord?.id ?? null,
      steered_attempt_count: steersToInsert.length,
      reopened_workitem_count: reopenedCount,
    });
  });

  return {
    command_id: commandId,
    steered_attempt_count: steersToInsert.length,
    reopened_workitem_count: reopenedCount,
    broadcast_id: broadcastRecord?.id ?? null,
  };
}

/**
 * Registers the Worker lease-scoped steering poll endpoint (`POST /internal/leases/:id/steers`).
 * Atomically marks returned rows `delivered_at = clock_timestamp()` under `ownedLease` fencing.
 */
export function registerLeaseSteerRoutes(
  app: FastifyInstance,
  service: ExecutionHarness,
  resolveWorker: (request: FastifyRequest) => { tenant: string; id: string },
): void {
  const leaseParams = z.object({ id: z.string().min(1).max(300) }).strict();
  const bodySchema = z.object({ claim_generation: z.number().int().nonnegative() }).strict();

  app.post('/internal/leases/:id/steers', async (request, reply: FastifyReply) => {
    try {
      const worker = resolveWorker(request);
      const { id: leaseId } = leaseParams.parse(request.params);
      const body = bodySchema.parse(request.body);
      const steers = await service.db.transaction(async c => {
        const owned = await service.ownedLease(c, worker.tenant, worker.id, leaseId, body.claim_generation);
        const rows = (
          await c.query(
            `UPDATE attempt_steers
             SET delivered_at = clock_timestamp()
             WHERE tenant_id = $1
               AND id IN (
                 SELECT id FROM attempt_steers
                 WHERE tenant_id = $1 AND attempt_id = $2 AND delivered_at IS NULL
                 ORDER BY created_at ASC
                 LIMIT 10
                 FOR UPDATE SKIP LOCKED
               )
             RETURNING id, source_kind, message, created_at`,
            [worker.tenant, String(owned.attempt.id)],
          )
        ).rows;
        return rows.map(
          (r): PendingSteerItem => ({
            id: String(r.id),
            source_kind: r.source_kind === 'team_broadcast' ? 'team_broadcast' : 'direct_worker',
            message: String(r.message),
            created_at: new Date(String(r.created_at)).toISOString(),
          }),
        );
      });
      return { steers };
    } catch (error) {
      if (error instanceof ZodError) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      if (error instanceof DomainError) {
        const code = /not_found/.test(error.code) ? 404 : /fenced|forbidden/.test(error.code) ? 403 : 409;
        return reply.code(code).send({ error: error.code, message: error.message });
      }
      throw error;
    }
  });
}
