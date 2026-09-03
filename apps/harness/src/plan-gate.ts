/**
 * Plan Confirmation Gate.
 *
 * A `sandbox_v1` project only executes a plan the user approved. The gate used to be a one-shot:
 * `plan_confirmed_revision === 0`. Any later Leader re-plan (new workitems, reworked ids) therefore ran
 * with no user in the loop at all — the user saw six new workitems appear out of nowhere.
 *
 * The gate is now bound to *what* was approved, not to a counter: `plan_confirmed_digest` is the digest
 * of the business workitems (id, title, dependencies) at the moment the user confirmed. A revision that
 * only touches runtime state (dispatch promo, review bumps, reserved `__reflect__` turns) leaves the
 * digest unchanged and stays ungated; a revision that adds, renames or re-wires business work re-opens
 * the gate.
 */
import { createHash } from 'node:crypto';
import type { ProjectProjection, WorkItemProjection } from '@harness/contracts';
import { isReservedSystemWorkitem } from './leader/activation.js';

const liveBusiness = (workitems: readonly WorkItemProjection[] | undefined): WorkItemProjection[] =>
  (workitems ?? []).filter(w => !isReservedSystemWorkitem(w.id) && w.state !== 'superseded' && w.state !== 'cancelled');

/** Stable across state/revision changes of the same work: only the shape & specs of the plan count. */
export function businessPlanDigest(workitems: readonly WorkItemProjection[] | undefined): string {
  const rows = liveBusiness(workitems)
    .map(w => [
      w.id,
      w.title,
      [...(w.dependencies ?? [])].sort(),
      w.meta?.description ?? '',
      [...(w.meta?.acceptance_criteria ?? [])],
      [...(w.meta?.contract_refs ?? [])].sort(),
      w.meta?.verify_command ?? '',
    ])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return `sha256:${createHash('sha256').update(JSON.stringify(rows)).digest('hex')}`;
}

/**
 * True when the project is waiting for the user to approve the current plan.
 *
 * A project confirmed before digests were recorded carries only `plan_confirmed_revision`; for those the
 * comparison falls back to "the plan moved past the approved revision", which re-opens the gate once and
 * is closed for good by the next confirmation.
 */
export function planAwaitsConfirmation(data: Pick<ProjectProjection, 'workspace_mode' | 'workitems' | 'plan_confirmed_revision' | 'plan_confirmed_digest' | 'plan_revision'> | null | undefined): boolean {
  if (!data || data.workspace_mode !== 'sandbox_v1') return false;
  if (liveBusiness(data.workitems).length === 0) return false;
  const confirmedDigest = typeof data.plan_confirmed_digest === 'string' ? data.plan_confirmed_digest : '';
  if (confirmedDigest) return confirmedDigest !== businessPlanDigest(data.workitems);
  return Number(data.plan_confirmed_revision ?? 0) < Number(data.plan_revision ?? 0);
}