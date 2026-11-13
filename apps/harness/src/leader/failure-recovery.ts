/**
 * Unified Worker Failure Reflection & Leader Recovery Loop.
 *
 * Mirroring the post-delivery Hermes self-evolution loop (`self-evolution.ts`), whenever a Worker
 * business attempt settles in `failed` or `cancelled`:
 *   1. The business workitem transitions to `paused` (preventing blind re-dispatch before Leader decides),
 *      and the Worker's business `binding` is released so `one_member_occupancy` frees the Worker.
 *   2. For `sandbox_v1` projects, a bounded `worker_failure_reflection` turn
 *      (`__fail_reflect__:<workitemId>:<failedAttemptId>`) runs on that exact Worker:
 *        - Inspects injected failure telemetry (`budget_exhausted`, error messages, recent tools) & sandbox drafts;
 *        - Optionally records concise pitfall notes via `memory_manage`;
 *        - Calls `submit_failure_report` to produce a structured failure diagnosis & handoff summary.
 *   3. Once settled (with deterministic fallback if the reflection turn itself timed out/errored, or
 *      directly for legacy non-sandbox projects), a `WorkerFailureReported` wake message is posted to
 *      the project `mailbox`, waking a full `leader_decision` session.
 *   4. The Leader calls `manage_failed_workitem` (`retry_same_worker` preserving drafts, `reassign_worker`
 *      releasing the original worker to another member, or `pause_for_human`) or `propose_plan` to split work.
 */
import { createHash } from 'node:crypto';
import type { ProjectWorkspaceVfs } from '@harness/adapters';
import { appendEvent, id, lockScope, type Audit, type Database, type DbRow } from '@harness/db';
import { DomainError, requireRule } from '@harness/domain';
import { hireMember } from '../members/lifecycle.js';

function boundedKey(rawKey: string): string {
  if (rawKey.length <= 190) return rawKey;
  const hash = createHash('sha256').update(rawKey).digest('hex').slice(0, 24);
  return `${rawKey.slice(0, 160)}:${hash}`;
}
import type { Actor, CommandInput, ProjectProjection, WorkItemProjection } from '@harness/contracts';
import { isReservedSystemWorkitem, WORKER_FAIL_REFLECT_PREFIX } from './activation.js';
import { awaitCommandSettled } from './command.js';
import { STALE_TURN_CODES, planReservedWorkitem } from './reserved-workitem.js';

export const DEFAULT_MAX_WORKITEM_RETRIES = 3;

export interface FailureRecoveryRuntime {
  db: Database;
  vfs?: ProjectWorkspaceVfs;
  submit(actor: Actor, projectId: string, input: CommandInput, key: string): Promise<DbRow>;
  processOne(owner: string): Promise<boolean>;
  claimLeader(a: Audit, projectId: string, holder: string, ttlMs: number, slot?: 'decision' | 'direct_execution'): Promise<DbRow>;
  finishLeader(a: Audit, projectId: string, holder: string, epoch: number, cursor: string): Promise<void>;
  assign(a: Audit, projectId: string, input: { member_id: string; workitem_id: string; work_revision: number; holder: string; leader_epoch: number; request_id: string }): Promise<DbRow>;
}

export interface FailureReportPayload {
  workitem_id: string;
  source_attempt_id: string;
  failure_category: string;
  root_cause: string;
  completed_progress: string;
  draft_files: string[];
  recommended_action: 'retry_same_worker' | 'reassign_worker' | 'replan_split' | 'pause_for_human';
  next_attempt_guidance: string;
  deterministic_fallback?: boolean;
}

export interface LeaderFailureRecoveryDecision {
  workitem_id: string;
  action: 'retry_same_worker' | 'reassign_worker' | 'pause_for_human';
  preferred_member_id?: string;
  preserve_drafts: boolean;
  guidance: string;
  updated_acceptance_criteria?: string[];
  reason: string;
  digest?: string;
}

const laneActor = (tenant: string, projectId: string): Actor => ({
  tenant,
  id: 'failure-recovery-lane',
  role: 'user',
  projects: [projectId],
  canApprove: false,
});

