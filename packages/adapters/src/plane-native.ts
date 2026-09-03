import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { digest } from '@harness/domain';
import { FileState } from './file-state.js';
import { PlaneHttpClient, planeFailure, type PlaneHttpResponse } from './plane-http.js';
import type { PlaneCapabilityReport } from './plane-probe.js';

export type PlaneNativeResult<T> =
  | { status: 'confirmed'; value: T; http_status: number | null }
  | { status: 'conflict' | 'capability_unavailable' | 'outcome_unknown' | 'rejected'; reason: string; http_status: number | null };

export interface PlaneObject {
  id: string;
  name?: string;
  identifier?: string;
  description?: string;
  sequence_id?: number;
  state?: string;
  updated_at?: string;
  description_html?: string;
  comment_html?: string;
  external_source?: string | null;
  external_id?: string | null;
  [key: string]: unknown;
}

export interface PlaneIssueRelationsView {
  blocked_by: string[];
  blocking: string[];
  relates_to: string[];
}

export interface PlaneCreateProjectInput {
  name: string;
  identifier: string;
  description: string;
  /** Plane `network`: `0` = secret, `2` = public. Superagent-created projects must be visible in member sidebars. */
  network?: number;
  page_view?: boolean;
  issue_views_view?: boolean;
  /** Plane user UUID of the project lead; Plane auto-adds that member with `role=20` (Admin). */
  project_lead?: string;
}

/**
 * Deterministic sibling request key used when Plane rejects a `project_lead` that is not a workspace member.
 * Keeping it stable means a restart replays the *successful* retry instead of re-posting a new project.
 */
const PROJECT_LEAD_RETRY_SUFFIX = '#no-project-lead';
/**
 * Deterministic sibling request key prefix used when Plane rejects project creation with HTTP 409 because
 * the workspace already has another project with the same name or identifier.
 */
const PROJECT_CONFLICT_RETRY_PREFIX = '#conflict-';
const MAX_PROJECT_CONFLICT_RETRIES = 5;

function projectSiblingKeys(key: string): string[] {
  const keys = [key, `${key}${PROJECT_LEAD_RETRY_SUFFIX}`];
  for (let attempt = 1; attempt <= MAX_PROJECT_CONFLICT_RETRIES; attempt++) {
    const conflictKey = `${key}${PROJECT_CONFLICT_RETRY_PREFIX}${attempt}`;
    keys.push(conflictKey, `${conflictKey}${PROJECT_LEAD_RETRY_SUFFIX}`);
  }
  return keys;
}

function classifyConflictBody(kind: Kind, body: unknown): string {
  if (kind !== 'project') return 'plane_revision_conflict';
  const r = record(body);
  const hasField = (field: string): boolean => {
    const value = r[field];
    return typeof value === 'string' ? value.trim().length > 0 : Array.isArray(value) && value.length > 0;
  };
  const text = JSON.stringify(body ?? '').toLowerCase();
  const nameHit = hasField('name') || text.includes('project name');
  const identifierHit = hasField('identifier') || text.includes('identifier');
  if (nameHit && identifierHit) return 'plane_project_name_and_identifier_conflict';
  if (identifierHit) return 'plane_project_identifier_conflict';
  if (nameHit) return 'plane_project_name_conflict';
  return 'plane_revision_conflict';
}

function disambiguateProjectName(baseName: string, tag: string, attempt: number): string {
  const suffix = attempt < MAX_PROJECT_CONFLICT_RETRIES ? ` (${attempt + 1})` : ` (${tag.slice(0, 6).toUpperCase()})`;
  const trimmed = baseName.slice(0, Math.max(1, 255 - suffix.length)).trimEnd();
  return `${trimmed}${suffix}`;
}

function disambiguateProjectIdentifier(baseIdentifier: string, tag: string, attempt: number): string {
  const suffix = createHash('sha256').update(`${tag}:id:${attempt}`).digest('hex').slice(0, 4).toUpperCase();
  const clean = baseIdentifier.replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'H';
  return `${clean.slice(0, 6)}${suffix}`.slice(0, 10);
}

