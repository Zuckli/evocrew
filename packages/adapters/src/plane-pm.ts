import { createHash } from 'node:crypto';
import { digest, type Approval, type PermissionMode } from '@harness/domain';
import type { ProjectProjection, WorkItemProjection } from '@harness/contracts';
import { FileState } from './file-state.js';
import { FilePmFixture } from './persistent-fixtures.js';
import { PlaneNativeClient, type PlaneCreateProjectInput, type PlaneNativeResult, type PlaneObject } from './plane-native.js';
import { detectExternalEdit, planeFieldDigests, writeWithReadBack, type PlaneFieldDigests, type PlaneProtectedWriteResult } from './plane-protected.js';
import type { AdapterCommand, AdapterResult, CapabilityProfile, PmAdapter, ProjectionReceipt } from './ports.js';

type TaskKind = 'project' | 'project_update' | 'issue' | 'update' | 'relations' | 'comment' | 'page';
type TaskState = 'pending' | 'confirmed' | 'outcome_unknown' | 'conflict' | 'capability_unavailable' | 'rejected';

interface Task {
  key: string;
  tenant: string;
  projectId: string;
  kind: TaskKind;
  workId: string | null;
  payload: Record<string, unknown>;
  state: TaskState;
  reason: string | null;
  http_status: number | null;
  receipt: PlaneObject | null;
  commentBaseline?: PlaneFieldDigests;
  /** Failed attempts so far; drives the retry backoff so one stuck task cannot spin the queue. */
  attempts?: number;
  /** Epoch ms before which this task is not retried (absent = retry now). */
  nextAttemptAt?: number;
}

interface Mapping {
  id: string;
  identifier: string;
  deliveryPageId?: string | null;
}

export interface IssueMapping {
  id: string;
  sequence_id: number | null;
  writeVersion: string;
  observedVersion: string;
  observedState: string | null;
  seenComments: string[];
}

export interface PlaneExternalChange {
  id: string;
  tenant: string;
  projectId: string;
  workitemId: string;
  kind: 'state' | 'comment';
  data: Record<string, unknown>;
}

interface MirrorState {
  version: 1;
  tasks: Task[];
  projects: Record<string, Mapping>;
  issues: Record<string, IssueMapping>;
  externalEvents: PlaneExternalChange[];
  writeRevisions?: Record<string, number>;
  /** Where the previous flush stopped, so a huge backlog in one project cannot starve the others. */
  flushCursor?: number;
}

export interface PlaneViewStatus {
  status: 'synced' | 'lagging' | 'outcome_unknown' | 'conflict' | 'capability_unavailable' | 'rejected';
  retry_cursor: string | null;
  reason: string | null;
  plane_project_id: string | null;
  identifier: string | null;
  delivery_page_id?: string | null;
  pending: number;
}

const projectKey = (tenant: string, project: string) => JSON.stringify([tenant, project]);
const issueKey = (tenant: string, project: string, work: string) => JSON.stringify([tenant, project, work]);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const escape = (value: unknown) =>
  String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

const isReservedWork = (workId: string): boolean => workId.startsWith('__');

/**
 * Plane accepts a `project_lead` only as a real member UUID; synthetic/test actor ids must not be sent.
 * Matches canonical 8-4-4-4-12 hex UUIDs (case insensitive).
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_RE.test(value);

function issueTitleFor(work: WorkItemProjection, projection: ProjectProjection): string {
  return projection.workspace_mode === 'sandbox_v1' ? work.title : `harness-${work.title}`;
}

function description(work: WorkItemProjection, projection: ProjectProjection): string {
  if (projection.workspace_mode !== 'sandbox_v1') {
    return `<div><p>Harness work item: ${escape(work.id)}</p><p>Work revision: ${work.revision}</p><p>Plan revision: ${projection.plan_revision}</p><p>Plan digest: ${escape(projection.plan_digest)}</p></div>`;
  }
  const parts: string[] = [];
  if (work.meta?.description) {
    parts.push(`<p>${escape(work.meta.description).replace(/\n/g, '<br>')}</p>`);
  }
  if (work.meta?.acceptance_criteria?.length) {
    parts.push(`<p><strong>验收标准：</strong></p><ul>${work.meta.acceptance_criteria.map(c => `<li>${escape(c)}</li>`).join('')}</ul>`);
  }
  if (work.meta?.assignment_mode || work.meta?.required_skills?.length) {
    const modeLabel = work.meta.assignment_mode === 'specialist' ? '优先专长 Worker' : work.meta.assignment_mode === 'blank_slate' ? '白板 Worker 承担并进化' : '自动匹配';
    const skillsLabel = work.meta.required_skills?.length ? `（技能方向：${work.meta.required_skills.map(escape).join('、')}）` : '';
    parts.push(`<p><strong>调度策略：</strong>${modeLabel}${skillsLabel}</p>`);
  }
  parts.push(`<hr><p><em>Harness WorkItem: ${escape(work.id)} · rev ${work.revision} · plan rev ${projection.plan_revision}</em></p>`);
  return `<div>${parts.join('')}</div>`;
}

function protect(result: PlaneProtectedWriteResult): PlaneNativeResult<PlaneObject> {
  if (result.status === 'confirmed') return { status: 'confirmed', value: result.snapshot, http_status: result.http_status };
  if (result.status === 'conflict') return { status: 'conflict', reason: result.reason, http_status: result.http_status };
  return { status: result.status, reason: result.reason, http_status: result.http_status };
}

function group(state: string): string {
  return state === 'done'
    ? 'completed'
    : state === 'cancelled' || state === 'superseded'
      ? 'cancelled'
      : ['in_progress', 'awaiting_leader_review', 'blocked', 'paused'].includes(state)
        ? 'started'
        : 'unstarted';
}

/** Harness owns approvals, policy and plan; Plane is a durable, independently retried view. */
export class PlanePmAdapter implements PmAdapter {
  readonly authority: FilePmFixture;
  readonly mirror: FileState<MirrorState>;
  readonly profile: CapabilityProfile;