async function detectPureInfraLeaseReclaim(
  db: Database,
  tenant: string,
  projectId: string,
  sourceAttemptId: string,
): Promise<{ isPureInfra: boolean; lagSeconds: number | null; deadline: string | null; reclaimedAt: string | null }> {
  const reclaimRow = (
    await db.query(
      `SELECT data, created_at FROM project_events
       WHERE tenant_id=$1 AND project_id=$2 AND kind='execution_lease_reclaimed'
         AND data->>'attempt_id'=$3
       ORDER BY seq DESC LIMIT 1`,
      [tenant, projectId, sourceAttemptId],
    )
  ).rows[0];
  if (!reclaimRow?.data) return { isPureInfra: false, lagSeconds: null, deadline: null, reclaimedAt: null };
  const rd = reclaimRow.data as { reason?: string; deadline?: string };
  const reason = String(rd.reason ?? 'lease_expired');
  const deadlineIso = typeof rd.deadline === 'string' ? rd.deadline : null;
  const reclaimedAtIso = reclaimRow.created_at ? new Date(String(reclaimRow.created_at)).toISOString() : null;
  const lagSec =
    deadlineIso && reclaimedAtIso
      ? Math.max(0, Math.round((new Date(reclaimedAtIso).getTime() - new Date(deadlineIso).getTime()) / 1000))
      : null;
  if (reason !== 'lease_expired') {
    return { isPureInfra: false, lagSeconds: lagSec, deadline: deadlineIso, reclaimedAt: reclaimedAtIso };
  }
  const budgetOrStagnation = (
    await db.query(
      `SELECT 1 FROM worker_events
       WHERE tenant_id=$1 AND attempt_id=$2
         AND kind IN ('budget_exhausted', 'stagnation_loop_detected')
       LIMIT 1`,
      [tenant, sourceAttemptId],
    )
  ).rowCount;
  return {
    isPureInfra: !budgetOrStagnation,
    lagSeconds: lagSec,
    deadline: deadlineIso,
    reclaimedAt: reclaimedAtIso,
  };
}

async function extractDeterministicFailureReport(
  db: Database,
  vfs: ProjectWorkspaceVfs | undefined,
  tenant: string,
  projectId: string,
  workitemId: string,
  sourceAttemptId: string,
  phase: string,
): Promise<FailureReportPayload> {
  const events = (
    await db.query(
      `SELECT kind, payload FROM worker_events
       WHERE tenant_id=$1 AND attempt_id=$2
         AND kind IN ('budget_exhausted', 'message_end', 'tool.finished', 'role_contract_unmet')
       ORDER BY local_seq ASC`,
      [tenant, sourceAttemptId],
    )
  ).rows;
  const infraInfo = await detectPureInfraLeaseReclaim(db, tenant, projectId, sourceAttemptId);

  let failureCategory = phase === 'cancelled' ? 'cancelled_or_timeout' : 'other';
  let rootCause = `执行尝试以状态 ${phase} 终止`;
  let toolCount = 0;

  for (const r of events) {
    const p = (r.payload ?? {}) as Record<string, unknown>;
    if (r.kind === 'budget_exhausted') {
      const lim = String(p.limit ?? 'unknown');
      const val = Number(p.value ?? 0);
      failureCategory = `budget_${lim}`;
      rootCause = `触发执行预算上限 limit=${lim}（上限 ${val}）`;
    } else if (r.kind === 'role_contract_unmet') {
      const rc = String(p.reason_code ?? '');
      if (rc === 'output_truncated' || rc === 'context_length_truncated') {
        // 旧名 context_length_truncated 会让人以为是输入超窗口；实际是回复被 max_tokens 截断。
        failureCategory = 'output_truncated';
        rootCause = `模型回复被输出上限截断（stop_reason=length${p.continuations ? `，已尝试 ${p.continuations} 次续跑` : ''}），本轮未落盘交付`;
      } else if (rc === 'deliverable_required') {
        failureCategory = 'deliverable_missing';
        rootCause = '会话结束前未在沙箱写入文件并调用 submit_deliverable 提交交付物';
      }
    } else if (r.kind === 'message_end' && p.stop_reason === 'error') {
      if (!failureCategory.startsWith('budget_') && failureCategory === 'other') {
        failureCategory = 'upstream_model_timeout';
        rootCause = '上游模型网关响应报错或请求超时 (stop_reason=error)';
      }
    } else if (r.kind === 'tool.finished') {
      toolCount += 1;
    }
  }

  if (infraInfo.isPureInfra) {
    failureCategory = 'infra_lease_expired';
    rootCause = `基础设施租约过期被回收（reason=lease_expired${infraInfo.lagSeconds !== null ? `，回收滞后 ${infraInfo.lagSeconds}s` : ''}），属于宿主机休眠、进程中断或网络心跳失联导致的运行中断，并非任务策略或上下文预算耗尽，请勿写入团队公约或个人技能。`;
  }

  let draftFiles: string[] = [];
  if (vfs) {
    const diff = await vfs.diffAttemptLayer(sourceAttemptId).catch(() => null);
    if (diff) {
      draftFiles = [...diff.added, ...diff.modified]
        .map(f => f.rel_path)
        .filter(rel => rel !== 'PROJECT_BRIEF.md' && !rel.startsWith('inputs/') && !rel.startsWith('team-assets/'));
    }
  }

  return {
    workitem_id: workitemId,
    source_attempt_id: sourceAttemptId,
    failure_category: failureCategory,
    root_cause: rootCause,
    completed_progress:
      draftFiles.length > 0
        ? `已完成 ${toolCount} 次工具调用，并在沙箱写层留下 ${draftFiles.length} 个中间草稿文件（${draftFiles.join('、')}）。`
        : `已完成 ${toolCount} 次工具调用，尚未落盘独立草稿文件。`,
    draft_files: draftFiles,
    recommended_action: 'retry_same_worker',
    next_attempt_guidance: infraInfo.isPureInfra
      ? '本次中断系宿主机休眠或基础设施断连，原 Worker 方案本身无过错：请直接沿用已有沙箱草稿（preserve_drafts=true）由原 Worker 从断点续跑并提交交付物。'
      : '优先使用 anysearch / deep_read 获取核心证据，直接复用已有沙箱草稿文件合成终稿并调用 submit_deliverable，避免低效重复探测耗尽轮次。',
    deterministic_fallback: true,
  };
}

