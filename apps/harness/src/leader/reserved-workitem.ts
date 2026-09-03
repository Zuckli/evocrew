/**
 * Reserved system workitems (`__leader_plan__`, `__leader_deliver__`, `__reflect__:*`) are created by the
 * control loop, not by the Leader's plan proposal. Two things must therefore hold:
 *
 * 1. A plan revision never supersedes them — the model does not know they exist, so "the plan no longer
 *    mentions it" says nothing about whether the turn is still wanted (`retainedLive` in planner.ts).
 * 2. A control-loop tick never assumes "revision 1": when the item it wants is missing, superseded or
 *    otherwise not executable, it re-declares the item at `revision + 1` and assigns that exact revision.
 *    Hard-coding revision 1 made every later tick fail with `work_revision_conflict` forever.
 */
import type { WorkItemProjection } from '@harness/contracts';

/** States in which an existing reserved item can be assigned as-is. */
const EXECUTABLE = new Set(['ready', 'in_progress']);

export interface ReservedWorkitemPlan {
  workitems: WorkItemProjection[];
  /** The revision to pass to `assign` — the live one when reused, the new one when re-declared. */
  revision: number;
  changed: boolean;
}

export interface ReservedWorkitemSpec {
  id: string; title: string; meta?: WorkItemProjection['meta'];
}

export function planReservedWorkitem(live: readonly WorkItemProjection[], spec: ReservedWorkitemSpec): ReservedWorkitemPlan {
  const workitems = [...live];
  const index = workitems.findIndex(item => item.id === spec.id);
  const current = index >= 0 ? workitems[index] : undefined;
  if (current && EXECUTABLE.has(current.state) && current.accepted !== true) {
    return { workitems, revision: Number(current.revision), changed: false };
  }
  const revision = current ? Number(current.revision) + 1 : 1;
  const next: WorkItemProjection = {
    id: spec.id,
    title: spec.title,
    revision,
    state: 'ready',
    // A reserved turn is self-contained: inherited edges from an earlier plan revision could block it.
    dependencies: [],
    evidence: [],
    accepted: false,
    ...(spec.meta ?? current?.meta ? { meta: (spec.meta ?? current?.meta)! } : {}),
  };
  if (index >= 0) workitems[index] = next;
  else workitems.push(next);
  return { workitems, revision, changed: true };
}

/**
 * Domain rule failures that mean "my snapshot of the plan/turn is out of date", not "the loop is broken".
 * A background tick must defer these to the next cycle: throwing aborts the whole control cycle, and the
 * cycle is the only thing that can refresh the projection and dispatch again.
 */
export const STALE_TURN_CODES: ReadonlySet<string> = new Set([
  'project_stale',
  'work_revision_conflict',
  'work_not_executable',
  'dependencies_unaccepted',
  'project_not_active',
  'leader_fenced',
  'leader_lane_busy',
  'recovery_waiting_original_member',
]);