  constructor(readonly native: PlaneNativeClient, authorityPath: string, mirrorPath: string) {
    this.authority = new FilePmFixture(authorityPath);
    this.mirror = new FileState(mirrorPath, () => ({ version: 1, tasks: [], projects: {}, issues: {}, externalEvents: [] }));
    const observed = native.capabilityReport();
    this.profile = {
      ...this.authority.profile,
      backend: 'plane',
      fixture: false,
      version: observed ? 'api-v1-probed' : 'api-v1-unverified',
      evidenceDate: observed?.observed_at ?? 'unverified',
      unknownCapabilities: ['plane_atomic_conditional_writes', 'plane_atomic_idempotency', 'plane_protected_policy', 'plane_webhook_replay'],
      authority: 'harness-local',
      planeConditionalWrites: 'preflight_only',
      planeIdempotency: 'unverified',
      ...(observed
        ? {
            unavailableCapabilities: observed.observations.filter(o => o.reason === 'capability_unavailable').map(o => o.capability),
            namingConstraints: observed.observations.filter(o => o.reason === 'naming_constraint').map(o => ({ capability: o.capability, reason: o.reason!, http_status: o.http_status })),
          }
        : {}),
    };
  }

  private async projection(p: ProjectionReceipt): Promise<ProjectionReceipt> {
    const state = await this.mirror.read();
    const tenantKey = String((p.nativeRef as { workspace?: string }).workspace ?? '');
    const remote = state.projects[projectKey(tenantKey, p.projectId)];
    return {
      ...p,
      nativeRef: {
        backend: 'plane',
        authority: 'harness-local',
        workspace: this.native.http.workspace,
        id: p.projectId,
        plane_project_id: remote?.id ?? null,
        delivery_page_id: remote?.deliveryPageId ?? null,
      },
    };
  }

  async readProject(tenant: string, projectId: string): Promise<ProjectionReceipt | null> {
    const p = await this.authority.readProject(tenant, projectId);
    return p ? this.projection(p) : null;
  }

  readPolicy(tenant: string, scope: string) {
    return this.authority.readPolicy(tenant, scope);
  }
  setPolicy(input: { tenant: string; scope: string; mode: PermissionMode |null; expectedVersion: number; actor: string; requestKey: string }) {
    return this.authority.setPolicy(input);
  }
  recordApproval(input: { tenant: string; projectId: string; approval: Approval; actor: string; requestKey: string }) {
    return this.authority.recordApproval(input);
  }

  async execute(command: AdapterCommand): Promise<AdapterResult> {
    const result = await this.authority.execute(command);
    return this.finishAuthority(command, result);
  }

  async reconcile(command: AdapterCommand): Promise<AdapterResult | { status: 'not_found' }> {
    const result = await this.authority.reconcile(command);
    return result.status === 'not_found' ? result : this.finishAuthority(command, result);
  }