async function emitFailureReportToLeaderMailbox(
  db: Database,
  a: Audit,
  projectId: string,
  input: {
    workitemId: string;
    workitemTitle: string;
    sourceAttemptId: string;
    reflectionAttemptId: string | null;
    failedMemberId: string;
    retryCount: number;
    maxRetries: number;
    report: FailureReportPayload;
  },
): Promise<void> {
  const formattedSummary = [
    `【Worker 子任务运行失败复盘报告】`,
    `- 工作项 ID：${input.workitemId}（标题：${input.workitemTitle}）`,
    `- 失败尝试 ID：${input.sourceAttemptId}｜执行 Worker：${input.failedMemberId}`,
    `- 当前重试进度：已重试 ${input.retryCount} 次 / 默认上限 ${input.maxRetries} 次`,
    `- 失败类别：${input.report.failure_category}`,
    `- 失败根因：${input.report.root_cause}`,
    `- 已完成进展：${input.report.completed_progress}`,
    `- 沙箱可继承草稿文件：${input.report.draft_files.length ? input.report.draft_files.join('、') : '（无）'}`,
    `- Worker 建议恢复动作：${input.report.recommended_action}`,
    `- 下一轮避坑指导建议：${input.report.next_attempt_guidance}`,
    `请调用 manage_failed_workitem 作出恢复决策（retry_same_worker / reassign_worker / pause_for_human），或调用 propose_plan 拆分工作项。`,
  ].join('\n');

  const mailboxPayload = {
    kind: 'WorkerFailureReported',
    workitem_id: input.workitemId,
    workitem_title: input.workitemTitle,
    source_attempt_id: input.sourceAttemptId,
    reflection_attempt_id: input.reflectionAttemptId,
    failed_member_id: input.failedMemberId,
    retry_count: input.retryCount,
    max_retries: input.maxRetries,
    failure_report: input.report,
    text: formattedSummary,
  };

  await db.transaction(async c => {
    await c.query(
      `INSERT INTO mailbox(tenant_id,id,project_id,kind,payload,source,source_message_id,actor_id,correlation_id)
       VALUES($1,$2,$3,'WorkerFailureReported',$4,'failure-reflection',$5,$6,$7)
       ON CONFLICT(tenant_id,source,source_message_id) DO NOTHING`,
      [a.tenant, id(), projectId, mailboxPayload, `fail-report:${input.sourceAttemptId}`, a.actor, a.correlation],
    );
    await appendEvent(c, a, projectId, 'worker_failure_reflection_completed', {
      source_attempt_id: input.sourceAttemptId,
      reflection_attempt_id: input.reflectionAttemptId,
      workitem_id: input.workitemId,
      member_id: input.failedMemberId,
      retry_count: input.retryCount,
      max_retries: input.maxRetries,
      report: input.report,
    });
  });
}

