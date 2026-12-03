import { DomainError, type MemoryContentInput, type MemoryRecord, type MemoryScope } from '@harness/domain';
import type { Audit, Database } from '@harness/db';
import { MemoryLedger } from '../../../../packages/db/src/memory.js';

export interface AttemptExperienceInput {
  readonly memberId: string;
  readonly attemptId: string;
  readonly scope?: MemoryScope;
  readonly content: MemoryContentInput;
}
export interface ReviewInput { readonly memoryId: string; readonly expectedHead: string; readonly reviewedBy: string; readonly evidence: readonly string[]; readonly method: string }

/**
 * A settled attempt only ever appends an `observed` version: one success is not expertise.
 * The ledger refuses unsettled attempts, foreign attempts and repeated settlement (idempotent).
 */
export async function recordAttemptExperience(db: Database, a: Audit, input: AttemptExperienceInput): Promise<{ memory: MemoryRecord; created: boolean }> {
  const { memory, created } = await new MemoryLedger(db).recordObserved(a, input);
  if (memory.validation !== 'observed') throw new DomainError('memory_validation_leap');
  return { memory, created };
}

/** observed -> candidate: needs a reviewer other than the observer and evidence from another attempt. */
export async function reviewExperience(db: Database, a: Audit, input: ReviewInput): Promise<MemoryRecord> {
  return new MemoryLedger(db).promote(a, { ...input, target: 'candidate' });
}

/** candidate -> validated: needs evidence produced by another member, not the observing attempt. */
export async function validateExperience(db: Database, a: Audit, input: ReviewInput): Promise<MemoryRecord> {
  return new MemoryLedger(db).promote(a, { ...input, target: 'validated' });
}
export async function experienceHistory(db: Database, tenant: string, memberId: string): Promise<MemoryRecord[]> {
  return new MemoryLedger(db).history(tenant, memberId);
}