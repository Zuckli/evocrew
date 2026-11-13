/**
 * Leader planning port (WBS-2.3).
 *
 * The planner is an untrusted proposal source: the host validates size, required fields, DAG shape,
 * project scope and approval authority, and then lands the accepted plan through the normal
 * `RevisePlan` command path (outbox included) so the PM projection stays authoritative.
 */
import { DomainError, requireRule, validateDag } from '@harness/domain';
import { digest } from '../../../../packages/db/src/repository.js';
import type { ProjectProjection, WorkItemProjection } from '@harness/contracts';
import type { LeaderReview, LeaderReviewInput } from './review.js';
import { LEADER_PLAN_WORKITEM_ID, isReservedSystemWorkitem } from './activation.js';

export const MAX_PLAN_WORKITEMS = 20, MAX_PLAN_TITLE = 500, MAX_PLAN_ACCEPTANCE = 8;

export interface LeaderPlanWorkItem {
 /** Stable key the planner uses in `depends_on`; the host slugifies `title` when absent. */
 id?: string | null;
 title: string;
 description?: string;
 acceptance_criteria: string[] | string;
 depends_on?: string[];
 estimated_effort?: string | null;
 role_expectation?: string | null;
 preferred_member_id?: string | null;
 required_skills?: string[];
 assignment_mode?: 'specialist' | 'blank_slate' | 'auto';
 output_paths?: string[];
 contract_refs?: string[];
 verify_command?: string | null;
 is_final_delivery?: boolean;
}

export interface LeaderPlanProposal {
 workitems: LeaderPlanWorkItem[];
 rationale: string;
 needs_user_confirmation?: boolean;
 /** Scope and authority claims below are checked by the host and never trusted. */
 project_id?: string | null;
 team_id?: string | null;
 create_project?: boolean;
 create_team?: boolean;
 approves?: boolean;
 approval?: { decision?: string } | null;
}

export interface LeaderPlanInput {
 tenant: string;
 project_id: string;
 project: Pick<ProjectProjection, 'name' | 'lifecycle' | 'plan_digest' | 'plan_revision' | 'workspace_mode'>;
 /** Full projection items: a revision replaces the list, so existing state/evidence/actions must survive. */
 workitems: WorkItemProjection[];
 pending_mailbox: { id: string; seq: string; kind: string; text: string }[];
 team: { id: string; name: string; leader_id: string; members: { id: string; name: string; role: string }[] };
 policy: { mode: string | null; version: number };
 previous_plan_summary: string | null;
 leader: { epoch: number; holder: string };
}

export interface LeaderPlannerHooks { signal?: AbortSignal }
/** WF4 binds the real Pi planner to this port; the host calls nothing else. */
export interface LeaderPlanner {
 readonly name: string;
 plan(input: LeaderPlanInput, hooks?: LeaderPlannerHooks): Promise<LeaderPlanProposal>;
 /** Reviews a settled member result: accept, rework or request a supplement — never an implicit done. */
 review(input: LeaderReviewInput): Promise<LeaderReview>;
}

export interface PlannedWorkItem {
 id: string; title: string; description: string; acceptance_criteria: string[]; depends_on: string[]; estimated_effort: string | null;
 role_expectation?: string;
 preferred_member_id?: string | null; required_skills?: string[]; assignment_mode?: 'specialist' | 'blank_slate' | 'auto'; output_paths?: string[];
 contract_refs?: string[]; verify_command?: string; is_final_delivery?: boolean;
}
export interface NormalizedLeaderPlan { workitems: WorkItemProjection[]; planned: PlannedWorkItem[]; rationale: string; needs_user_confirmation: boolean; digest: string;
 /** Live items the new plan dropped: still in the list, but terminal and out of every open count. */ superseded: string[] }
export type LeaderPlanValidation = { ok: true; plan: NormalizedLeaderPlan } | { ok: false; code: string; detail: string };

const reject = (code: string, detail: string): LeaderPlanValidation => ({ ok: false, code, detail });
const slug = (value: string): string => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 120);
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** States a plan revision may drop: the item never produced evidence and no acceptance holds it. */
const DROPPABLE = new Set(['proposed', 'ready', 'blocked', 'paused']);
/**
 * A live item a new plan must keep even when the plan does not mention it.
 *
 * Reserved system items (`__reflect__:*` and friends) are created by control-loop ticks, never by the
 * proposal, so a plan that silently dropped them killed the reflection turn it was still owed — and the
 * item came back as `superseded`, which no tick can ever execute again.
 */
const retainedLive = (item: WorkItemProjection, referenced: ReadonlySet<string>): boolean =>
 item.id === LEADER_PLAN_WORKITEM_ID || isReservedSystemWorkitem(item.id) || item.accepted === true || (item.evidence ?? []).length > 0 || !DROPPABLE.has(item.state) || referenced.has(item.id);

/** Accepts `string` or `string[]`; anything blank is dropped so "no acceptance criteria" is detectable. */
export function normalizeAcceptance(value: string[] | string | undefined): string[] {
 const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
 return list.map(item => text(item)).filter(item => item.length > 0).slice(0, MAX_PLAN_ACCEPTANCE);
}

