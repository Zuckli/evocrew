import { z } from 'zod';
import {
  type Digest,
  type Id,
  type JsonObject,
  type Revision,
  type Timestamp,
  evidenceRefSchema,
  idSchema,
  jsonObjectSchema,
  jsonValueSchema,
  revisionSchema,
  timestampSchema,
} from './common.js';
import type { AssetRef, AssetVersionView } from './assets.js';
import { type JobObservation, jobObservationSchema } from './jobs.js';
import type { ResourceLeaseObservation } from './jobs.js';
import type { RecoveryPlan } from './recovery.js';
import type { PlanPresentation } from './decisions.js';
import type { RunSummary, RunView, AttemptView, TimelineEvent } from './run-view.js';
import type { TeamView, MemberView, BindingView } from './members.js';
import type { MemoryVersionView } from './memory.js';
import type { SideChatContext } from './side-chat.js';
import type { ApprovalRequestView } from './approval-requests.js';

/**
 * C-PORTS · ModuleContext 与内部 ports（CONTRACTS.md §6.1）。
 *
 * 只冻结 ABI：stores 只暴露具名存储方法（不向业务模块提供任意 SQL），
 * LocalTransaction 不含远端 port；外部 I/O 一律事务外调用后以 CAS 提交。
 */
export interface LocalTransaction {
  readonly id: string;
}

/** clock/ids 可注入测试；ids.next(kind) 只生产稳定前缀的 Id。 */
export interface ClockPort {
  now(): Timestamp;
  nowMillis(): number;
}

export interface IdPort {
  next(kind: string): Id;
}

/** 领域事件联合：kind 必须在 public-events/领域目录内，payload 为脱敏后数据。 */
export const domainEventSchema = z
  .object({
    kind: idSchema,
    aggregate_id: idSchema,
    aggregate_revision: revisionSchema,
    payload: jsonObjectSchema,
  })
  .strict();
export type DomainEvent = z.infer<typeof domainEventSchema>;

/** appendDomain 的入参：同事务本地写入 + outbox。 */
export interface DomainEventPort {
  appendDomain(tx: LocalTransaction, event: DomainEvent): Promise<void>;
}

export const actionScopeSchema = z
  .object({
    tenant_id: idSchema,
    actor_id: idSchema,
    scope: idSchema,
    project_id: idSchema.nullable(),
    workspace_id: idSchema.nullable(),
  })
  .strict();
export type ActionScope = z.infer<typeof actionScopeSchema>;

/** 具名 Granted/Denied；不返回任意字符串。 */
export type AuthorizationDecision =
  | { readonly granted: true; readonly scope: ActionScope }
  | { readonly granted: false; readonly code: string; readonly scope: ActionScope };

export interface AuthorizationPort {
  check(ctx: ModuleContext, scope: ActionScope): Promise<AuthorizationDecision>;
}

export const capabilityStatusSchema = z.enum(['verified', 'unverified', 'unavailable']);
export type CapabilityStatus = z.infer<typeof capabilityStatusSchema>;

/** 旧 profile 显式转换；preflight GET+PATCH 不能标原子 CAS。 */
export const capabilityProfileSchema = z
  .object({
    backend: idSchema,
    version: z.string().min(1).max(100),
    fixture: z.boolean(),
    capabilities: z
      .array(
        z
          .object({
            name: idSchema,
            status: capabilityStatusSchema,
            evidence_at: timestampSchema,
            evidence_ref: idSchema.nullable(),
            scope: z.string().min(1).max(300),
          })
          .strict(),
      )
      .max(200),
    idempotency: z
      .object({
        atomic: z.boolean(),
        scope: z.string().min(1).max(300),
        retention_ms: z.number().int().nonnegative(),
        parameter_conflict: z.boolean(),
        verified: z.boolean(),
      })
      .strict(),
    conditional_writes: z
      .object({ mode: z.enum(['atomic', 'preflight_only', 'none']), verified: z.boolean() })
      .strict(),
  })
  .strict();
export type CapabilityProfileV2 = z.infer<typeof capabilityProfileSchema>;