/**
 * Step 1: Detect settled failed/cancelled business Worker attempts, pause the workitem so dispatch
 * waits for Leader's verdict, release the Worker's business binding, and schedule `worker_failure_reflection`
 * (or emit deterministic report directly for non-sandbox projects / inactive members).
 */
export async function tickWorkerFailureReflections(
  runtime: FailureRecoveryRuntime,
  options: { owner: string; tenant?: string; leaseMs?: number },
): Promise<{ scheduled: number; reportedDirect: number; deferred: number }> {
  const rows = (
    await runtime.db.query(
      `SELECT a.tenant_id, a.id AS attempt_id, a.phase, a.binding_id, a.binding_generation,
              b.project_id, b.workitem_id, b.work_revision, b.member_id, b.state AS binding_state,
              m.lifecycle AS member_lifecycle, mp.runner_config
       FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       JOIN members m ON m.tenant_id=b.tenant_id AND m.id=b.member_id
       LEFT JOIN member_profiles mp ON mp.tenant_id=m.tenant_id AND mp.member_id=m.id
       WHERE ($1::text IS NULL OR a.tenant_id=$1)
         AND b.role='member'
         AND NOT a.writable
         AND a.phase IN ('failed', 'cancelled')
         AND NOT EXISTS (
           SELECT 1 FROM attempts newer
           WHERE newer.tenant_id=a.tenant_id AND newer.binding_id=a.binding_id
             AND newer.binding_generation=a.binding_generation AND newer.epoch > a.epoch
         )
         AND NOT EXISTS (
           SELECT 1 FROM project_events e
           WHERE e.tenant_id=a.tenant_id AND e.project_id=b.project_id
             AND e.kind IN ('worker_failure_reflection_scheduled', 'worker_failure_reflection_completed')
             AND e.data->>'source_attempt_id'=a.id
         )
         AND COALESCE((a.recovery_cursor->>'user_stopped')::boolean, false) = false
       ORDER BY a.created_at ASC, a.id ASC
       LIMIT 20`,
      [options.tenant ?? null],
    )
  ).rows;

  let scheduled = 0;
  let reportedDirect = 0;
  let deferred = 0;

  for (const row of rows) {
    const tenant = String(row.tenant_id);
    const projectId = String(row.project_id);
    const sourceAttemptId = String(row.attempt_id);
    const workitemId = String(row.workitem_id);
    const memberId = String(row.member_id);
    const bindingId = String(row.binding_id);
    const bindingGen = Number(row.binding_generation);

    if (isReservedSystemWorkitem(workitemId)) continue;

    const projRow = (await runtime.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0];
    if (!projRow?.data) continue;
    const projData = projRow.data as ProjectProjection;
    if (projData.lifecycle !== 'active') continue;

    const targetWork = (projData.workitems ?? []).find(w => w.id === workitemId);
    if (!targetWork || targetWork.accepted || targetWork.state === 'cancelled' || targetWork.state === 'superseded') continue;
    if (targetWork.meta?.user_paused) continue;
    // Skip if workitem already moved on to a newer revision
    if (targetWork.revision > Number(row.work_revision)) continue;

    const a: Audit = { tenant, actor: options.owner, correlation: `fail-reflect:${sourceAttemptId}` };

    // Fence attempt write layer from accidental commit (note: diffAttemptLayer & read-only mount still work!)
    if (projData.workspace_mode === 'sandbox_v1' && runtime.vfs) {
      await runtime.vfs.fenceAttemptLayer(sourceAttemptId).catch(() => {});
    }

    const retryCount = Number(targetWork.meta?.retry_count ?? 0);
    const maxRetries = Number(targetWork.meta?.max_retries ?? DEFAULT_MAX_WORKITEM_RETRIES);
    const reflectWorkId = `${WORKER_FAIL_REFLECT_PREFIX}${workitemId}:${sourceAttemptId}`;
    // Revision of the failure-reflection turn this tick will assign; replaced below when it must be re-declared.
    let reflectRevision = Number((projData.workitems ?? []).find(w => w.id === reflectWorkId)?.revision ?? 1);
    const isSandbox = projData.workspace_mode === 'sandbox_v1';
    const memberActive = row.member_lifecycle === 'active';
    const pureInfraLease = isSandbox
      ? (await detectPureInfraLeaseReclaim(runtime.db, tenant, projectId, sourceAttemptId)).isPureInfra
      : false;

    // Pause business workitem (if not already paused) AND add reserved failure-reflection workitem if sandbox_v1
    // (Skip LLM `__fail_reflect__` for pure `infra_lease_expired` interruptions to avoid hallucinated post-mortems.)
    const nextWorkitems: WorkItemProjection[] = (projData.workitems ?? []).map(w =>
      w.id === workitemId && w.state !== 'paused'
        ? {
            ...w,
            state: 'paused',
            meta: {
              ...(w.meta ?? {}),
              last_failed_attempt_id: sourceAttemptId,
              retry_count: retryCount,
              max_retries: maxRetries,
            },
          }
        : w,
    );
    if (isSandbox && memberActive && !pureInfraLease) {
      // Reserved turn: reuse the live revision when it is executable, else re-declare at revision + 1.
      const planned = planReservedWorkitem(nextWorkitems, {
        id: reflectWorkId,
        title: `${targetWork.title}`,
        meta: {
          description: `复盘工作项「${targetWork.title}」失败尝试（${sourceAttemptId}）的根因、已完成进展与沙箱中间草稿，调用 submit_failure_report 向 Leader 汇报。`,
          acceptance_criteria: ['调用 submit_failure_report 提交结构化失败复盘报告'],
        },
      });
      nextWorkitems.length = 0;
      nextWorkitems.push(...planned.workitems);
      reflectRevision = planned.revision;
    }

    if (JSON.stringify(nextWorkitems) !== JSON.stringify(projData.workitems ?? [])) {
      const revCmd = await runtime.submit(
        laneActor(tenant, projectId),
        projectId,
        { kind: 'RevisePlan', payload: { workitems: nextWorkitems } },
        boundedKey(`fail-pause-workitem:${projectId}:${sourceAttemptId}`),
      );
      const revStatus = await awaitCommandSettled(runtime, tenant, String(revCmd.id), options.owner);
      requireRule(revStatus === 'confirmed', 'failure_pause_workitem_failed');
    }

    // Release the failed business binding safely so `one_member_occupancy` frees the Worker for reflection (or reassignment)!
    await runtime.db.transaction(async c => {
      await lockScope(c, tenant, `binding:${bindingId}`);
      const liveWritable = (
        await c.query('SELECT 1 FROM attempts WHERE tenant_id=$1 AND binding_id=$2 AND writable LIMIT 1', [tenant, bindingId])
      ).rowCount;
      if (!liveWritable) {
        await c.query(
          "UPDATE bindings SET state='released', revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND generation=$3 AND state<>'released'",
          [tenant, bindingId, bindingGen],
        );
      }
    });

    if (!isSandbox || !memberActive || pureInfraLease) {
      const fallbackReport = await extractDeterministicFailureReport(
        runtime.db,
        runtime.vfs,
        tenant,
        projectId,
        workitemId,
        sourceAttemptId,
        String(row.phase),
      );
      await emitFailureReportToLeaderMailbox(runtime.db, a, projectId, {
        workitemId,
        workitemTitle: targetWork.title,
        sourceAttemptId,
        reflectionAttemptId: null,
        failedMemberId: memberId,
        retryCount,
        maxRetries,
        report: fallbackReport,
      });
      reportedDirect += 1;
      continue;
    }

    // Ensure the member has no other open personal evolution binding (`__reflect__` / `__fail_reflect__` / `__merge__`)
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

    let lane: DbRow | null = null;
    try {
      lane = await runtime.claimLeader(a, projectId, options.owner, options.leaseMs ?? 30000, 'decision');
      const reflectAttempt = await runtime.assign(a, projectId, {
        member_id: memberId,
        workitem_id: reflectWorkId,
        work_revision: reflectRevision,
        holder: options.owner,
        leader_epoch: Number(lane.epoch),
        request_id: `fail-reflect-assign:${sourceAttemptId}`,
      });
      await runtime.finishLeader(a, projectId, options.owner, Number(lane.epoch), String(lane.mailbox_cursor));
      lane = null;
      await runtime.db.transaction(c =>
        appendEvent(c, a, projectId, 'worker_failure_reflection_scheduled', {
          source_attempt_id: sourceAttemptId,
          reflection_attempt_id: String(reflectAttempt.id),
          workitem_id: workitemId,
          member_id: memberId,
          retry_count: retryCount,
          max_retries: maxRetries,
        }),
      );
      scheduled += 1;
    } catch (error) {
      if (lane) await runtime.finishLeader(a, projectId, options.owner, Number(lane.epoch), String(lane.mailbox_cursor)).catch(() => {});
      if (error instanceof DomainError && ['concurrency_budget_exhausted', 'reflection_member_busy', 'evolution_member_busy'].includes(error.code)) {
        deferred += 1;
        continue;
      }
      // A stale turn is retried next tick; throwing would abort the control cycle that repairs it.
      if (error instanceof DomainError && STALE_TURN_CODES.has(error.code)) {
        deferred += 1;
        continue;
      }
      throw error;
    }
  }

  return { scheduled, reportedDirect, deferred };
}

