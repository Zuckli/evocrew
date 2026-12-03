import {
  DomainError, digest, memoryContent, memoryReadable, checkMemoryPromotion, promotedMemoryVersion,
  type MemoryContentInput, type MemoryPromotionRequest, type MemoryPromotionTarget, type MemoryRecord, type MemoryScope, type MemoryValidation,
} from '@harness/domain';
import { appendOutbox, id, lockScope, type Audit, type Database, type DbRow, type PoolClient } from './index.js';

const settledAttempt = new Set(['succeeded', 'failed', 'cancelled']);

export interface MemoryReaderRow { readonly memberId: string; readonly teamId: string; readonly lifecycle: 'active' | 'suspended' | 'retired' }
export function memoryRecordFrom(row: DbRow, teamId: string): MemoryRecord {
  const data = (row.data ?? {}) as MemoryContentInput;
  return {
    id: String(row.id), memberId: String(row.member_id), teamId,
    predecessor: (row.predecessor as string | null) ?? null,
    supersedes: (row.supersedes as string | null) ?? null,
    scope: row.scope as MemoryScope, validation: row.validation as MemoryValidation,
    content: memoryContent(data),
    actorId: String(row.actor_id),
    sourceAttemptId: (row.source_attempt_id as string | null) ?? null,
    validatedBy: (row.validated_by as string | null) ?? null,
    validatedAt: row.validated_at ? new Date(String(row.validated_at)).toISOString() : null,
  };
}

export interface ObservedExperienceInput { readonly memberId: string; readonly attemptId: string; readonly scope?: MemoryScope; readonly content: MemoryContentInput }
export interface PromotionInput extends MemoryPromotionRequest { readonly memoryId: string; readonly expectedHead: string }
export interface AdoptionSelection { readonly memoryId: string; readonly reason?: string | null }

/**
 * Append-only experience ledger. Every write appends a new version and moves `members.memory_head`;
 * the 001 trigger rejects updates/deletes, so superseded versions stay readable as history only.
 */
export class MemoryLedger {
  constructor(readonly db: Database) {}

  async recordObserved(a: Audit, input: ObservedExperienceInput): Promise<{ memory: MemoryRecord; created: boolean }> {
    return this.db.transaction(async c => {
      const member = await this.lockMember(c, a.tenant, input.memberId);
      const attempt = await this.settledAttemptOwner(c, a.tenant, input.attemptId);
      if (attempt.owner !== input.memberId) throw new DomainError('attempt_member_mismatch');
      const prior = (await c.query("SELECT * FROM memory_entries WHERE tenant_id=$1 AND member_id=$2 AND source_attempt_id=$3 AND validation='observed'", [a.tenant, input.memberId, input.attemptId])).rows[0];
      if (prior) return { memory: memoryRecordFrom(prior, String(member.team_id)), created: false };
      const memory = await this.append(c, a, member, {
        content: input.content, validation: 'observed', scope: input.scope ?? 'team', supersedes: null,
        sourceAttemptId: input.attemptId, validatedBy: null, validatedAt: null,
      });
      await appendOutbox(c, a, input.memberId, Number(member.revision), 'MemoryObserved', { memory_id: memory.id, attempt_id: input.attemptId });
      return { memory, created: true };
    });
  }

