import { immutable, requireRule, type AttemptPhase, type BindingState, type Role } from './common.js';
export interface ExperienceVersion { readonly id: string; readonly memberId: string; readonly predecessor: string | null; readonly entries: readonly { source: string; text: string }[] }
export interface Member { readonly id: string; readonly teamId: string; readonly role: Role; readonly parentMemberId: string | null; readonly memoryHead: string | null }
export interface BranchSnapshot { readonly id: string; readonly sourceMemberId: string; readonly memoryVersion: string | null; readonly entries: readonly { source: string; text: string }[]; readonly filteredSources: readonly string[] }
export interface Binding { readonly id: string; readonly memberId: string; readonly projectId: string; readonly workitemId: string; readonly workRevision: number; readonly generation: number; readonly role: Role; readonly state: BindingState }
export interface Attempt { readonly id: string; readonly bindingId: string; readonly generation: number; readonly predecessor: string | null; readonly epoch: number; readonly phase: AttemptPhase; readonly writable: boolean }
export function publishExperience(member: Member, expectedHead: string | null, version: ExperienceVersion): Member {
  requireRule(member.memoryHead === expectedHead && version.predecessor === expectedHead, 'memory_revision_conflict');
  requireRule(version.memberId === member.id && version.id !== expectedHead, 'memory_owner');
  immutable(version);
  return immutable({ ...member, memoryHead: version.id });
}
export const RANK_SUBLEVELS_PER_TIER = 3;

/** Computes specialist tier (1-based: 1..3 -> 1, 4..6 -> 2, 7..9 -> 3, ...). */
export function rankTier(rankLevel: number): number {
  const safe = Number.isFinite(rankLevel) ? Math.max(1, Math.floor(rankLevel)) : 1;
  return Math.floor((safe - 1) / RANK_SUBLEVELS_PER_TIER) + 1;
}

/** Computes specialist sublevel within a tier (1..3). Internal/UI only; never shown to Leader. */
export function rankSublevel(rankLevel: number): number {
  const safe = Number.isFinite(rankLevel) ? Math.max(1, Math.floor(rankLevel)) : 1;
  return ((safe - 1) % RANK_SUBLEVELS_PER_TIER) + 1;
}

/** Internal/frontend full rank code (e.g. `1-1`, `1-3`, `2-1`). Never expose to Leader prompts/cards. */
export function formatRankCode(rankLevel: number): string {
  return `${rankTier(rankLevel)}-${rankSublevel(rankLevel)}`;
}

/** Leader-visible tier label (e.g. `1段`, `2段`). Intentionally omits sublevel. */
export function formatRankTierLabel(rankLevel: number): string {
  return `${rankTier(rankLevel)}段`;
}

export function isEvolutionWorkitemId(workitemId: string): boolean {
  return (
    workitemId.startsWith('__reflect__:') ||
    workitemId.startsWith('__fail_reflect__:') ||
    workitemId.startsWith('__merge__:')
  );
}