  private async finishAuthority(command: AdapterCommand, result: AdapterResult): Promise<AdapterResult> {
    if (result.status !== 'confirmed') return result;
    if (result.projection) await this.enqueue(command, result.projection.data);
    const view = await this.viewStatus(command.tenant, command.projectId);
    return {
      status: 'confirmed',
      receipt: { ...result.receipt, fixture: false, authority: 'harness-local', plane_view: view },
      ...(result.projection ? { projection: await this.projection(result.projection) } : {}),
    };
  }

  /**
   * Returns current Plane issue mappings (`workitemId -> planeIssueId`) for a project.
   */
  async projectIssueMappings(tenant: string, projectId: string): Promise<{ planeProjectId: string | null; workitemToIssue: Record<string, IssueMapping>; issueToWorkitem: Record<string, string> }> {
    const state = await this.mirror.read();
    const proj = state.projects[projectKey(tenant, projectId)];
    const workitemToIssue: Record<string, IssueMapping> = {};
    const issueToWorkitem: Record<string, string> = {};
    for (const [k, mapping] of Object.entries(state.issues)) {
      const [t, p, w] = JSON.parse(k) as [string, string, string];
      if (t !== tenant || p !== projectId) continue;
      workitemToIssue[w] = mapping;
      issueToWorkitem[mapping.id] = w;
    }
    return { planeProjectId: proj?.id ?? null, workitemToIssue, issueToWorkitem };
  }

  /**
   * Returns workitem IDs whose `blocked_by` relations task has not been confirmed in Plane yet.
   * Prevents `confirmProjectPlan` from mistaking an unsynced relation queue entry for a manual edge deletion.
   */
  async pendingRelationWorkitems(tenant: string, projectId: string): Promise<Set<string>> {
    const state = await this.mirror.read();
    const pending = new Set<string>();
    for (const task of state.tasks) {
      if (
        task.tenant === tenant &&
        task.projectId === projectId &&
        task.kind === 'relations' &&
        task.workId &&
        task.state !== 'confirmed' &&
        task.state !== 'capability_unavailable'
      ) {
        pending.add(task.workId);
      }
    }
    return pending;
  }

  /**
   * Registers an externally-created Plane issue (e.g. added manually by user during Plan Confirmation Gate) into the mirror.
   */
  async bindExternalIssue(tenant: string, projectId: string, workitemId: string, issue: { id: string; sequence_id?: number | null; updated_at?: string; state?: string | null }): Promise<void> {
    await this.mirror.update(async state => {
      const ik = issueKey(tenant, projectId, workitemId);
      const ver = String(issue.updated_at ?? new Date().toISOString());
      state.issues[ik] = {
        id: issue.id,
        sequence_id: issue.sequence_id ?? null,
        writeVersion: ver,
        observedVersion: ver,
        observedState: issue.state ?? null,
        seenComments: state.issues[ik]?.seenComments ?? [],
      };
      for (const task of state.tasks) {
        if (task.tenant === tenant && task.projectId === projectId && task.kind === 'issue' && task.workId === workitemId && task.state !== 'confirmed') {
          task.state = 'confirmed';
          task.reason = null;
          task.receipt = { id: issue.id };
        }
      }
    });
  }

  /**
   * Enqueues final Leader delivery write-back: Plane Page《项目交付报告》+ Plane Project Description update.
   */
  async enqueueProjectDelivery(
    tenant: string,
    projectId: string,
    input: { key: string; pageTitle: string; reportHtml: string; updatedProjectDescription: string },
  ): Promise<void> {
    await this.mirror.update(async state => {
      const add = (key: string, kind: TaskKind, payload: Record<string, unknown>) => {
        if (!state.tasks.some(t => t.key === key)) {
          state.tasks.push({ key, tenant, projectId, kind, workId: null, payload, state: 'pending', reason: null, http_status: null, receipt: null });
        }
      };
      add(JSON.stringify(['delivery-page', tenant, projectId, input.key]), 'page', {
        name: input.pageTitle,
        description_html: input.reportHtml,
      });
      add(JSON.stringify(['delivery-project-desc', tenant, projectId, input.key]), 'project_update', {
        description: input.updatedProjectDescription,
      });
    });
  }