type Kind = 'project' | 'update_project' | 'issue' | 'comment' | 'update_issue' | 'page' | 'update_page';
type Saved = {
  key: string;
  kind: Kind;
  payload_digest: string;
  projectId: string | null;
  issueId: string | null;
  pageId?: string | null;
  body: Record<string, unknown>;
  expectedUpdatedAt: string | null;
  marker: string;
  state: 'dispatching' | 'confirmed' | 'outcome_unknown' | 'conflict' | 'rejected' | 'capability_unavailable';
  http_status: number | null;
  reason: string | null;
  value: PlaneObject | null;
};
type Journal = { version: 1; operations: Record<string, Saved>; capabilities: Record<string, { status: number; reason: string | null }> };

const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const obj = (v: unknown): PlaneObject | null => {
  const r = record(v);
  return typeof r.id === 'string' ? (r as PlaneObject) : null;
};
const marker = (key: string): string => createHash('sha256').update(key).digest('hex');
const safeObject = (o: PlaneObject): PlaneObject => {
  const out: PlaneObject = { id: o.id };
  for (const k of ['name', 'identifier', 'description', 'sequence_id', 'state', 'updated_at', 'description_html', 'comment_html', 'external_source', 'external_id']) {
    if (o[k] !== undefined) out[k] = o[k];
  }
  return out;
};

/** Durable single-host request journal. A dispatched POST is never blindly resubmitted. */
export class PlaneNativeClient {
  readonly journal: FileState<Journal>;
  readonly base: string;
  private profile: PlaneCapabilityReport | null = null;

  constructor(readonly http: PlaneHttpClient, path: string) {
    this.journal = new FileState(path, () => ({ version: 1, operations: {}, capabilities: {} }));
    this.base = `/api/v1/workspaces/${encodeURIComponent(http.workspace)}`;
  }

  async loadCapabilities(path: string): Promise<void> {
    const report = JSON.parse(await readFile(path, 'utf8')) as PlaneCapabilityReport;
    if (report.schema_version !== 1 || report.backend !== 'plane' || report.workspace !== this.http.workspace || !Array.isArray(report.observations)) {
      throw new Error('plane_capability_profile_invalid');
    }
    this.profile = report;
  }

  capabilityReport(): PlaneCapabilityReport | null {
    return this.profile ? structuredClone(this.profile) : null;
  }

  capability(name: string): 'available' | 'capability_unavailable' | 'unverified' {
    const observation = this.profile?.observations.find(o => o.capability === name);
    return observation?.available ? 'available' : observation?.reason === 'capability_unavailable' ? 'capability_unavailable' : 'unverified';
  }

  async capabilityStatus(name: string): Promise<'available' | 'capability_unavailable' | 'unverified'> {
    const observed = (await this.journal.read()).capabilities[name];
    return observed?.reason === 'capability_unavailable' ? 'capability_unavailable' : observed && observed.reason === null ? 'available' : this.capability(name);
  }

  private projectPath(id: string): string {
    return `${this.base}/projects/${encodeURIComponent(id)}`;
  }
  private issuePath(projectId: string, issueId: string): string {
    return `${this.projectPath(projectId)}/issues/${encodeURIComponent(issueId)}`;
  }
  private workItemRelationsPath(projectId: string, issueId: string): string {
    return `${this.projectPath(projectId)}/work-items/${encodeURIComponent(issueId)}/relations/`;
  }
  private pagesPath(projectId: string, pageId?: string): string {
    return pageId ? `${this.projectPath(projectId)}/pages/${encodeURIComponent(pageId)}/` : `${this.projectPath(projectId)}/pages/`;
  }

  private failure(status: number | null, kind?: Kind, body?: unknown): PlaneNativeResult<never> {
    if (status === null || status >= 500) return { status: 'outcome_unknown', reason: status === null ? 'plane_transport_uncertain' : 'plane_server_uncertain', http_status: status };
    if (status === 404) return { status: 'capability_unavailable', reason: 'capability_unavailable', http_status: status };
    if (status === 409) return { status: 'conflict', reason: kind ? classifyConflictBody(kind, body) : 'plane_revision_conflict', http_status: status };
    if (status === 412) return { status: 'conflict', reason: 'plane_revision_conflict', http_status: status };
    return { status: 'rejected', reason: planeFailure(status) ?? 'plane_invalid_response', http_status: status };
  }