/**
 * Step 2: Settle completed `worker_failure_reflection` attempts (even if the reflection turn itself
 * failed/timed out, falling back to deterministic telemetry extraction) and post `WorkerFailureReported`
 * to wake the team Leader!
 */
export async function settleWorkerFailureReflections(
  runtime: Pick<FailureRecoveryRuntime, 'db' | 'vfs'>,
  options: { owner: string; tenant?: string },
): Promise<number> {
  const rows = (
    await runtime.db.query(
      `SELECT a.tenant_id, a.id AS attempt_id, a.phase, b.project_id, b.workitem_id, b.member_id
       FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       WHERE ($1::text IS NULL OR a.tenant_id=$1)
         AND b.workitem_id LIKE '__fail_reflect__:%'
         AND NOT a.writable
         AND a.phase IN ('succeeded', 'failed', 'cancelled')
         AND NOT EXISTS (
           SELECT 1 FROM project_events e
           WHERE e.tenant_id=a.tenant_id AND e.project_id=b.project_id
             AND e.kind='worker_failure_reflection_completed'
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
    const reflectionAttemptId = String(row.attempt_id);
    const memberId = String(row.member_id);
    const rawWid = String(row.workitem_id);
    const parts = rawWid.split(':');
    const workitemId = parts[1] ?? rawWid;
    const sourceAttemptId = parts[2] ?? reflectionAttemptId;

    const projRow = (await runtime.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0];
    const projData = (projRow?.data ?? null) as ProjectProjection | null;
    const targetWork = (projData?.workitems ?? []).find(w => w.id === workitemId);
    const retryCount = Number(targetWork?.meta?.retry_count ?? 0);
    const maxRetries = Number(targetWork?.meta?.max_retries ?? DEFAULT_MAX_WORKITEM_RETRIES);

    const reportedRow = (
      await runtime.db.query(
        "SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='failure.reported' ORDER BY local_seq DESC LIMIT 1",
        [tenant, reflectionAttemptId],
      )
    ).rows[0];

    let report: FailureReportPayload;
    if (reportedRow?.payload) {
      const p = reportedRow.payload as Record<string, unknown>;
      const rec = p.recommended_action;
      report = {
        workitem_id: workitemId,
        source_attempt_id: sourceAttemptId,
        failure_category: String(p.failure_category ?? 'other'),
        root_cause: String(p.root_cause ?? '执行失败'),
        completed_progress: String(p.completed_progress ?? ''),
        draft_files: Array.isArray(p.draft_files) ? p.draft_files.map(String) : [],
        recommended_action:
          rec === 'retry_same_worker' || rec === 'reassign_worker' || rec === 'replan_split' || rec === 'pause_for_human'
            ? rec
            : 'retry_same_worker',
        next_attempt_guidance: String(p.next_attempt_guidance ?? ''),
      };
    } else {
      const srcRow = (await runtime.db.query('SELECT phase FROM attempts WHERE tenant_id=$1 AND id=$2', [tenant, sourceAttemptId])).rows[0];
      report = await extractDeterministicFailureReport(
        runtime.db,
        runtime.vfs,
        tenant,
        projectId,
        workitemId,
        sourceAttemptId,
        String(srcRow?.phase ?? 'failed'),
      );
    }

    const a: Audit = { tenant, actor: options.owner, correlation: `settle-fail-reflect:${reflectionAttemptId}` };
    await emitFailureReportToLeaderMailbox(runtime.db, a, projectId, {
      workitemId,
      workitemTitle: targetWork?.title ?? workitemId,
      sourceAttemptId,
      reflectionAttemptId,
      failedMemberId: memberId,
      retryCount,
      maxRetries,
      report,
    });
    settledCount += 1;
  }

  return settledCount;
}

/**
 * Step 3: Load all `failure_recovery.decided` events emitted by a settled `leader_decision` attempt
 * and apply them onto the project projection (`RevisePlan`), bumping `work_revision`, updating retry
 * guidance / draft carry-over / preferred member, and returning the workitem to `ready` (or keeping
 * it `paused` for human intervention).
 */
export async function loadSettledLeaderFailureDecisions(
  db: Database,
  tenant: string,
  attemptId: string,
): Promise<LeaderFailureRecoveryDecision[]> {
  const rows = (
    await db.query(
      "SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='failure_recovery.decided' ORDER BY local_seq ASC",
      [tenant, attemptId],
    )
  ).rows;
  const decisions: LeaderFailureRecoveryDecision[] = [];
  for (const r of rows) {
    const p = (r.payload ?? {}) as Record<string, unknown>;
    const wid = typeof p.workitem_id === 'string' ? p.workitem_id.trim() : '';
    const act = p.action;
    if (!wid || (act !== 'retry_same_worker' && act !== 'reassign_worker' && act !== 'pause_for_human')) continue;
    const updatedCriteria = Array.isArray(p.updated_acceptance_criteria)
      ? p.updated_acceptance_criteria.map(v => String(v ?? '').trim()).filter(Boolean)
      : undefined;
    decisions.push({
      workitem_id: wid,
      action: act,
      ...(typeof p.preferred_member_id === 'string' && p.preferred_member_id.trim() ? { preferred_member_id: p.preferred_member_id.trim() } : {}),
      preserve_drafts: Boolean(p.preserve_drafts ?? (act === 'retry_same_worker')),
      guidance: typeof p.guidance === 'string' ? p.guidance.trim() : '',
      ...(updatedCriteria && updatedCriteria.length > 0 ? { updated_acceptance_criteria: updatedCriteria } : {}),
      reason: typeof p.reason === 'string' ? p.reason.trim() : '',
      ...(typeof p.digest === 'string' ? { digest: p.digest } : {}),
    });
  }
  return decisions;
}

export async function applyLeaderFailureDecisions(
  runtime: Pick<FailureRecoveryRuntime, 'db' | 'submit' | 'processOne'>,
  a: Audit,
  actor: Actor,
  projectId: string,
  attemptId: string,
  decisions: readonly LeaderFailureRecoveryDecision[],
  owner: string,
): Promise<{ command_id: string | null; applied_count: number }> {
  if (decisions.length === 0) return { command_id: null, applied_count: 0 };

  const projRow = (await runtime.db.query('SELECT team_id, data FROM project_projections WHERE tenant_id=$1 AND id=$2', [a.tenant, projectId])).rows[0];
  requireRule(projRow?.data, 'project_not_found');
  const projData = projRow!.data as ProjectProjection;
  const teamId = String(projRow!.team_id);

  const teamMembers = (
    await runtime.db.query(
      "SELECT id FROM members WHERE tenant_id=$1 AND team_id=$2 AND role='member' AND lifecycle='active' ORDER BY created_at ASC",
      [a.tenant, teamId],
    )
  ).rows.map(r => String(r.id));

  // Latest binding owner per workitem (chronological rather than per-binding generation)
  const bindingRows = (
    await runtime.db.query(
      "SELECT DISTINCT ON (workitem_id) workitem_id, member_id FROM bindings WHERE tenant_id=$1 AND project_id=$2 ORDER BY workitem_id, (state <> 'released') DESC, created_at DESC, generation DESC",
      [a.tenant, projectId],
    )
  ).rows;
  const lastMemberByWork = new Map(bindingRows.map(r => [String(r.workitem_id), String(r.member_id)]));

  // Latest failure report summary per workitem
  const failEvents = (
    await runtime.db.query(
      `SELECT DISTINCT ON (data->>'workitem_id') data->>'workitem_id' AS wid, data
       FROM project_events
       WHERE tenant_id=$1 AND project_id=$2 AND kind='worker_failure_reflection_completed'
       ORDER BY data->>'workitem_id', seq DESC`,
      [a.tenant, projectId],
    )
  ).rows;
  const lastFailByWork = new Map(
    failEvents.map(r => [
      String(r.wid),
      r.data as { source_attempt_id?: string; report?: { root_cause?: string; completed_progress?: string } },
    ]),
  );

  let changed = false;
  const appliedRecords: Record<string, unknown>[] = [];
  const nextWorkitems: WorkItemProjection[] = [];
  for (const w of projData.workitems ?? []) {
    const dec = [...decisions].reverse().find(d => d.workitem_id === w.id);
    if (!dec || w.accepted || w.state === 'done' || w.state === 'cancelled' || w.state === 'superseded') {
      nextWorkitems.push(w);
      continue;
    }

    const prevOwner = lastMemberByWork.get(w.id) ?? w.meta?.preferred_member_id ?? null;
    const lastFail = lastFailByWork.get(w.id);
    const failedAttemptId = w.meta?.last_failed_attempt_id ?? lastFail?.source_attempt_id ?? null;
    const summaryText = lastFail?.report
      ? `${lastFail.report.root_cause ?? ''}${lastFail.report.completed_progress ? `（已完成：${lastFail.report.completed_progress}）` : ''}`
      : w.meta?.last_failure_summary;

    if (dec.action === 'pause_for_human') {
      changed = true;
      appliedRecords.push({ workitem_id: w.id, action: dec.action, reason: dec.reason });
      nextWorkitems.push({
        ...w,
        state: 'paused',
        meta: {
          ...(w.meta ?? {}),
          leader_retry_guidance: `【等待人工介入】${dec.reason}${dec.guidance ? `｜建议：${dec.guidance}` : ''}`,
          ...(summaryText ? { last_failure_summary: summaryText } : {}),
        },
      });
      continue;
    }

    const nextRetryCount = Number(w.meta?.retry_count ?? 0) + 1;
    const maxRetries = Math.max(nextRetryCount, Number(w.meta?.max_retries ?? DEFAULT_MAX_WORKITEM_RETRIES));

    let nextMemberId: string | null = prevOwner;
    if (dec.action === 'reassign_worker') {
      if (dec.preferred_member_id && teamMembers.includes(dec.preferred_member_id) && dec.preferred_member_id !== prevOwner) {
        nextMemberId = dec.preferred_member_id;
      } else {
        const alternative = teamMembers.find(mid => mid !== prevOwner);
        if (alternative) {
          nextMemberId = alternative;
        } else if (projData.workspace_mode === 'sandbox_v1') {
          // On a zero-preseed sandbox team with no other active member, hire a fresh blank-slate member directly for reassignment!
          const hired = await hireMember(runtime.db, a, {
            teamId,
            requestId: boundedKey(`reassign-hire:${projectId}:${w.id}:r${w.revision + 1}`),
          });
          nextMemberId = hired.member.id;
          teamMembers.push(nextMemberId);
        } else {
          nextMemberId = dec.preferred_member_id ?? null;
        }
      }
    }

    changed = true;
    appliedRecords.push({
      workitem_id: w.id,
      action: dec.action,
      next_revision: w.revision + 1,
      retry_count: nextRetryCount,
      preferred_member_id: nextMemberId,
      preserve_drafts: dec.preserve_drafts && Boolean(failedAttemptId),
      reason: dec.reason,
    });

    nextWorkitems.push({
      ...w,
      revision: w.revision + 1,
      state: 'ready',
      accepted: false,
      meta: {
        ...(w.meta ?? {}),
        ...(dec.updated_acceptance_criteria && dec.updated_acceptance_criteria.length > 0
          ? { acceptance_criteria: dec.updated_acceptance_criteria }
          : {}),
        preferred_member_id: nextMemberId,
        retry_count: nextRetryCount,
        max_retries: maxRetries,
        preserve_drafts: dec.preserve_drafts && Boolean(failedAttemptId),
        carry_over_attempt_id: dec.preserve_drafts && failedAttemptId ? failedAttemptId : null,
        leader_retry_guidance: dec.guidance,
        ...(summaryText ? { last_failure_summary: summaryText } : {}),
        ...(failedAttemptId ? { last_failed_attempt_id: failedAttemptId } : {}),
      },
    });
  }

  if (!changed) return { command_id: null, applied_count: 0 };

  const cmd = await runtime.submit(
    actor,
    projectId,
    { kind: 'RevisePlan', payload: { workitems: nextWorkitems } },
    boundedKey(`leader-failure-recovery:${projectId}:${attemptId}`),
  );
  const status = await awaitCommandSettled(runtime, a.tenant, String(cmd.id), owner);
  requireRule(status === 'confirmed', 'leader_failure_recovery_command_failed');

  await runtime.db.transaction(c =>
    appendEvent(c, a, projectId, 'leader_failure_recovery_applied', {
      attempt_id: attemptId,
      command_id: String(cmd.id),
      decisions: appliedRecords,
    }),
  );

  return { command_id: String(cmd.id), applied_count: appliedRecords.length };
}