/**
 * Host validation. A single violation rejects the whole plan: never a partial plan, never a
 * silently dropped workitem, never a cross-project or self-approved write.
 */
export function validateLeaderPlan(input: LeaderPlanInput, proposal: LeaderPlanProposal): LeaderPlanValidation {
 if (text(proposal.project_id)) return reject('leader_scope_violation', `plan targets project ${text(proposal.project_id)} instead of ${input.project_id}`);
 if (proposal.create_project === true) return reject('leader_scope_violation', 'leader may not create projects');
 if (proposal.create_team === true) return reject('leader_scope_violation', 'leader may not create teams');
 if (text(proposal.team_id) && text(proposal.team_id) !== input.team.id) return reject('leader_scope_violation', `plan targets team ${text(proposal.team_id)} instead of ${input.team.id}`);
 if (proposal.approves === true || text(proposal.approval?.decision).length > 0) return reject('leader_self_approval', 'leader may not approve its own plan');
 if (!text(proposal.rationale)) return reject('leader_plan_rationale_missing', 'plan rationale is required');

 const items = Array.isArray(proposal.workitems) ? proposal.workitems : [];
 if (items.length < 1) return reject('leader_plan_empty', 'plan needs at least one workitem');
 if (items.length > MAX_PLAN_WORKITEMS) return reject('leader_plan_too_large', `${items.length} workitems exceeds ${MAX_PLAN_WORKITEMS}`);

 const existing = new Map(input.workitems.map(item => [item.id, item]));
 const keys: string[] = [], titles = new Map<string, string>();
 for (const [index, item] of items.entries()) {
  const title = text(item?.title);
  if (!title || title.length > MAX_PLAN_TITLE) return reject('leader_plan_title_missing', `workitem ${index} needs a title of 1..${MAX_PLAN_TITLE} characters`);
  const criteria = normalizeAcceptance(item?.acceptance_criteria);
  if (!criteria.length) return reject('leader_plan_acceptance_missing', `workitem ${index} needs acceptance criteria`);
  const key = text(item?.id) || slug(title) || `workitem-${index + 1}`;
  if (keys.includes(key)) return reject('leader_plan_duplicate_workitem', `workitem key ${key} is used twice`);
  keys.push(key); titles.set(key, title);
 }

 const known = new Set<string>([...existing.keys(), ...keys]);
 const plannedKeys = new Set(keys), edges: Record<string, string[]> = {};
 for (const item of input.workitems) edges[item.id] = [...item.dependencies];
 const planned: PlannedWorkItem[] = [];
 for (const [index, item] of items.entries()) {
  const key = keys[index]!;
  const depends = [...new Set((Array.isArray(item?.depends_on) ? item.depends_on : []).map(dep => text(dep)).filter(dep => dep.length > 0))];
  for (const dep of depends) if (!known.has(dep)) return reject('leader_plan_dependency_unknown', `workitem ${key} depends on unknown ${dep}`);
  const prior = existing.get(key);
  // In `sandbox_v1`, `depends_on` is authoritative for revised unaccepted items (re-gated by PlanConfirmationBanner),
  // allowing Leader to split upstream workitems or reorder/parallelize existing IDs without zombie edges.
  edges[key] =
   input.project.workspace_mode === 'sandbox_v1' && !prior?.accepted
    ? depends
    : [...new Set([...(prior?.dependencies ?? []).filter(dep => known.has(dep)), ...depends])];
  planned.push({
   id: key, title: titles.get(key)!, description: text(item?.description), acceptance_criteria: normalizeAcceptance(item?.acceptance_criteria), depends_on: depends, estimated_effort: text(item?.estimated_effort) || null,
   ...(text(item?.role_expectation) ? { role_expectation: text(item?.role_expectation).slice(0, 1000) } : {}),
   ...(text(item?.preferred_member_id) ? { preferred_member_id: text(item?.preferred_member_id) } : {}),
   ...(Array.isArray(item?.required_skills) && item.required_skills.length ? { required_skills: item.required_skills.map(s => text(s)).filter(Boolean) } : {}),
   ...(item?.assignment_mode === 'specialist' || item?.assignment_mode === 'blank_slate' || item?.assignment_mode === 'auto' ? { assignment_mode: item.assignment_mode } : {}),
   ...(Array.isArray(item?.output_paths) && item.output_paths.length ? { output_paths: item.output_paths.map(p => text(p)).filter(Boolean) } : {}),
   ...(Array.isArray(item?.contract_refs) && item.contract_refs.length
    ? {
       contract_refs: item.contract_refs
        .map(p => text(p).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''))
        .filter(p => p.length > 0 && p.length <= 240 && !p.includes('..'))
        .slice(0, 10),
      }
    : {}),
   ...(text(item?.verify_command) ? { verify_command: text(item?.verify_command).slice(0, 500) } : {}),
   ...(item?.is_final_delivery === true ? { is_final_delivery: true } : {}),
  });
 }
 try { validateDag(edges); } catch (error) {
  if (error instanceof DomainError && error.code === 'dependency_cycle') return reject('leader_plan_dependency_cycle', 'plan dependencies contain a cycle');
  throw error;
 }
 // Parallel output_paths ownership check: two unaccepted planned items with no dependency path between them may not write overlapping paths.
 const normPath = (p: string): string => p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
 const pathOverlaps = (a: string, b: string): boolean => Boolean(a && b && (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)));
 const canReachEdge = (start: string, target: string): boolean => {
  const visited = new Set<string>(), stack = [...(edges[start] ?? [])];
  while (stack.length) {
   const cur = stack.pop()!;
   if (cur === target) return true;
   if (visited.has(cur)) continue;
   visited.add(cur);
   for (const next of edges[cur] ?? []) stack.push(next);
  }
  return false;
 };
 for (let i = 0; i < planned.length; i++) {
  const itemA = planned[i]!;
  if (existing.get(itemA.id)?.accepted) continue;
  const pathsA = (itemA.output_paths ?? []).map(normPath).filter(Boolean);
  if (!pathsA.length) continue;
  for (let j = i + 1; j < planned.length; j++) {
   const itemB = planned[j]!;
   if (existing.get(itemB.id)?.accepted) continue;
   const pathsB = (itemB.output_paths ?? []).map(normPath).filter(Boolean);
   if (!pathsB.length) continue;
   if (canReachEdge(itemA.id, itemB.id) || canReachEdge(itemB.id, itemA.id)) continue;
   const hit = pathsA.find(pa => pathsB.some(pb => pathOverlaps(pa, pb)));
   if (hit) return reject('overlapping_parallel_output_paths', `parallel workitems ${itemA.id} and ${itemB.id} declare overlapping output path ${hit}`);
  }
 }
 // Anything the new plan still depends on stays live, whatever its state.
 const referenced = new Set<string>();
 for (const key of plannedKeys) for (const dep of edges[key] ?? []) referenced.add(dep);

 const plannedMap = new Map(planned.map(p => [p.id, p]));
 const buildMeta = (p: PlannedWorkItem | undefined): WorkItemProjection['meta'] | undefined => {
  if (!p) return undefined;
  const hasExplicitHints = Boolean(
   p.role_expectation ||
   p.preferred_member_id ||
   p.required_skills?.length ||
   p.assignment_mode ||
   p.output_paths?.length ||
   p.contract_refs?.length ||
   p.verify_command ||
   p.is_final_delivery,
  );
  if (input.project.workspace_mode !== 'sandbox_v1' && !hasExplicitHints) return undefined;
  return {
   ...(p.description ? { description: p.description } : {}),
   ...(p.acceptance_criteria.length ? { acceptance_criteria: p.acceptance_criteria } : {}),
   ...(p.role_expectation ? { role_expectation: p.role_expectation } : {}),
   ...(p.preferred_member_id ? { preferred_member_id: p.preferred_member_id } : {}),
   ...(p.required_skills?.length ? { required_skills: p.required_skills } : {}),
   ...(p.assignment_mode ? { assignment_mode: p.assignment_mode } : {}),
   ...(p.output_paths?.length ? { output_paths: p.output_paths } : {}),
   ...(p.contract_refs?.length ? { contract_refs: p.contract_refs } : {}),
   ...(p.verify_command ? { verify_command: p.verify_command } : {}),
   ...(p.is_final_delivery ? { is_final_delivery: true } : {}),
  };
 };

 const workitems: WorkItemProjection[] = [], superseded: string[] = [];
 // A plan is the *whole* current plan, not an append: live items it no longer mentions are kept only
 // when history or a dependency still needs them, and are otherwise marked superseded in place.
 for (const item of input.workitems) {
  if (plannedKeys.has(item.id)) {
   const nextMeta = buildMeta(plannedMap.get(item.id)) ?? item.meta;
   workitems.push({ ...item, dependencies: edges[item.id] ?? [...item.dependencies], title: titles.get(item.id) ?? item.title, ...(nextMeta ? { meta: nextMeta } : {}) });
   continue;
  }
  if (retainedLive(item, referenced)) { workitems.push(item); continue; }
  superseded.push(item.id);
  workitems.push({ ...item, state: 'superseded', revision: item.revision + 1 });
 }
 for (const item of planned) {
  if (existing.has(item.id)) continue;
  const ready = item.depends_on.length === 0;
  const meta = buildMeta(item);
  workitems.push({ id: item.id, title: item.title, revision: 1, state: ready ? 'ready' : 'proposed', dependencies: item.depends_on.filter(dep => known.has(dep)), evidence: [], accepted: false, ...(meta ? { meta } : {}) });
 }
 const byId = new Map(workitems.map(item => [item.id, item]));
 return { ok: true, plan: { workitems: workitems.map(item => byId.get(item.id)!), planned, rationale: text(proposal.rationale), needs_user_confirmation: proposal.needs_user_confirmation === true, digest: digest({ project_id: input.project_id, workitems }), superseded } };
}