export function assignmentMode(member: Member, targetTeam: string, busy: boolean, sameTaskRecovery: boolean): 'reuse' | 'fork' | 'queue' {
  if (member.role === 'leader') { requireRule(member.teamId === targetTeam, 'leader_team_fixed'); return 'reuse'; }
  if (member.teamId !== targetTeam) return 'fork';
  // Same-team specialists may execute multiple business workitems concurrently without forking;
  // same-task recovery also reuses directly unless the same workitem is already active.
  if (sameTaskRecovery) return busy ? 'queue' : 'reuse';
  return 'reuse';
}
export function forkMember(source: Member, version: ExperienceVersion | null, target: { id: string; teamId: string; snapshotId: string }, readableSources: readonly string[]): { member: Member; snapshot: BranchSnapshot } {
  requireRule(source.role !== 'leader', 'leader_cannot_fork');
  requireRule((version?.id ?? null) === source.memoryHead, 'uncommitted_memory');
  requireRule(!version || version.memberId === source.id, 'memory_owner');
  const entries = version?.entries ?? [];
  const snapshot = immutable({ id: target.snapshotId, sourceMemberId: source.id, memoryVersion: source.memoryHead,
    entries: entries.filter(e => readableSources.includes(e.source)).map(e => ({ ...e })),
    filteredSources: entries.filter(e => !readableSources.includes(e.source)).map(e => e.source) });
  return immutable({ member: { id: target.id, teamId: target.teamId, role: 'member', parentMemberId: source.id, memoryHead: target.snapshotId }, snapshot });
}
export function reserveBinding(candidate: Binding, existing: readonly Binding[]): Binding {
  requireRule(candidate.state === 'reserved', 'binding_not_reserved');
  requireRule(!existing.some(b => b.state !== 'released' && b.id !== candidate.id && b.projectId === candidate.projectId && b.workitemId === candidate.workitemId && b.workRevision === candidate.workRevision), 'workitem_occupied');
  // Business workitems may run concurrently on the same specialist; personal evolution workitems serialize per member.
  if (candidate.role === 'member' && isEvolutionWorkitemId(candidate.workitemId)) {
    requireRule(
      !existing.some(b => b.state !== 'released' && b.id !== candidate.id && b.memberId === candidate.memberId && isEvolutionWorkitemId(b.workitemId)),
      'member_occupied',
    );
  }
  return immutable({ ...candidate });
}
export function releaseBinding(binding: Binding, evidence: { pmEndConfirmed: boolean; noContinuation: boolean; effectsTerminated: boolean; transferredAndIsolated: boolean; cancelledUnusedReservation: boolean }): Binding {
  requireRule((evidence.pmEndConfirmed && evidence.noContinuation || binding.state === 'reserved' && evidence.cancelledUnusedReservation)
    && (evidence.effectsTerminated || evidence.transferredAndIsolated), 'binding_release_unsafe');
  return immutable({ ...binding, state: 'released' });
}
export function recoverBinding(binding: Binding, existing: readonly Binding[], pmReopenConfirmed: boolean): Binding {
  if (binding.state !== 'released') return immutable({ ...binding });
  requireRule(pmReopenConfirmed, 'reopen_unconfirmed');
  return reserveBinding({ ...binding, state: 'reserved', generation: binding.generation + 1 }, existing);
}
export function recoverAttempt(binding: Binding, previous: Attempt | null, id: string): { previous: Attempt | null; next: Attempt } {
  requireRule(binding.state !== 'released', 'binding_released');
  requireRule(!previous || previous.bindingId === binding.id, 'attempt_binding_mismatch');
  return immutable({ previous: previous ? { ...previous, writable: false } : null,
    next: { id, bindingId: binding.id, generation: binding.generation, predecessor: previous?.id ?? null, epoch: (previous?.epoch ?? 0) + 1, phase: 'created', writable: true } });
}

export type MemberLifecycle = 'active' | 'suspended' | 'retired';
export interface MemberLifecycleRecord { readonly role: Role; readonly lifecycle: MemberLifecycle }

/** Members are never deleted; the only allowed moves are active -> suspended -> retired. */
export function memberLifecycleTransition(from: MemberLifecycle, to: MemberLifecycle): MemberLifecycle {
  requireRule(from === to || from === 'active' && to === 'suspended' || to === 'retired' && from !== 'retired', 'member_lifecycle_transition');
  return to;
}
export function checkMemberRetirable(member: MemberLifecycleRecord, openBindings: number): void {
  requireRule(member.role !== 'leader', 'leader_cannot_retire');
  requireRule(member.lifecycle !== 'retired', 'member_already_retired');
  requireRule(Number.isInteger(openBindings) && openBindings === 0, 'member_occupied');
}