  private async enqueue(command: AdapterCommand, p: ProjectProjection): Promise<void> {
    await this.mirror.update(async state => {
      const add = (key: string, kind: TaskKind, workId: string | null, payload: Record<string, unknown>) => {
        if (state.tasks.some(t => t.key === key)) return;
        // Compaction: `update`/`relations` payloads are absolute (desired state), so a newer one supersedes
        // every never-attempted older one for the same workitem. Without this every plan revision queued
        // another update, and the backlog (373 updates for 15 workitems) starved the useful writes —
        // Plane showed 4 issues while 2100 tasks waited behind them.
        if (kind === 'update' || kind === 'relations') {
          state.tasks = state.tasks.filter(t =>
            !(t.state === 'pending' && t.kind === kind && t.tenant === command.tenant && t.projectId === command.projectId && t.workId === workId),
          );
        }
        state.tasks.push({ key, tenant: command.tenant, projectId: command.projectId, kind, workId, payload, state: 'pending', reason: null, http_status: null, receipt: null });
      };
      const taskKey = (kind: string, ...parts: string[]) => JSON.stringify([kind, command.tenant, command.projectId, ...parts]);

      if (command.kind === 'CreateProject') {
        const externalId = typeof command.payload.external_plane_project_id === 'string' ? command.payload.external_plane_project_id.trim() : '';
        if (externalId) {
          // Manual project creation in Plane UI: bind directly without creating a second Plane project!
          const pk = projectKey(command.tenant, command.projectId);
          state.projects[pk] = {
            id: externalId,
            identifier: typeof command.payload.external_plane_identifier === 'string' && command.payload.external_plane_identifier ? command.payload.external_plane_identifier : 'PROJ',
          };
        } else {
          const projectHash = hash([command.tenant, command.projectId]);
          add(taskKey('project'), 'project', null, {
            name: p.name,
            identifier: `H${projectHash.slice(0, 9).toUpperCase()}`,
            description: p.description ?? `harness-project-${projectHash}`,
            // Multi-user workspaces: a public project with visible page/issue views shows up in every
            // member's sidebar immediately; `project_lead` makes the acting user the project Admin.
            network: 2,
            page_view: true,
            issue_views_view: true,
            ...(isUuid(command.actor) ? { project_lead: command.actor } : {}),
          });
        }
      }

      if (command.kind === 'RevisePlan') {
        const businessWorkitems = p.workitems.filter(w => !isReservedWork(w.id));
        for (const work of businessWorkitems) {
          const ik = issueKey(command.tenant, command.projectId, work.id);
          const name = issueTitleFor(work, p);
          if (!state.issues[ik]) {
            add(taskKey('issue', work.id), 'issue', work.id, { name, description_html: description(work, p) });
          }
          add(taskKey('plan', command.id, work.id), 'update', work.id, {
            name,
            description_html: description(work, p),
            state_group: group(work.state),
          });
        }
        // Sync native `blocked_by` relations after all issues for this plan revision exist!
        if (p.workspace_mode === 'sandbox_v1') {
          for (const work of businessWorkitems) {
            add(taskKey('relations', command.id, work.id), 'relations', work.id, {
              dependencies: [...work.dependencies.filter(dep => !isReservedWork(dep))],
            });
          }
        }
      }

      if (command.kind === 'AssignWorkItem') {
        const wid = String(command.payload.workitem_id ?? '');
        if (!isReservedWork(wid)) {
          const work = p.workitems.find(w => w.id === wid);
          if (work) add(taskKey('assignment', command.id, work.id), 'update', work.id, { state_group: group(work.state) });
        }
      }

      if (command.kind === 'RecordResult') {
        const wid = String(command.payload.workitem_id ?? '');
        if (!isReservedWork(wid)) {
          const work = p.workitems.find(w => w.id === wid);
          if (work) {
            const prefix =
              p.workspace_mode === 'sandbox_v1'
                ? `<p>${command.payload.leader_accepted === true ? 'Leader 已验收通过该工作项成果。' : 'Worker 已提交执行成果，等待 Leader 复核。'}</p>`
                : '';
            add(taskKey('result-comment', command.id, work.id), 'comment', work.id, {
              html: `${prefix}<p>Harness execution result for ${escape(work.id)}.</p><p>Attempt: ${escape(command.payload.attempt_id)}</p><p>Evidence: ${escape(JSON.stringify(command.payload.evidence))}</p>`,
            });
            add(taskKey('result-state', command.id, work.id), 'update', work.id, { state_group: group(work.state) });
          }
        }
      }

      if (command.kind === 'AcceptProject') {
        for (const work of p.workitems.filter(w => !isReservedWork(w.id))) {
          add(taskKey('accept', command.id, work.id), 'comment', work.id, {
            html: `<p>Harness user accepted project delivery.</p><p>Actor: ${escape(command.actor)}</p><p>Evidence: ${escape(JSON.stringify(command.payload.evidence))}</p>`,
          });
        }
      }
    });
  }

