/**
 * Agent identity — the routing key for role extensions.
 *
 * Identity is assembled by the host from data it already owns (the ContextManifest
 * for leader/worker attempts, the conversation for the PM lane). It is never read
 * from ambient process state: one process can host several agents at once, so
 * `process.env` or a module-level "current role" would collide between instances.
 */

export type AgentRoleKey =
  | 'pm'
  | 'leader_decision'
  | 'workitem_execution'
  | 'direct_execution'
  | 'worker_reflection'
  | 'worker_failure_reflection'
  | 'worker_merge_absorption'
  | 'leader_delivery'
  | 'team_dream';
export type AgentClass = 'pm' | 'leader' | 'worker';

/** Finer routing key → coarse class. Both are exposed to extension specs. */
export const ROLE_CLASS: Readonly<Record<AgentRoleKey, AgentClass>> = {
  pm: 'pm',
  leader_decision: 'leader',
  workitem_execution: 'worker',
  direct_execution: 'leader',
  worker_reflection: 'worker',
  worker_failure_reflection: 'worker',
  worker_merge_absorption: 'worker',
  leader_delivery: 'leader',
  team_dream: 'leader',
};

export const ROLE_KEYS: readonly AgentRoleKey[] = [
  'pm',
  'leader_decision',
  'workitem_execution',
  'direct_execution',
  'worker_reflection',
  'worker_failure_reflection',
  'worker_merge_absorption',
  'leader_delivery',
  'team_dream',
];

/** Authority fence of the run, carried for audit only: extensions never widen it. */
export interface AgentFence {
  binding_id: string;
  binding_generation: number;
  leader_epoch: string;
  attempt_epoch: string;
}

export interface AgentIdentity {
  role: AgentRoleKey;
  agent_class: AgentClass;
  tenant: string | null;
  /** Stable id of this agent instance: conversation for PM, member for leader/worker. */
  instance_id: string;
  project_id: string | null;
  attempt_id: string | null;
  fence: AgentFence | null;
}

export interface AgentIdentityInput {
  role: AgentRoleKey;
  instance_id: string;
  tenant?: string | null;
  project_id?: string | null;
  attempt_id?: string | null;
  fence?: AgentFence | null;
}

export class AgentIdentityError extends Error {
  constructor(readonly code: string, readonly detail: Record<string, unknown> = {}) {
    super(code);
    this.name = 'AgentIdentityError';
  }
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/** Validate and stamp the derived class. Throws `AgentIdentityError` on bad input. */
export function agentIdentity(input: AgentIdentityInput): AgentIdentity {
  if (!ROLE_KEYS.includes(input.role)) throw new AgentIdentityError('role_unknown', { role: input.role });
  if (!nonEmpty(input.instance_id)) throw new AgentIdentityError('instance_id_required', { role: input.role });
  const fence = input.fence ?? null;
  if (fence) {
    if (!nonEmpty(fence.binding_id)) throw new AgentIdentityError('fence_binding_required', { instance_id: input.instance_id });
    if (!Number.isSafeInteger(fence.binding_generation) || fence.binding_generation < 1) {
      throw new AgentIdentityError('fence_generation_invalid', { binding_generation: fence.binding_generation });
    }
  }
  return {
    role: input.role,
    agent_class: ROLE_CLASS[input.role],
    tenant: input.tenant ?? null,
    instance_id: input.instance_id,
    project_id: input.project_id ?? null,
    attempt_id: input.attempt_id ?? null,
    fence,
  };
}