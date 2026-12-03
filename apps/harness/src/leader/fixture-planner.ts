/**
 * Deterministic planning fixture (WBS-2.3). It produces one new workitem per existing workitem plus
 * one, chained as a linear DAG, so tests can assert exact plan contents without a model. The
 * invalid modes exercise every host validation branch. WF4 supplies the real Pi planner.
 */
import type { LeaderPlanInput, LeaderPlanProposal, LeaderPlanner, LeaderPlannerHooks } from './planner.js';
import { deterministicReview, type LeaderReview, type LeaderReviewInput } from './review.js';

export type FixturePlannerMode = 'valid' | 'empty' | 'cycle' | 'unknown_dependency' | 'cross_project' | 'self_approval' | 'oversized' | 'slow';

export interface FixturePlannerOptions {
 mode?: FixturePlannerMode;
 /** Number of planned workitems; defaults to `existing + 1`. */
 workitems?: number;
 /** Wall-clock delay, so a slow planner can be tested against the control loop. */
 delayMs?: number;
 /** Called when the planner starts running. */
 onStart?: () => void;
}

const abortable = (ms: number, signal?: AbortSignal): Promise<void> => new Promise<void>((resolve, reject) => {
 const timer = setTimeout(resolve, ms);
 if (!signal) return;
 const abort = (): void => { clearTimeout(timer); reject(new Error('leader_plan_aborted')); };
 if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
});

export class FixtureLeaderPlanner implements LeaderPlanner {
 readonly name = 'fixture';
 constructor(private readonly options: FixturePlannerOptions = {}) {}

 async plan(input: LeaderPlanInput, hooks: LeaderPlannerHooks = {}): Promise<LeaderPlanProposal> {
  this.options.onStart?.();
  const delayMs = this.options.delayMs ?? 0;
  if (delayMs > 0) await abortable(delayMs, hooks.signal);
  const mode = this.options.mode ?? 'valid';
  const count = this.options.workitems ?? Math.max(1, input.workitems.length + 1);
  const workitems = Array.from({ length: count }, (_unused, index) => ({
   id: `plan-${index + 1}`,
   title: `规划工作项 ${index + 1}`,
   description: `第 ${index + 1} 个由 Leader 规划生成的交付步骤`,
   acceptance_criteria: [`工作项 ${index + 1} 的产物已通过验收检查`, `工作项 ${index + 1} 的证据已登记`],
   depends_on: index === 0 ? [] : [`plan-${index}`],
   estimated_effort: index === 0 ? 'S' : 'M',
  }));
  const rationale = `基于 ${input.pending_mailbox.length} 条待处理消息与 ${input.workitems.length} 个现有工作项，规划 ${count} 个交付步骤。`;
  switch (mode) {
   case 'empty': return { workitems: [], rationale };
   case 'cycle': return { workitems: workitems.map(item => ({ ...item, depends_on: item.id === 'plan-1' ? ['plan-2'] : item.id === 'plan-2' ? ['plan-1'] : item.depends_on })), rationale };
   case 'unknown_dependency': return { workitems: workitems.map(item => (item.id === 'plan-1' ? { ...item, depends_on: ['missing-workitem'] } : item)), rationale };
   case 'cross_project': return { workitems, rationale, project_id: 'another-project' };
   case 'self_approval': return { workitems, rationale, approves: true };
   case 'oversized': return { workitems: [...workitems, ...Array.from({ length: 21 }, (_unused, index) => ({ ...workitems[0]!, id: `extra-${index}` }))], rationale };
   default: return { workitems, rationale, needs_user_confirmation: false };
  }
 }

 /** Default review rules; a fixture never accepts a result it was not shown evidence for. */
 async review(input: LeaderReviewInput): Promise<LeaderReview> { return deterministicReview(input); }
}