export interface CapabilityPort {
  profile(backend: string): Promise<CapabilityProfileV2>;
}

/** `not_found{observation}` 仅对账观察，不是成功或未派发证明。 */
export const typedAdapterResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('confirmed'), receipt: jsonObjectSchema }).strict(),
  z.object({ status: z.literal('rejected'), code: idSchema, reason: z.string().min(1).max(4000) }).strict(),
  z.object({ status: z.literal('conflict'), expected: jsonValueSchema, actual: jsonValueSchema }).strict(),
  z
    .object({
      status: z.literal('outcome_unknown'),
      reason: z.string().min(1).max(4000),
      reconcile_after: timestampSchema,
      request_key: idSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal('capability_unavailable'),
      capability: idSchema,
      evidence: evidenceRefSchema.nullable(),
    })
    .strict(),
  z.object({ status: z.literal('not_found'), observation: jobObservationSchema }).strict(),
]);
export type TypedAdapterResult = z.infer<typeof typedAdapterResultSchema>;

export interface ControlStore {
  withTransaction<T>(fn: (tx: LocalTransaction) => Promise<T>): Promise<T>;
  loadProjectSource(tenant: Id, projectId: Id): Promise<{ projectId: Id; revision: Revision; sourceRevision: Revision | null; digest: Digest | null } | null>;
  claimLeaderLane(input: { tenant: Id; projectId: Id; holder: Id; ttlMs: number; slot: 'decision' | 'direct_execution' }): Promise<{ laneId: Id; epoch: Revision }>;
  compareAndSetCommand(input: { tenant: Id; projectId: Id; actor: Id; key: Id; digest: Digest }): Promise<{ commandId: Id; revision: Revision }>;
  appendMailbox(input: { tenant: Id; projectId: Id; sourceKey: Id; kind: string; payload: JsonObject }): Promise<{ mailboxId: Id; seq: string }>;
  appendOutbox(input: { tenant: Id; aggregateId: Id; revision: Revision; kind: string; payload: JsonObject }): Promise<{ outboxId: Id }>;
}

export interface MemberStore {
  reserveBinding(input: { tenant: Id; projectId: Id; workitemId: Id; workRevision: Revision; memberId: Id; role: 'member' | 'leader' }): Promise<BindingView>;
  releaseBindingWithEvidence(input: { tenant: Id; bindingId: Id; generation: Revision; evidence: readonly z.infer<typeof evidenceRefSchema>[] }): Promise<BindingView>;
  forkAtSnapshot(input: { tenant: Id; sourceMemberId: Id; snapshotId: Id; targetTeamId: Id; requestKey: Id }): Promise<MemberView>;
  appendMemoryVersion(input: { tenant: Id; memberId: Id; predecessor: Id | null; validation: string }): Promise<MemoryVersionView>;
  compareAndSetMemoryHead(input: { tenant: Id; memberId: Id; expectedHead: Id | null; nextHead: Id }): Promise<MemberView>;
}

export interface AssetStore {
  createUploadIntent(input: { tenant: Id; projectId: Id; clientUploadId: Id }): Promise<{ intentId: Id }>;
  recordVerification(input: { tenant: Id; intentId: Id; objectVersion: Id; digest: Digest; byteLength: number }): Promise<{ transferId: Id }>;
  markRegistrationPending(input: { tenant: Id; transferId: Id }): Promise<void>;
  confirmRegistration(input: { tenant: Id; transferId: Id; pmReceiptId: Id }): Promise<AssetVersionView>;
  lookupFixedVersion(input: { tenant: Id; projectId: Id; assetId: Id; version: Id }): Promise<AssetVersionView | null>;
}