  async viewStatus(tenant: string, projectId: string): Promise<PlaneViewStatus> {
    const state = await this.mirror.read();
    const tasks = state.tasks.filter(t => t.tenant === tenant && t.projectId === projectId && t.state !== 'confirmed' && !(t.state === 'capability_unavailable' && (t.kind === 'relations' || t.kind === 'page')));
    const first = tasks[0];
    const project = state.projects[projectKey(tenant, projectId)];
    return {
      status: first ? (first.state === 'pending' ? 'lagging' : first.state === 'confirmed' ? 'synced' : first.state) : 'synced',
      retry_cursor: first?.key ?? null,
      reason: first?.reason ?? null,
      plane_project_id: project?.id ?? null,
      identifier: project?.identifier ?? null,
      delivery_page_id: project?.deliveryPageId ?? null,
      pending: tasks.length,
    };
  }

  private async nextWriteRevision(pk: string): Promise<number> {
    return this.mirror.update(async state => {
      const revisions = state.writeRevisions ?? {};
      const next = (revisions[pk] ?? 0) + 1;
      revisions[pk] = next;
      state.writeRevisions = revisions;
      return next;
    });
  }

  async flush(limit = 50, options?: { targetProjectId?: string; perProjectCap?: number }): Promise<number> {
    let done = 0;
    const targetProjectId = options?.targetProjectId;
    // Ordering is per workitem, not per project: a task that cannot land (a conflicted issue, a 429) must
    // not freeze every other workitem of the same project. Project-level resources keep blocking the project.
    const blockedWork = new Set<string>();
    const blockedProjects = new Set<string>();
    const scopeOf = (t: Task): string => (t.kind === 'project' || t.kind === 'project_update' || t.kind === 'page')
      ? `project:${projectKey(t.tenant, t.projectId)}`
      : `${projectKey(t.tenant, t.projectId)}::${t.workId ?? ''}`;
    const markBlocked = (t: Task): void => {
      const scope = scopeOf(t);
      if (scope.startsWith('project:')) blockedProjects.add(projectKey(t.tenant, t.projectId));
      else blockedWork.add(scope);
    };
    // One attempt per task per flush: without this the head task that keeps failing (outcome_unknown)
    // was re-picked `limit` times in a row, so the queue never advanced past it — the mirror silently
    // stalled while the project kept writing new tasks (Plane showed 4 issues against 15 workitems).
    const attempted = new Set<string>();
    const now = Date.now();
    // Rotation: a backlog of thousands of tasks in four finished projects must not starve the one project
    // the user is watching, so each flush starts where the previous one stopped instead of at index 0.
    const snapshot = await this.mirror.read();
    const total = snapshot.tasks.length;
    const start = total ? Number(snapshot.flushCursor ?? 0) % total : 0;
    const order = [...snapshot.tasks.slice(start), ...snapshot.tasks.slice(0, start)].map(t => t.key);
    // What makes Plane show the plan at all is issue creation; state/comments/relations can follow. With a
    // 60 req/min API key budget, letting updates go first left the board showing 4 of 15 workitems.
    const rank = (k: string): number => (k.startsWith('["project"') || k.startsWith('["page"') ? 0 : k.startsWith('["issue"') ? 1 : k.startsWith('["update"') ? 2 : k.startsWith('["comment"') ? 3 : 4);
    order.sort((l, r) => rank(l) - rank(r));
    // Per-project cap: one project's backlog cannot consume background flushes, unless an interactive gate/delivery explicitly flushes `targetProjectId`.
    const perProject = new Map<string, number>();
    const PROJECT_CAP = options?.perProjectCap ?? 8;
    for (let n = 0; n < limit; n++) {
      const state = await this.mirror.read();
      const byKey = new Map(state.tasks.map(t => [t.key, t]));
      const task = order
        .map(key => byKey.get(key))
        .find(
          (t): t is Task =>
            Boolean(t) &&
            (!targetProjectId || t!.projectId === targetProjectId) &&
            t!.state !== 'confirmed' &&
            !(t!.state === 'capability_unavailable' && (t!.kind === 'relations' || t!.kind === 'page')) &&
            !blockedProjects.has(projectKey(t!.tenant, t!.projectId)) &&
            !blockedWork.has(scopeOf(t!)) &&
            !attempted.has(t!.key) &&
            (perProject.get(projectKey(t!.tenant, t!.projectId)) ?? 0) < PROJECT_CAP &&
            (t!.nextAttemptAt ?? 0) <= now,
        );
      if (!task) break;
      attempted.add(task.key);
      const pk = projectKey(task.tenant, task.projectId);
      perProject.set(pk, (perProject.get(pk) ?? 0) + 1);
      const retryableProjectConflict =
        task.kind === 'project' &&
        task.state === 'conflict' &&
        task.http_status === 409 &&
        task.reason !== 'plane_project_conflict_exhausted' &&
        task.reason !== 'plane_request_key_payload_conflict';
      if (['conflict', 'capability_unavailable', 'rejected'].includes(task.state) && !retryableProjectConflict) {
        markBlocked(task);
        continue;
      }
      const project = state.projects[pk];
      const ik = task.workId ? issueKey(task.tenant, task.projectId, task.workId) : null;
      const issue = ik ? state.issues[ik] : undefined;
      let result: PlaneNativeResult<PlaneObject>;
      let refreshedIssue: PlaneObject | null = null;
      let commentReceipt: PlaneObject | null = null;
      let commentAfter: PlaneObject | null = null;

      try {
        if (task.kind === 'project') {
          result = await this.native.createProject(task.key, task.payload as unknown as PlaneCreateProjectInput);
        } else if (!project) {
          result = { status: 'outcome_unknown', reason: 'plane_project_not_reconciled', http_status: null };
        } else if (task.kind === 'project_update') {
          result = await this.native.updateProject(task.key, project.id, task.payload as { name?: string; description?: string });
        } else if (task.kind === 'page') {
          const pagePayload = task.payload as { name: string; description_html: string };
          if (project.deliveryPageId) {
            result = await this.native.updatePage(task.key, project.id, project.deliveryPageId, pagePayload);
          } else {
            result = await this.native.createPage(task.key, project.id, pagePayload);
          }
        } else if (task.kind === 'issue') {
          const write = await writeWithReadBack(this.native, {
            request_key: task.key,
            kind: 'issue',
            project_id: project.id,
            source_revision: await this.nextWriteRevision(pk),
            expected_fields: task.payload,
            mismatch_reason: 'plane_issue_changed_after_create',
            read_back_reason: 'plane_issue_post_create_read_unavailable',
          });
          result = protect(write);
          if (write.status === 'confirmed') refreshedIssue = write.snapshot;
        } else if (!issue) {
          result = { status: 'outcome_unknown', reason: 'plane_issue_not_reconciled', http_status: null };
        } else if (task.kind === 'relations') {
          const deps = Array.isArray(task.payload.dependencies) ? task.payload.dependencies.map(String) : [];
          const depIssueIds: string[] = [];
          let missingUpstream = false;
          for (const depWorkId of deps) {
            const depMapping = state.issues[issueKey(task.tenant, task.projectId, depWorkId)];
            if (!depMapping) {
              missingUpstream = true;
              break;
            }
            depIssueIds.push(depMapping.id);
          }
          if (missingUpstream) {
            result = { status: 'outcome_unknown', reason: 'plane_dependency_issue_not_reconciled', http_status: null };
          } else {
            const synced = await this.native.syncIssueBlockedBy(project.id, issue.id, depIssueIds);
            result = synced.status === 'confirmed' ? { status: 'confirmed', value: { id: issue.id }, http_status: synced.http_status } : synced;
          }
        } else if (task.kind === 'comment') {
          const liveProj = await this.authority.readProject(task.tenant, task.projectId);
          const isSandbox = liveProj?.data.workspace_mode === 'sandbox_v1';
          let baseline = task.commentBaseline;
          let preflight: PlaneNativeResult<PlaneObject> | null = null;
          if (!baseline) {
            const before = await this.native.getIssue(project.id, issue.id);
            if (before.status !== 'confirmed') preflight = before;
            else if (!isSandbox && before.value.updated_at !== issue.writeVersion) {
              preflight = { status: 'conflict', reason: 'plane_revision_conflict', http_status: before.http_status };
            } else {
              const captured = planeFieldDigests('issue', before.value);
              baseline = captured;
              await this.mirror.update(async current => {
                const pending = current.tasks.find(t => t.key === task.key);
                if (pending) pending.commentBaseline = captured;
              });
            }
          }
          if (preflight) result = preflight;
          else {
            const write = await writeWithReadBack(this.native, {
              request_key: task.key,
              kind: 'comment',
              project_id: project.id,
              issue_id: issue.id,
              source_revision: await this.nextWriteRevision(pk),
              expected_fields: { comment_html: String(task.payload.html) },
              read_back_reason: 'plane_comment_post_read_unavailable',
            });
            result = protect(write);
            if (write.status === 'confirmed') {
              commentReceipt = write.snapshot;
              const after = await detectExternalEdit(this.native, { project_id: project.id, issue_id: issue.id }, baseline!);
              if (after.status !== 'observed') {
                result = { status: after.status, reason: after.status === 'outcome_unknown' ? 'plane_comment_post_read_unavailable' : after.reason, http_status: after.http_status };
              } else if (!isSandbox && after.changed) {
                result = { status: 'conflict', reason: 'plane_external_change_after_comment', http_status: after.http_status };
              } else {
                commentAfter = after.snapshot;
              }
            }
          }
        } else {
          const { state_group: desired, ...patch } = task.payload;
          let fields: Record<string, unknown> | null = desired ? null : patch;
          let states: PlaneNativeResult<PlaneObject[]> | null = null;
          if (desired) {
            states = await this.native.listStates(project.id);
            if (states.status === 'confirmed') {
              const target = states.value.find(s => s.group === desired) ?? (desired === 'unstarted' ? states.value.find(s => s.group === 'backlog') : undefined);
              if (target) fields = { ...patch, state: target.id };
            }
          }
          if (states && states.status !== 'confirmed') result = states;
          else if (!fields) result = { status: 'capability_unavailable', reason: 'plane_state_group_unavailable', http_status: states?.http_status ?? null };
          else {
            // For sandbox projects where user may tweak issue descriptions/relations in Plane UI, refresh latest updated_at if needed
            let expectedRev = issue.writeVersion;
            const liveProj = await this.authority.readProject(task.tenant, task.projectId);
            if (liveProj?.data.workspace_mode === 'sandbox_v1') {
              const liveIssue = await this.native.getIssue(project.id, issue.id);
              if (liveIssue.status === 'confirmed' && typeof liveIssue.value.updated_at === 'string') {
                expectedRev = liveIssue.value.updated_at;
              }
            }
            const write = await writeWithReadBack(this.native, {
              request_key: task.key,
              kind: 'issue_update',
              project_id: project.id,
              issue_id: issue.id,
              source_revision: await this.nextWriteRevision(pk),
              expected_fields: fields,
              expected_revision: expectedRev,
              mismatch_reason: 'plane_issue_changed_after_update',
              read_back_reason: 'plane_issue_post_update_read_unavailable',
            });
            result = protect(write);
            if (write.status === 'confirmed') refreshedIssue = write.snapshot;
          }
        }
      } catch {
        result = { status: 'outcome_unknown', reason: 'plane_sync_uncertain', http_status: null };
      }

      await this.mirror.update(async current => {
        const target = current.tasks.find(t => t.key === task.key);
        if (!target || target.state === 'confirmed') return;
        target.state = result.status;
        target.reason = result.status === 'confirmed' ? null : result.reason;
        target.http_status = result.http_status;
        target.receipt = result.status === 'confirmed' ? result.value : commentReceipt;
        // Retry with backoff instead of an immediate re-pick: 15s doubling to 5min. A task that can never
        // land (conflicted issue, missing upstream) used to be retried `limit` times per second forever.
        if (result.status === 'confirmed') {
          delete target.attempts;
          delete target.nextAttemptAt;
        } else {
          const attempts = (target.attempts ?? 0) + 1;
          target.attempts = attempts;
          // A single transient failure (lost post-write read) is retried on the next tick; repeats back off
          // 15s doubling to 5min so a task that can never land stops burning the queue and Plane's budget.
          target.nextAttemptAt = attempts <= 1 ? Date.now() : Date.now() + Math.min(300000, 15000 * 2 ** Math.min(attempts - 2, 5));
        }
        if (commentReceipt && ik && current.issues[ik] && !current.issues[ik]!.seenComments.includes(commentReceipt.id)) {
          current.issues[ik]!.seenComments.push(commentReceipt.id);
        }
        if (commentAfter && ik && current.issues[ik]) {
          const item = current.issues[ik]!;
          item.writeVersion = String(commentAfter.updated_at ?? '');
          item.observedVersion = item.writeVersion;
          item.observedState = typeof commentAfter.state === 'string' ? commentAfter.state : item.observedState;
        }
        if (result.status === 'confirmed') {
          if (task.kind === 'project') {
            current.projects[pk] = { id: result.value.id, identifier: String(result.value.identifier ?? task.payload.identifier) };
          }
          if (task.kind === 'page' && current.projects[pk]) {
            current.projects[pk]!.deliveryPageId = result.value.id;
          }
          if (task.kind === 'issue' && ik) {
            const actual = refreshedIssue ?? result.value;
            current.issues[ik] = {
              id: actual.id,
              sequence_id: typeof actual.sequence_id === 'number' ? actual.sequence_id : null,
              writeVersion: String(actual.updated_at ?? ''),
              observedVersion: String(actual.updated_at ?? ''),
              observedState: typeof actual.state === 'string' ? actual.state : null,
              seenComments: [],
            };
          }
          if (task.kind === 'update' && ik && current.issues[ik]) {
            const item = current.issues[ik]!;
            const actual = refreshedIssue ?? result.value;
            item.writeVersion = String(actual.updated_at ?? '');
            item.observedVersion = item.writeVersion;
            item.observedState = typeof actual.state === 'string' ? actual.state : item.observedState;
          }
        }
      });

      if (result.status === 'confirmed' || (result.status === 'capability_unavailable' && (task.kind === 'relations' || task.kind === 'page'))) {
        done++;
      } else {
        markBlocked(task);
      }
    }
    if (attempted.size > 0) {
      await this.mirror.update(async current => {
        const size = current.tasks.length;
        if (!size) return;
        // Advance past what this call looked at, so the next flush resumes with the next project's tasks.
        current.flushCursor = (start + Math.max(1, attempted.size)) % size;
      });
    }
    return done;
  }