  private async request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<PlaneHttpResponse | null> {
    for (let attempt = 0; attempt < 5; attempt++) {
      let response: PlaneHttpResponse;
      try {
        response = await this.http.request(method, path, body);
      } catch {
        return null;
      }
      if (response.status !== 429 || attempt === 4) return response;
      const value = response.headers.get('retry-after');
      const seconds = value === null ? NaN : Number(value);
      const date = value === null ? NaN : Date.parse(value);
      const delay = Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Number.isFinite(date) ? Math.max(0, date - Date.now()) : 1000 * 2 ** attempt;
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(delay, 20000)));
    }
    return null;
  }

  private async rememberCapability(capability: string, response: PlaneHttpResponse | null): Promise<void> {
    if (!response) return;
    const nextReason = planeFailure(response.status);
    const current = (await this.journal.read()).capabilities[capability];
    if (current && current.status === response.status && current.reason === nextReason) return;
    await this.journal.update(async state => {
      state.capabilities[capability] = { status: response.status, reason: nextReason };
    });
  }

  async getIssue(projectId: string, issueId: string): Promise<PlaneNativeResult<PlaneObject>> {
    const r = await this.request('GET', `${this.issuePath(projectId, issueId)}/`);
    await this.rememberCapability('issue_read', r);
    const value = obj(r?.body);
    return r && r.status >= 200 && r.status < 300 ? (value ? { status: 'confirmed', value, http_status: r.status } : { status: 'outcome_unknown', reason: 'plane_invalid_receipt', http_status: r.status }) : this.failure(r?.status ?? null);
  }

  async getProject(projectId: string): Promise<PlaneNativeResult<PlaneObject>> {
    const r = await this.request('GET', `${this.projectPath(projectId)}/`);
    await this.rememberCapability('project_read', r);
    const value = obj(r?.body);
    return r && r.status >= 200 && r.status < 300 ? (value ? { status: 'confirmed', value, http_status: r.status } : { status: 'outcome_unknown', reason: 'plane_invalid_receipt', http_status: r.status }) : this.failure(r?.status ?? null);
  }

  private async list(path: string, capability: string): Promise<PlaneNativeResult<PlaneObject[]>> {
    const all: PlaneObject[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    let lastStatus: number | null = null;
    for (let page = 0; page < 100; page++) {
      const r = await this.request('GET', `${path}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
      await this.rememberCapability(capability, r);
      lastStatus = r?.status ?? null;
      if (!r || r.status < 200 || r.status >= 300) return this.failure(lastStatus);
      const envelope = record(r.body);
      const raw = Array.isArray(r.body) ? r.body : envelope.results;
      if (!Array.isArray(raw)) return { status: 'outcome_unknown', reason: 'plane_list_invalid', http_status: r.status };
      for (const item of raw) {
        const value = obj(item);
        if (value) all.push(value);
      }
      if (Array.isArray(r.body) || envelope.next_page_results === false || envelope.next_page_results === undefined) {
        return { status: 'confirmed', value: all, http_status: r.status };
      }
      const next = envelope.next_cursor;
      if (typeof next !== 'string' || !next || seen.has(next)) return { status: 'outcome_unknown', reason: 'plane_pagination_incomplete', http_status: r.status };
      seen.add(next);
      cursor = next;
    }
    return { status: 'outcome_unknown', reason: 'plane_pagination_limit', http_status: lastStatus };
  }

  listProjects(): Promise<PlaneNativeResult<PlaneObject[]>> {
    return this.list(`${this.base}/projects/`, 'projects_list');
  }
  listIssues(projectId: string): Promise<PlaneNativeResult<PlaneObject[]>> {
    return this.list(`${this.projectPath(projectId)}/issues/`, 'issues_list');
  }
  listStates(projectId: string): Promise<PlaneNativeResult<PlaneObject[]>> {
    return this.list(`${this.projectPath(projectId)}/states/`, 'states_list');
  }
  listComments(projectId: string, issueId: string): Promise<PlaneNativeResult<PlaneObject[]>> {
    return this.list(`${this.issuePath(projectId, issueId)}/comments/`, 'comments_list');
  }
  listPages(projectId: string): Promise<PlaneNativeResult<PlaneObject[]>> {
    return this.list(this.pagesPath(projectId), 'pages_list');
  }

  async listIssueRelations(projectId: string, issueId: string): Promise<PlaneNativeResult<PlaneIssueRelationsView>> {
    const r = await this.request('GET', this.workItemRelationsPath(projectId, issueId));
    await this.rememberCapability('issue_relations_read', r);
    if (!r || r.status < 200 || r.status >= 300) return this.failure(r?.status ?? null);
    const body = record(r.body);
    const extractIds = (arr: unknown): string[] =>
      Array.isArray(arr)
        ? arr
            .map(entry => {
              const e = record(entry);
              return typeof e.issue_id === 'string' ? e.issue_id : typeof e.id === 'string' ? e.id : '';
            })
            .filter(Boolean)
        : [];
    return {
      status: 'confirmed',
      http_status: r.status,
      value: {
        blocked_by: extractIds(body.blocked_by),
        blocking: extractIds(body.blocking),
        relates_to: extractIds(body.relates_to),
      },
    };
  }

  /**
   * Synchronizes `blocked_by` dependencies for one Plane work item (add missing edges, remove stale edges, read-back verify).
   */
  async syncIssueBlockedBy(projectId: string, issueId: string, desiredBlockedByIds: readonly string[]): Promise<PlaneNativeResult<PlaneIssueRelationsView>> {
    const desiredSet = new Set(desiredBlockedByIds.filter(id => id && id !== issueId));
    const before = await this.listIssueRelations(projectId, issueId);
    if (before.status !== 'confirmed') return before;

    const currentSet = new Set(before.value.blocked_by);
    const toAdd = [...desiredSet].filter(id => !currentSet.has(id));
    const toRemove = [...currentSet].filter(id => !desiredSet.has(id));

    if (toAdd.length > 0) {
      const postRes = await this.request('POST', this.workItemRelationsPath(projectId, issueId), {
        relation_type: 'blocked_by',
        issues: toAdd,
      });
      await this.rememberCapability('issue_relations_create', postRes);
      if (!postRes || postRes.status < 200 || postRes.status >= 300) return this.failure(postRes?.status ?? null);
    }

    for (const staleId of toRemove) {
      const delPath = `${this.workItemRelationsPath(projectId, issueId)}?related_issue=${encodeURIComponent(staleId)}&relation_type=blocked_by`;
      const delRes = await this.request('DELETE', delPath);
      await this.rememberCapability('issue_relations_delete', delRes);
      if (!delRes || delRes.status < 200 || delRes.status >= 300) {
        // If running against an unpatched Plane API without DELETE, surface capability_unavailable cleanly.
        if (delRes?.status === 405 || delRes?.status === 404) {
          return { status: 'capability_unavailable', reason: 'plane_relation_delete_unavailable', http_status: delRes.status };
        }
        return this.failure(delRes?.status ?? null);
      }
    }

    return this.listIssueRelations(projectId, issueId);
  }

  private async writeProjectAttempt(
    attemptKey: string,
    base: Record<string, unknown>,
    projectLead: string | undefined,
    tag: string,
  ): Promise<PlaneNativeResult<PlaneObject>> {
    const body = {
      ...base,
      ...(projectLead ? { project_lead: projectLead } : {}),
      external_source: 'harness',
      external_id: `harness-${tag}`,
    };
    const result = await this.write(attemptKey, 'project', null, null, body, null, tag);
    // A `project_lead` UUID that is not a member of the Plane workspace (synthetic/test actors, PAT-only
    // setups) is rejected with HTTP 400. Project creation must never fail over a cosmetic membership field,
    // so retry once with `project_lead` stripped under a deterministic sibling key: the rejected attempt can
    // no longer poison the primary key, and the confirmed retry is replay-safe across restarts.
    if (projectLead && result.status === 'rejected' && result.http_status === 400) {
      return this.write(
        `${attemptKey}${PROJECT_LEAD_RETRY_SUFFIX}`,
        'project',
        null,
        null,
        { ...base, external_source: 'harness', external_id: `harness-${tag}` },
        null,
        tag,
      );
    }
    return result;
  }

  async createProject(key: string, input: PlaneCreateProjectInput): Promise<PlaneNativeResult<PlaneObject>> {
    const tag = marker(key);
    // Build the body explicitly (never spreading `undefined` keys): the journal digests the payload, so an
    // absent option must produce exactly the same body as omitting the key, or a replay turns into a conflict.
    const base: Record<string, unknown> = { name: input.name, identifier: input.identifier, description: input.description };
    if (input.network !== undefined) base.network = input.network;
    if (input.page_view !== undefined) base.page_view = input.page_view;
    if (input.issue_views_view !== undefined) base.issue_views_view = input.issue_views_view;
    let lastResult = await this.writeProjectAttempt(key, base, input.project_lead, tag);
    if (lastResult.status !== 'conflict' || lastResult.http_status !== 409) return lastResult;

    // Replay fast path: if a prior conflict retry already confirmed under a deterministic sibling key, reuse it.
    const operations = (await this.journal.read()).operations;
    for (const siblingKey of projectSiblingKeys(key)) {
      const saved = operations[siblingKey];
      if (saved && saved.kind === 'project' && saved.state === 'confirmed' && saved.value) {
        return this.result(saved);
      }
    }

    // Idempotent adoption: if Plane already holds a project with our own `external_id`, adopt it instead of renaming.
    const existing = await this.listProjects();
    if (existing.status === 'confirmed') {
      const owned = existing.value.filter(
        item => item.external_source === 'harness' && item.external_id === `harness-${tag}`,
      );
      if (owned.length === 1) {
        return this.finish(key, { status: 'confirmed', value: safeObject(owned[0]!), http_status: existing.http_status });
      }
    }

    // Workspace already has another project with the same name/identifier: retry under deterministic sibling keys
    // with disambiguated name/identifier so creation self-heals and remains replay-safe across restarts.
    let disambiguateName = false;
    let disambiguateIdentifier = false;
    for (let attempt = 1; attempt <= MAX_PROJECT_CONFLICT_RETRIES; attempt++) {
      const reason = lastResult.reason;
      if (reason === 'plane_project_identifier_conflict') {
        disambiguateIdentifier = true;
      } else if (reason === 'plane_project_name_conflict') {
        disambiguateName = true;
      } else {
        disambiguateName = true;
        disambiguateIdentifier = true;
      }
      const retryBase: Record<string, unknown> = {
        ...base,
        ...(disambiguateName ? { name: disambiguateProjectName(input.name, tag, attempt) } : {}),
        ...(disambiguateIdentifier ? { identifier: disambiguateProjectIdentifier(input.identifier, tag, attempt) } : {}),
      };
      const retryResult = await this.writeProjectAttempt(
        `${key}${PROJECT_CONFLICT_RETRY_PREFIX}${attempt}`,
        retryBase,
        input.project_lead,
        tag,
      );
      if (retryResult.status === 'confirmed') return retryResult;
      if (retryResult.status !== 'conflict' || retryResult.http_status !== 409) return retryResult;
      lastResult = retryResult;
    }
    return { status: 'conflict', reason: 'plane_project_conflict_exhausted', http_status: 409 };
  }

  async updateProject(key: string, projectId: string, patch: { name?: string; description?: string }): Promise<PlaneNativeResult<PlaneObject>> {
    return this.write(key, 'update_project', projectId, null, patch, null, marker(key));
  }

  async createIssue(key: string, projectId: string, input: { name: string; description_html: string }): Promise<PlaneNativeResult<PlaneObject>> {
    const tag = marker(key);
    return this.write(key, 'issue', projectId, null, { ...input, external_source: 'harness', external_id: `harness-${tag}` }, null, tag);
  }

  async addComment(key: string, projectId: string, issueId: string, html: string): Promise<PlaneNativeResult<PlaneObject>> {
    const tag = marker(key);
    return this.write(key, 'comment', projectId, issueId, { comment_html: `${html}<p>harness-request-${tag}</p>` }, null, tag);
  }

  async updateIssue(key: string, projectId: string, issueId: string, expectedUpdatedAt: string, patch: Record<string, unknown>): Promise<PlaneNativeResult<PlaneObject>> {
    if (!expectedUpdatedAt) return { status: 'rejected', reason: 'expected_revision_required', http_status: null };
    return this.write(key, 'update_issue', projectId, issueId, patch, expectedUpdatedAt, marker(key));
  }

  async createPage(key: string, projectId: string, input: { name: string; description_html: string }): Promise<PlaneNativeResult<PlaneObject>> {
    return this.write(key, 'page', projectId, null, input, null, marker(key));
  }

  async updatePage(key: string, projectId: string, pageId: string, patch: { name?: string; description_html?: string }): Promise<PlaneNativeResult<PlaneObject>> {
    return this.write(key, 'update_page', projectId, null, patch, null, marker(key), pageId);
  }

  private result(entry: Saved): PlaneNativeResult<PlaneObject> {
    return entry.state === 'confirmed' && entry.value
      ? { status: 'confirmed', value: entry.value, http_status: entry.http_status }
      : {
          status: entry.state === 'dispatching' ? 'outcome_unknown' : (entry.state as 'outcome_unknown' | 'conflict' | 'rejected' | 'capability_unavailable'),
          reason: entry.reason ?? 'plane_dispatch_uncertain',
          http_status: entry.http_status,
        };
  }

  private async write(
    key: string,
    kind: Kind,
    projectId: string | null,
    issueId: string | null,
    body: Record<string, unknown>,
    expectedUpdatedAt: string | null,
    tag: string,
    pageId: string | null = null,
  ): Promise<PlaneNativeResult<PlaneObject>> {
    const payloadDigest = digest({ kind, projectId, issueId, pageId, body, expectedUpdatedAt });
    const start = await this.journal.update(async state => {
      const prior = state.operations[key];
      if (prior) {
        if (prior.payload_digest !== payloadDigest) return { conflict: true, entry: prior, fresh: false };
        return { conflict: false, entry: prior, fresh: false };
      }
      const entry: Saved = {
        key,
        kind,
        payload_digest: payloadDigest,
        projectId,
        issueId,
        pageId,
        body,
        expectedUpdatedAt,
        marker: tag,
        state: 'dispatching',
        http_status: null,
        reason: null,
        value: null,
      };
      state.operations[key] = entry;
      return { conflict: false, entry, fresh: true };
    });
    if (start.conflict) return { status: 'conflict', reason: 'plane_request_key_payload_conflict', http_status: null };
    if (!start.fresh) {
      if (start.entry.state === 'dispatching' || start.entry.state === 'outcome_unknown') return this.reconcile(key);
      return this.result(start.entry);
    }

    if (kind === 'update_issue') {
      const current = await this.getIssue(projectId!, issueId!);
      if (current.status !== 'confirmed') return this.finish(key, current);
      if (current.value.updated_at !== expectedUpdatedAt) {
        return this.finish(key, { status: 'conflict', reason: 'plane_revision_conflict', http_status: current.http_status });
      }
    }

    const path =
      kind === 'project'
        ? `${this.base}/projects/`
        : kind === 'update_project'
          ? `${this.projectPath(projectId!)}/`
          : kind === 'issue'
            ? `${this.projectPath(projectId!)}/issues/`
            : kind === 'comment'
              ? `${this.issuePath(projectId!, issueId!)}/comments/`
              : kind === 'page'
                ? this.pagesPath(projectId!)
                : kind === 'update_page'
                  ? this.pagesPath(projectId!, pageId!)
                  : `${this.issuePath(projectId!, issueId!)}/`;

    const method = kind === 'update_issue' || kind === 'update_project' || kind === 'update_page' ? 'PATCH' : 'POST';
    const response = await this.request(method, path, body);
    const value = obj(response?.body);
    const capName =
      kind === 'project'
        ? 'projects_create'
        : kind === 'update_project'
          ? 'projects_update'
          : kind === 'issue'
            ? 'issues_create'
            : kind === 'comment'
              ? 'comments_create'
              : kind === 'page'
                ? 'pages_create'
                : kind === 'update_page'
                  ? 'pages_update'
                  : 'issue_update';
    await this.rememberCapability(capName, response);

    const result: PlaneNativeResult<PlaneObject> =
      response && response.status >= 200 && response.status < 300 && value
        ? { status: 'confirmed', value: safeObject(value), http_status: response.status }
        : response && response.status >= 200 && response.status < 300
          ? { status: 'outcome_unknown', reason: 'plane_invalid_receipt', http_status: response.status }
          : this.failure(response?.status ?? null, kind, response?.body);
    return this.finish(key, result);
  }

  private async finish(key: string, result: PlaneNativeResult<PlaneObject>): Promise<PlaneNativeResult<PlaneObject>> {
    return this.journal.update(async state => {
      const entry = state.operations[key];
      if (!entry) throw new Error('plane_journal_missing');
      if (entry.state === 'confirmed') return this.result(entry);
      entry.state = result.status;
      entry.http_status = result.http_status;
      entry.reason = result.status === 'confirmed' ? null : result.reason;
      entry.value = result.status === 'confirmed' ? safeObject(result.value) : null;
      return this.result(entry);
    });
  }

  async reconcile(key: string): Promise<PlaneNativeResult<PlaneObject>> {
    const entry = (await this.journal.read()).operations[key];
    if (!entry) return { status: 'outcome_unknown', reason: 'plane_request_not_recorded', http_status: null };
    if (entry.state !== 'dispatching' && entry.state !== 'outcome_unknown') return this.result(entry);
    if (entry.kind === 'update_issue' || entry.kind === 'update_project' || entry.kind === 'update_page') {
      return { status: 'outcome_unknown', reason: 'plane_update_uncertain', http_status: entry.http_status };
    }
    if (entry.kind === 'page') {
      const pages = await this.listPages(entry.projectId!);
      if (pages.status !== 'confirmed') return { status: 'outcome_unknown', reason: 'plane_reconciliation_unavailable', http_status: pages.http_status };
      const matched = pages.value.filter(p => p.name === entry.body.name);
      if (matched.length !== 1) return { status: 'outcome_unknown', reason: matched.length ? 'plane_multiple_request_matches' : 'plane_negative_lookup_not_terminal', http_status: pages.http_status };
      return this.finish(key, { status: 'confirmed', value: safeObject(matched[0]!), http_status: pages.http_status });
    }
    const list =
      entry.kind === 'project'
        ? await this.listProjects()
        : entry.kind === 'issue'
          ? await this.listIssues(entry.projectId!)
          : await this.listComments(entry.projectId!, entry.issueId!);
    if (list.status !== 'confirmed') return { status: 'outcome_unknown', reason: 'plane_reconciliation_unavailable', http_status: list.http_status };
    const found = list.value.filter(item =>
      entry.kind === 'comment'
        ? typeof item.comment_html === 'string' && item.comment_html.includes(`harness-request-${entry.marker}`)
        : item.external_source === 'harness' && item.external_id === entry.body.external_id,
    );
    if (found.length !== 1) {
      return { status: 'outcome_unknown', reason: found.length ? 'plane_multiple_request_matches' : 'plane_negative_lookup_not_terminal', http_status: list.http_status };
    }
    return this.finish(key, { status: 'confirmed', value: safeObject(found[0]!), http_status: list.http_status });
  }

  async deleteOwnedProject(key: string, projectId: string): Promise<PlaneNativeResult<{ id: string }>> {
    const project = await this.getProject(projectId);
    if (project.status !== 'confirmed') return project;
    const operations = (await this.journal.read()).operations;
    // A project created through a `#no-project-lead` or `#conflict-*` retry is journaled under a sibling key.
    const entry = projectSiblingKeys(key)
      .map(candidate => operations[candidate])
      .find(candidate => candidate && candidate.kind === 'project' && candidate.value?.id === projectId);
    if (!entry || project.value.external_source !== 'harness' || project.value.external_id !== entry.body.external_id) {
      return { status: 'rejected', reason: 'plane_cleanup_ownership_unproven', http_status: null };
    }
    const response = await this.request('DELETE', `${this.projectPath(projectId)}/`);
    if (response && response.status >= 200 && response.status < 300) return { status: 'confirmed', value: { id: projectId }, http_status: response.status };
    return this.failure(response?.status ?? null);
  }

  async reconcilePending(): Promise<void> {
    const operations = Object.values((await this.journal.read()).operations);
    for (const entry of operations) {
      if (entry.state === 'dispatching' || entry.state === 'outcome_unknown') await this.reconcile(entry.key);
    }
  }
}