export interface ExecutionStore {
  claimActivation(input: { tenant: Id; workerIncarnationId: Id; kinds: readonly string[]; ttlMs: number }): Promise<{ activationId: Id; leaseId: Id; leaseGeneration: Revision } | null>;
  renewActivation(input: { tenant: Id; activationId: Id; leaseId: Id; leaseGeneration: Revision; workerIncarnationId: Id; ttlMs: number }): Promise<{ expiresAt: Timestamp }>;
  appendContiguousEvents(input: { tenant: Id; activationId: Id; batchId: Id; localSeqs: readonly number[] }): Promise<{ highwater: number; duplicate: boolean }>;
  publishSnapshotCAS(input: { tenant: Id; activationId: Id; expectedGeneration: Revision }): Promise<{ snapshotRef: Id; generation: Revision }>;
  settleActivationCAS(input: { tenant: Id; activationId: Id; expectedSnapshotGeneration: Revision; outcome: 'succeeded' | 'failed' | 'cancelled' | 'unknown' }): Promise<{ revision: Revision }>;
  beginRecovery(input: { tenant: Id; predecessorAttemptId: Id; plan: RecoveryPlan }): Promise<{ recoveryId: Id }>;
}

export interface ProjectionStore {
  applySourceOnce(input: { tenant: Id; streamId: Id; sourceKey: Id; event: DomainEvent; viewChange: JsonObject }): Promise<{ streamSeq: string; projectionRevision: Revision }>;
  readSnapshotWithCursor(input: { tenant: Id; streamId: Id }): Promise<{ eventCursor: string; projectionRevision: Revision; retentionFloor: string } | null>;
  readAfter(input: { tenant: Id; streamId: Id; after: string; limit: number }): Promise<readonly DomainEvent[]>;
  trimBefore(input: { tenant: Id; streamId: Id; before: string }): Promise<{ retentionFloor: string }>;
}

export interface PmPort {
  readProject(tenant: Id, projectId: Id): Promise<{ sourceRevision: Revision; receiptId: Id } | null>;
  readPolicy(tenant: Id, scope: Id): Promise<{ mode: 'request_approval' | 'full_access' | null; version: Revision } | null>;
  execute(input: { tenant: Id; requestKey: Id; payloadDigest: Digest; payload: JsonObject }): Promise<TypedAdapterResult>;
  reconcile(input: { tenant: Id; requestKey: Id; client?: LocalTransaction }): Promise<TypedAdapterResult>;
  recordApproval(input: { tenant: Id; requestKey: Id; payloadDigest: Digest }): Promise<TypedAdapterResult>;
  setPolicy(input: { tenant: Id; scope: Id; mode: 'request_approval' | 'full_access' | null; expectedVersion: Revision; requestKey: Id }): Promise<TypedAdapterResult>;
  readMapping(input: { tenant: Id; planeProjectId: Id; planeIssueId: Id | null }): Promise<{ projectId: Id; workitemId: Id | null; sourceRevision: Revision } | null>;
}

export interface MemberSelection {
  readonly choice: 'reuse' | 'hire' | 'fork' | 'wait';
  readonly member_id: Id | null;
  readonly source_member_id: Id | null;
  readonly evidence_refs: readonly z.infer<typeof evidenceRefSchema>[];
}

export interface MemberAllocationPort {
  select(input: { tenant: Id; projectId: Id; workitemId: Id; workRevision: Revision; requirements: JsonObject }): Promise<MemberSelection>;
  reserve(input: { tenant: Id; selection: MemberSelection; leaderProof: Id }): Promise<BindingView>;
}

export interface MemorySearchPort {
  search(input: { tenant: Id; actorId: Id; teamId: Id; task: string; environment: string | null; limit: number }): Promise<readonly MemoryVersionView[]>;
  freezeSelection(input: { tenant: Id; memoryIds: readonly Id[] }): Promise<readonly { memoryId: Id; version: string; digest: Digest }[]>;
}

export interface ObjectPort {
  issueUpload(input: { tenant: Id; key: Id; byteLength: number; digest: Digest }): Promise<{ url: string; expiresAt: Timestamp }>;
  inspect(input: { key: Id; objectVersion: Id }): Promise<{ key: Id; objectVersion: Id; digest: Digest; byteLength: number }>;
  verifyDigest(input: { key: Id; objectVersion: Id; expected: Digest }): Promise<{ verified: boolean; observed: Digest; byteLength: number }>;
  getVerified(input: { key: Id; objectVersion: Id; digest: Digest }): Promise<Uint8Array>;
  putImmutable(input: { key: Id; bytes: Uint8Array }): Promise<{ key: Id; objectVersion: Id; digest: Digest; byteLength: number }>;
  issueAuthorizedDownload(input: { tenant: Id; actorId: Id; ref: AssetRef }): Promise<{ url: string; expiresAt: Timestamp }>;
}