  /** observed -> candidate -> validated; each hop appends a version and invalidates the previous head. */
  async promote(a: Audit, input: PromotionInput): Promise<MemoryRecord> {
    return this.db.transaction(async c => {
      const found = (await c.query('SELECT * FROM memory_entries WHERE tenant_id=$1 AND id=$2', [a.tenant, input.memoryId])).rows[0];
      if (!found) throw new DomainError('memory_not_found');
      const member = await this.lockMember(c, a.tenant, String(found.member_id));
      if (String(member.memory_head ?? '') !== input.expectedHead || input.expectedHead !== input.memoryId) throw new DomainError('memory_revision_conflict');
      const row = (await c.query('SELECT * FROM memory_entries WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [a.tenant, input.memoryId])).rows[0];
      if (!row) throw new DomainError('memory_not_found');
      const record = memoryRecordFrom(row, String(member.team_id));
      const target: MemoryPromotionTarget = input.target;
      checkMemoryPromotion(record, { target, reviewedBy: input.reviewedBy, evidence: input.evidence, method: input.method });
      const owners = await this.evidenceOwners(c, a.tenant, input.evidence);
      const independent = [...owners.values()].some(owner => owner !== record.memberId);
      if (target === 'validated') {
        if (!independent) throw new DomainError('memory_validation_not_independent');
        if (record.validation !== 'candidate') throw new DomainError('memory_promotion_invalid');
      }
      const promoted = promotedMemoryVersion(record, { target, reviewedBy: input.reviewedBy, evidence: input.evidence, method: input.method }, { id: id(), at: new Date().toISOString() });
      const memory = await this.append(c, a, member, {
        content: promoted.content, validation: promoted.validation, scope: promoted.scope, supersedes: record.id,
        sourceAttemptId: promoted.sourceAttemptId, validatedBy: promoted.validatedBy, validatedAt: promoted.validatedAt,
      });
      await appendOutbox(c, a, record.memberId, Number(member.revision), 'MemoryPromoted', { memory_id: memory.id, target });
      return memory;
    });
  }

  /** Effective (not superseded) validated memory readable by this member; scope is the ACL, suspended/retired readers get nothing. */
  async effectiveMemory(tenant: string, memberId: string): Promise<{ reader: MemoryReaderRow; records: MemoryRecord[] }> {
    const member = (await this.db.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2', [tenant, memberId])).rows[0];
    if (!member) throw new DomainError('member_not_found');
    const reader: MemoryReaderRow = { memberId: String(member.id), teamId: String(member.team_id), lifecycle: member.lifecycle as MemoryReaderRow['lifecycle'] };
    if (reader.lifecycle !== 'active') return { reader, records: [] };
    const rows = (await this.db.query(`SELECT e.*, m.team_id AS owner_team_id FROM members m
      JOIN teams t ON t.tenant_id=m.tenant_id AND t.id=m.team_id
      JOIN memory_entries e ON e.tenant_id=m.tenant_id AND e.member_id=m.id
      WHERE m.tenant_id=$1 AND m.lifecycle<>'retired' AND t.lifecycle='active' AND e.validation='validated'
       AND NOT EXISTS (SELECT 1 FROM memory_entries s WHERE s.tenant_id=e.tenant_id AND s.supersedes=e.id)
       AND (m.team_id=$2 OR e.member_id=$3) ORDER BY e.created_at, e.id`, [tenant, reader.teamId, reader.memberId])).rows;
    const records = rows.map(row => memoryRecordFrom(row, String(row.owner_team_id))).filter(record => memoryReadable(record, reader));
    return { reader, records };
  }

  /** Adoption records the exact version (head id), its root memory id and its digest into one manifest. */
  async adoptIntoManifest(a: Audit, input: { manifestId: string; memberId: string; selections: readonly AdoptionSelection[] }): Promise<DbRow[]> {
    return this.db.transaction(async c => {
      const manifest = (await c.query('SELECT id FROM context_manifests WHERE tenant_id=$1 AND id=$2', [a.tenant, input.manifestId])).rows[0];
      if (!manifest) throw new DomainError('context_manifest_not_found');
      const { records } = await this.effectiveMemoryIn(c, a.tenant, input.memberId);
      const readable = new Map(records.map(record => [record.id, record]));
      const written: DbRow[] = [];
      for (const selection of input.selections) {
        const record = readable.get(selection.memoryId);
        if (!record) throw new DomainError('memory_not_readable');
        if (record.validation !== 'validated') throw new DomainError('memory_not_validated');
        const root = await this.rootId(c, a.tenant, record.id);
        const inserted = await c.query(`INSERT INTO memory_adoptions(tenant_id,id,manifest_id,member_id,memory_id,memory_version,validation,digest,reason,actor_id,correlation_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(tenant_id,manifest_id,memory_id) DO NOTHING RETURNING *`,
          [a.tenant, id(), input.manifestId, input.memberId, root, record.id, record.validation, digest(record.content), selection.reason ?? null, a.actor, a.correlation]);
        written.push(inserted.rows[0] ?? (await c.query('SELECT * FROM memory_adoptions WHERE tenant_id=$1 AND manifest_id=$2 AND memory_id=$3', [a.tenant, input.manifestId, root])).rows[0]!);
      }
      return written;
    });
  }

  async manifestAdoptions(tenant: string, manifestId: string): Promise<DbRow[]> {
    return (await this.db.query('SELECT * FROM memory_adoptions WHERE tenant_id=$1 AND manifest_id=$2 ORDER BY created_at,id', [tenant, manifestId])).rows;
  }

  async history(tenant: string, memberId: string): Promise<MemoryRecord[]> {
    const member = (await this.db.query('SELECT team_id FROM members WHERE tenant_id=$1 AND id=$2', [tenant, memberId])).rows[0];
    if (!member) throw new DomainError('member_not_found');
    return (await this.db.query('SELECT * FROM memory_entries WHERE tenant_id=$1 AND member_id=$2 ORDER BY created_at,id', [tenant, memberId])).rows.map(row => memoryRecordFrom(row, String(member.team_id)));
  }

  private async effectiveMemoryIn(c: PoolClient, tenant: string, memberId: string): Promise<{ reader: MemoryReaderRow; records: MemoryRecord[] }> {
    const member = (await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2', [tenant, memberId])).rows[0];
    if (!member) throw new DomainError('member_not_found');
    const reader: MemoryReaderRow = { memberId: String(member.id), teamId: String(member.team_id), lifecycle: member.lifecycle as MemoryReaderRow['lifecycle'] };
    if (reader.lifecycle !== 'active') return { reader, records: [] };
    const rows = (await c.query(`SELECT e.*, m.team_id AS owner_team_id FROM members m
      JOIN teams t ON t.tenant_id=m.tenant_id AND t.id=m.team_id
      JOIN memory_entries e ON e.tenant_id=m.tenant_id AND e.member_id=m.id
      WHERE m.tenant_id=$1 AND m.lifecycle<>'retired' AND t.lifecycle='active' AND e.validation='validated'
       AND NOT EXISTS (SELECT 1 FROM memory_entries s WHERE s.tenant_id=e.tenant_id AND s.supersedes=e.id)
       AND (m.team_id=$2 OR e.member_id=$3)`, [tenant, reader.teamId, reader.memberId])).rows;
    return { reader, records: rows.map(row => memoryRecordFrom(row, String(row.owner_team_id))).filter(record => memoryReadable(record, reader)) };
  }

  private async append(c: PoolClient, a: Audit, member: DbRow, version: {
    content: MemoryContentInput; validation: MemoryValidation; scope: MemoryScope; supersedes: string | null;
    sourceAttemptId: string | null; validatedBy: string | null; validatedAt: string | null;
  }): Promise<MemoryRecord> {
    const memoryId = id(), head = (member.memory_head as string | null) ?? null;
    await c.query(`INSERT INTO memory_entries(tenant_id,id,member_id,predecessor,supersedes,scope,data,validation,source_attempt_id,validated_by,validated_at,actor_id,correlation_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [a.tenant, memoryId, String(member.id), head, version.supersedes, version.scope, version.content, version.validation, version.sourceAttemptId, version.validatedBy, version.validatedAt ? new Date(version.validatedAt) : null, a.actor, a.correlation]);
    await c.query('UPDATE members SET memory_head=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2', [a.tenant, String(member.id), memoryId]);
    return { ...memoryRecordFrom({ id: memoryId, member_id: member.id, data: version.content, validation: version.validation, scope: version.scope, predecessor: head, supersedes: version.supersedes, source_attempt_id: version.sourceAttemptId, validated_by: version.validatedBy, validated_at: version.validatedAt, actor_id: a.actor }, String(member.team_id)) };
  }

  private async lockMember(c: PoolClient, tenant: string, memberId: string): Promise<DbRow> {
    await lockScope(c, tenant, `memory:${memberId}`);
    const member = (await c.query('SELECT * FROM members WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenant, memberId])).rows[0];
    if (!member) throw new DomainError('member_not_found');
    if (member.lifecycle === 'retired') throw new DomainError('member_retired');
    if (member.lifecycle !== 'active') throw new DomainError('member_not_active');
    return member;
  }

  private async settledAttemptOwner(c: PoolClient, tenant: string, attemptId: string): Promise<{ owner: string }> {
    const attempt = (await c.query('SELECT a.phase, b.member_id FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation WHERE a.tenant_id=$1 AND a.id=$2', [tenant, attemptId])).rows[0];
    if (!attempt) throw new DomainError('attempt_not_found');
    if (!settledAttempt.has(String(attempt.phase))) throw new DomainError('attempt_not_settled');
    return { owner: String(attempt.member_id) };
  }

  private async evidenceOwners(c: PoolClient, tenant: string, evidence: readonly string[]): Promise<Map<string, string>> {
    const owners = new Map<string, string>();
    for (const attemptId of new Set(evidence)) {
      const attempt = (await c.query('SELECT a.phase, b.member_id FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation WHERE a.tenant_id=$1 AND a.id=$2', [tenant, attemptId])).rows[0];
      if (!attempt) throw new DomainError('memory_evidence_unknown');
      if (!settledAttempt.has(String(attempt.phase))) throw new DomainError('memory_evidence_not_settled');
      owners.set(attemptId, String(attempt.member_id));
    }
    return owners;
  }

  private async rootId(c: PoolClient, tenant: string, memoryId: string): Promise<string> {
    const rows = (await c.query(`WITH RECURSIVE chain AS (
      SELECT id, supersedes FROM memory_entries WHERE tenant_id=$1 AND id=$2
      UNION ALL SELECT e.id, e.supersedes FROM memory_entries e JOIN chain ON e.tenant_id=$1 AND e.id=chain.supersedes)
      SELECT id FROM chain WHERE supersedes IS NULL LIMIT 1`, [tenant, memoryId])).rows;
    return String(rows[0]?.id ?? memoryId);
  }
}