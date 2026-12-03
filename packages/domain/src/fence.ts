import { immutable, requireRule, type Role } from './common.js';
export interface Fence { authorityEpoch: string; leaderEpoch: number; attemptEpoch: number; bindingGeneration: number }
export interface LeaderLane { leaderId: string; projectId: string; epoch: number; holder: string | null; deadline: number; slot: 'decision' | 'direct_execution' | null }
export function claimLeader(lane: LeaderLane, holder: string, now: number, ttl: number, slot: 'decision' | 'direct_execution'): LeaderLane {
  requireRule(ttl > 0 && (lane.holder === null || lane.deadline <= now), 'leader_lane_busy');
  return immutable({ ...lane, holder, deadline: now + ttl, epoch: lane.epoch + 1, slot });
}
export function validateFence(input: Fence, current: Fence, serverRole: Role | 'watcher', valid: { lease: boolean; binding: boolean; plan: boolean; dependencies: boolean; policy: boolean; watcherClaim?: boolean }): void {
  requireRule(input.authorityEpoch === current.authorityEpoch, 'authority_fenced');
  requireRule(valid.lease && valid.policy, 'lease_or_policy_fenced');
  if (serverRole === 'watcher') { requireRule(valid.watcherClaim, 'watcher_fenced'); return; }
  requireRule(valid.binding && valid.plan && valid.dependencies, 'execution_invalidated');
  requireRule(input.bindingGeneration === current.bindingGeneration && input.attemptEpoch === current.attemptEpoch, 'attempt_fenced');
  if (serverRole === 'leader') requireRule(input.leaderEpoch === current.leaderEpoch, 'leader_fenced');
}
export function validateDag(edges: Readonly<Record<string, readonly string[]>>): void {
  const visiting = new Set<string>(), done = new Set<string>();
  function visit(id: string): void {
    requireRule(!visiting.has(id), 'dependency_cycle');
    if (done.has(id)) return;
    visiting.add(id); for (const dep of edges[id] ?? []) visit(dep); visiting.delete(id); done.add(id);
  }
  Object.keys(edges).forEach(visit);
}