export interface ResourceLeasePort {
  acquire(input: { tenant: Id; requestKey: Id; intent: JsonObject }): Promise<ResourceLeaseObservation>;
  observe(input: { tenant: Id; leaseId: Id }): Promise<ResourceLeaseObservation>;
  release(input: { tenant: Id; leaseId: Id; requestKey: Id }): Promise<ResourceLeaseObservation>;
  reconcile(input: { tenant: Id; requestKey: Id }): Promise<ResourceLeaseObservation | { status: 'not_found' }>;
}

export interface JobPort {
  submit(input: { tenant: Id; requestKey: Id; submission: JsonObject }): Promise<TypedAdapterResult>;
  observe(input: { tenant: Id; jobId: Id }): Promise<JobObservation>;
  stop(input: { tenant: Id; jobId: Id; requestKey: Id }): Promise<TypedAdapterResult>;
  listCheckpoints(input: { tenant: Id; jobId: Id }): Promise<readonly AssetRef[]>;
  reconcile(input: { tenant: Id; requestKey: Id }): Promise<TypedAdapterResult>;
}

export interface RecoveryPort {
  plan(input: { tenant: Id; predecessorAttemptId: Id; jobObservation: JobObservation; leaseObservation: ResourceLeaseObservation | null }): Promise<RecoveryPlan>;
  apply(input: { tenant: Id; plan: RecoveryPlan; authorization: AuthorizationDecision }): Promise<{ attemptId: Id } | { quarantined: true; reason: string }>;
}

/** 只读查询端口：先 ACL 后聚合，无领域写入。 */
export interface PublicQueryPort {
  runView(input: { tenant: Id; actorId: Id; projectId: Id }): Promise<RunView>;
  runSummary(input: { tenant: Id; actorId: Id; projectId: Id }): Promise<RunSummary>;
  attemptTimeline(input: { tenant: Id; actorId: Id; projectId: Id; attemptId: Id; cursor: string | null; limit: number }): Promise<readonly TimelineEvent[]>;
  attempts(input: { tenant: Id; actorId: Id; projectId: Id; workitemId: Id }): Promise<readonly AttemptView[]>;
  teamView(input: { tenant: Id; actorId: Id; teamId: Id }): Promise<TeamView>;
  assetVersion(input: { tenant: Id; actorId: Id; projectId: Id; assetId: Id; version: Id }): Promise<AssetVersionView | null>;
  approvalRequest(input: { tenant: Id; actorId: Id; projectId: Id; requestId: Id }): Promise<ApprovalRequestView | null>;
  sideChatContext(input: { tenant: Id; actorId: Id; projectId: Id }): Promise<SideChatContext>;
  planPresentation(input: { tenant: Id; projectId: Id; presentationId: Id }): Promise<PlanPresentation | null>;
}

export interface ModulePorts {
  pm: PmPort;
  memberAllocation: MemberAllocationPort;
  memorySearch: MemorySearchPort;
  objects: ObjectPort;
  resourceLeases: ResourceLeasePort;
  jobs: JobPort;
  recovery: RecoveryPort;
  query: PublicQueryPort;
}

export interface ModuleStores {
  control: ControlStore;
  members: MemberStore;
  assets: AssetStore;
  execution: ExecutionStore;
  projection: ProjectionStore;
}

/** 组合根（WBS-1.5）产出；业务模块只通过它访问基础设施。 */
export interface ModuleContext {
  readonly clock: ClockPort;
  readonly ids: IdPort;
  readonly stores: ModuleStores;
  readonly ports: ModulePorts;
  readonly events: DomainEventPort;
  readonly authorization: AuthorizationPort;
  readonly capabilities: CapabilityPort;
}