  /** Observability only: external Plane changes enter as observed events and never satisfy approvals or acceptance. */
  async pollExternal(): Promise<PlaneExternalChange[]> {
    const snapshot = await this.mirror.read();
    const discovered: PlaneExternalChange[] = [];
    const issuePatches = new Map<string, { observedVersion?: string; observedState?: string | null; newSeenComments: string[] }>();
    const activeProjectCache = new Map<string, boolean>();

    const ensurePatch = (key: string) => {
      let patch = issuePatches.get(key);
      if (!patch) {
        patch = { newSeenComments: [] };
        issuePatches.set(key, patch);
      }
      return patch;
    };

    for (const [key, item] of Object.entries(snapshot.issues)) {
      const [tenant, projectId, workId] = JSON.parse(key) as [string, string, string];
      const pk = projectKey(tenant, projectId);
      const project = snapshot.projects[pk];
      if (!project) continue;

      let isActive = activeProjectCache.get(pk);
      if (isActive === undefined) {
        const localProj = await this.authority.readProject(tenant, projectId);
        isActive = !localProj || !['cancelled', 'archived'].includes(localProj.data.lifecycle);
        activeProjectCache.set(pk, isActive);
      }
      if (!isActive) continue;

      const remote = await this.native.getIssue(project.id, item.id);
      if (remote.status === 'confirmed') {
        const version = String(remote.value.updated_at ?? '');
        const state = typeof remote.value.state === 'string' ? remote.value.state : null;
        if (version && version !== item.observedVersion && state !== item.observedState) {
          discovered.push({ id: `state:${item.id}:${version}`, tenant, projectId, workitemId: workId, kind: 'state', data: { plane_issue_id: item.id, state, updated_at: version } });
        }
        if ((version && version !== item.observedVersion) || state !== item.observedState) {
          const patch = ensurePatch(key);
          if (version) patch.observedVersion = version;
          patch.observedState = state;
        }
      }
      const comments = await this.native.listComments(project.id, item.id);
      if (comments.status === 'confirmed') {
        for (const c of comments.value) {
          const text = typeof c.comment_html === 'string' ? c.comment_html : '';
          if (item.seenComments.includes(c.id)) continue;
          if (text.includes('harness-request-')) {
            ensurePatch(key).newSeenComments.push(c.id);
            continue;
          }
          discovered.push({ id: `comment:${c.id}`, tenant, projectId, workitemId: workId, kind: 'comment', data: { plane_issue_id: item.id, comment_id: c.id, comment_html: text } });
          ensurePatch(key).newSeenComments.push(c.id);
        }
      }
    }

    if (issuePatches.size > 0 || discovered.length > 0) {
      await this.mirror.update(async current => {
        for (const [key, patch] of issuePatches.entries()) {
          const target = current.issues[key];
          if (!target) continue;
          if (patch.observedVersion) target.observedVersion = patch.observedVersion;
          if (patch.observedState !== undefined) target.observedState = patch.observedState;
          for (const cid of patch.newSeenComments) {
            if (!target.seenComments.includes(cid)) target.seenComments.push(cid);
          }
        }
        for (const event of discovered) {
          if (!current.externalEvents.some(e => e.id === event.id)) current.externalEvents.push(event);
        }
      });
    }
    const latest = await this.mirror.read();
    return latest.externalEvents;
  }

  async ackExternal(id: string): Promise<void> {
    await this.mirror.update(async state => {
      state.externalEvents = state.externalEvents.filter(e => e.id !== id);
    });
  }

  async reconcileStartup(): Promise<void> {
    await this.native.reconcilePending();
  }
}
