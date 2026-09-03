import type { ProjectProjection, SnapshotRef } from '@harness/contracts';
import type { Approval, PermissionMode, UnknownEvidence } from '@harness/domain';
export interface CapabilityProfile {
  backend: string; version: string; fixture: boolean; conditionalWrites: boolean; protectedPolicy: boolean;
  idempotency: { atomic: boolean; scope: string; retentionMs: number; parameterConflict: boolean };
  evidenceDate: string; unknownCapabilities: string[];
  authority?: 'harness-local'; planeConditionalWrites?: 'preflight_only'; planeIdempotency?: 'unverified'; unavailableCapabilities?: string[]; namingConstraints?: {capability:string;reason:string;http_status:number|null}[];
}
export interface AdapterCommand { tenant: string; projectId: string; id: string; actor: string; kind: string; payload: Record<string,unknown>; expectedRevision: number|null }
export interface ProjectionReceipt { projectId: string; teamId: string; sourceRevision: number; data: ProjectProjection; nativeRef: unknown }
export type AdapterResult = { status: 'confirmed'; receipt: Record<string,unknown>; projection?: ProjectionReceipt } | { status: 'rejected' | 'conflict' | 'outcome_unknown' | 'capability_unavailable'; reason: string };
export interface PmAdapter {
  readonly profile: CapabilityProfile;
  readProject(tenant:string,projectId:string):Promise<ProjectionReceipt|null>;
  readPolicy(tenant:string,scope:string):Promise<{mode:PermissionMode|null;version:number}|null>;
  execute(command: AdapterCommand): Promise<AdapterResult>;
  reconcile(command: AdapterCommand): Promise<AdapterResult | {status:'not_found'}>;
  setPolicy(input: { tenant:string;scope:string;mode:PermissionMode|null;expectedVersion:number;actor:string;requestKey:string }): Promise<{mode:PermissionMode|null;version:number;receipt:string}>;
  recordApproval(input: {tenant:string;projectId:string;approval:Approval;actor:string;requestKey:string}): Promise<{approval:Approval;receipt:string}>;
}
export interface ToolAdapter {
  readonly profile: CapabilityProfile;
  execute(input:{tenant:string;projectId:string;effectId:string;action:string;target:string;payload:Record<string,unknown>}):Promise<AdapterResult>;
  reconcile(input:{tenant:string;projectId:string;effectId:string;action:string;target:string;payload:Record<string,unknown>}):Promise<AdapterResult|{status:'not_found';evidence?:UnknownEvidence}>;
}
export interface ObjectStore {
  put(key:string,bytes:Uint8Array):Promise<{key:string;digest:string;byte_length:number;object_version:string}>;
  get(ref:Pick<SnapshotRef,'key'|'digest'|'byte_length'|'object_version'>):Promise<Uint8Array>;
}