export type MemoryScope = 'member' | 'team';
export type MemoryValidation = 'observed' | 'candidate' | 'validated' | 'deprecated' | 'retracted';
export type MemoryPromotionTarget = 'candidate' | 'validated';
export interface MemorySourceRef { readonly source: string; readonly text: string }
/** Experience content carries applicability conditions so retrieval can refuse unrelated tasks. */
export interface MemoryContent {
  readonly entries: readonly MemorySourceRef[];
  readonly task: string | null;
  readonly tags: readonly string[];
  readonly projectId: string | null;
  readonly conclusion: string;
  readonly limitations: readonly string[];
  readonly confidence: number | null;
  readonly evidence: readonly string[];
  readonly method: string | null;
}
export interface MemoryContentInput {
  readonly entries?: readonly MemorySourceRef[];
  readonly task?: string | null;
  readonly tags?: readonly string[];
  readonly projectId?: string | null;
  readonly conclusion?: string;
  readonly limitations?: readonly string[];
  readonly confidence?: number | null;
  readonly evidence?: readonly string[];
  readonly method?: string | null;
}
export function memoryContent(input: MemoryContentInput): MemoryContent {
  return immutable({
    entries: (input.entries ?? []).map(e => ({ source: e.source, text: e.text })),
    task: input.task ?? null,
    tags: [...(input.tags ?? [])],
    projectId: input.projectId ?? null,
    conclusion: input.conclusion ?? '',
    limitations: [...(input.limitations ?? [])],
    confidence: input.confidence === null || input.confidence === undefined ? null : input.confidence,
    evidence: [...(input.evidence ?? [])],
    method: input.method ?? null,
  });
}
export interface MemoryRecord {
  readonly id: string; readonly memberId: string; readonly teamId: string;
  readonly predecessor: string | null; readonly supersedes: string | null;
  readonly scope: MemoryScope; readonly validation: MemoryValidation;
  readonly content: MemoryContent;
  readonly actorId: string; readonly sourceAttemptId: string | null;
  readonly validatedBy: string | null; readonly validatedAt: string | null;
}
export interface MemoryPromotionRequest {
  readonly target: MemoryPromotionTarget;
  readonly reviewedBy: string;
  /** Settled attempt ids produced by someone other than the observing attempt. */
  readonly evidence: readonly string[];
  readonly method: string;
}
export function memoryPromotionTargets(record: MemoryRecord): readonly MemoryPromotionTarget[] {
  return record.validation === 'observed' ? ['candidate'] : record.validation === 'candidate' ? ['validated'] : [];
}
/** A single success is `observed`; promotion needs an independent reviewer and fresh evidence. */
export function checkMemoryPromotion(record: MemoryRecord, request: MemoryPromotionRequest): void {
  requireRule(memoryPromotionTargets(record).includes(request.target), 'memory_promotion_invalid');
  requireRule(request.reviewedBy.length > 0 && request.reviewedBy !== record.actorId, 'memory_verification_not_independent');
  requireRule(request.method.trim().length > 0, 'memory_validation_method_required');
  const fresh = request.evidence.filter(id => id.length > 0 && id !== record.sourceAttemptId && !record.content.evidence.includes(id));
  requireRule(fresh.length > 0, 'memory_evidence_not_independent');
}
export function promotedMemoryVersion(record: MemoryRecord, request: MemoryPromotionRequest, version: { id: string; at: string }): MemoryRecord {
  checkMemoryPromotion(record, request);
  const evidence = [...new Set([...record.content.evidence, ...request.evidence])];
  const validated = request.target === 'validated';
  return immutable({
    ...record,
    id: version.id,
    predecessor: record.id,
    supersedes: record.id,
    validation: request.target,
    content: { ...record.content, evidence, method: request.method },
    validatedBy: validated ? request.reviewedBy : null,
    validatedAt: validated ? version.at : null,
  });
}

export interface MemoryNeed { readonly task: string; readonly tags: readonly string[]; readonly projectId: string | null }
/** Zero means "no evidence for this need"; callers must not invent expertise beyond retrieved rows. */
export function memoryApplicability(record: MemoryRecord, need: MemoryNeed): number {
  const task = need.task.trim().toLowerCase(), known = (record.content.task ?? '').trim().toLowerCase();
  const taskMatched = task.length > 0 && known.length > 0 && (known.includes(task) || task.includes(known));
  const tags = record.content.tags.map(t => t.toLowerCase()), wanted = need.tags.map(t => t.toLowerCase());
  const overlap = wanted.filter(t => tags.includes(t)).length;
  if (!taskMatched && overlap === 0) return 0;
  const applicability = record.content.projectId === null ? 1 : need.projectId === record.content.projectId ? 2 : 0;
  const confidence = Math.max(0, Math.min(1, record.content.confidence ?? 0));
  return (taskMatched ? 3 : 0) + Math.min(overlap, 2) * 2 + applicability + (record.validation === 'validated' ? 2 : 0) + confidence;
}
export interface MemoryReader { readonly memberId: string; readonly teamId: string; readonly lifecycle: MemberLifecycle }
/** Scope is the ACL: member-private never crosses members, team-scoped never crosses teams, retired readers get nothing. */
export function memoryReadable(record: MemoryRecord, reader: MemoryReader): boolean {
  if (reader.lifecycle !== 'active') return false;
  return record.scope === 'member' ? record.memberId === reader.memberId : record.teamId === reader.teamId;
}
export function filterMemorySources(record: MemoryRecord, readableSources: readonly string[]): { entries: readonly MemorySourceRef[]; filteredSources: readonly string[] } {
  return { entries: record.content.entries.filter(e => readableSources.includes(e.source)), filteredSources: [...new Set(record.content.entries.filter(e => !readableSources.includes(e.source)).map(e => e.source))] };
}
