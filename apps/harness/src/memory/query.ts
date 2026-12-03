import { filterMemorySources, memoryApplicability } from '@harness/domain';
import type { Audit, Database, DbRow } from '@harness/db';
import { MemoryLedger, type AdoptionSelection } from '../../../../packages/db/src/memory.js';

export interface MemoryNeedInput { readonly task: string; readonly tags?: readonly string[]; readonly projectId?: string | null }
export interface RetrievalInput extends MemoryNeedInput { readonly memberId: string; readonly readableSources?: readonly string[]; readonly limit?: number }
export interface RetrievedMemory {
  readonly memoryId: string; readonly versionId: string;
  readonly validation: 'validated'; readonly scope: 'member' | 'team'; readonly memberId: string;
  readonly task: string | null; readonly conclusion: string; readonly limitations: readonly string[];
  readonly confidence: number | null; readonly score: number;
  readonly entries: readonly { source: string; text: string }[];
  readonly filteredSources: readonly string[];
}
export interface RetrievalResult { readonly memberId: string; readonly expertise: 'none' | 'matched'; readonly items: RetrievedMemory[]; readonly filteredSources: readonly string[] }

/**
 * Permission-filtered retrieval: only current heads the reader may see (scope ACL) and whose
 * applicability matches the need. No match means `expertise: 'none'` — callers must not invent one.
 */
export async function retrieveMemory(db: Database, tenant: string, input: RetrievalInput): Promise<RetrievalResult> {
  const limit = Math.min(Math.max(input.limit ?? 5, 1), 50);
  const { records } = await new MemoryLedger(db).effectiveMemory(tenant, input.memberId);
  const need = { task: input.task, tags: [...(input.tags ?? [])], projectId: input.projectId ?? null };
  const readableSources = input.readableSources ?? [];
  const scored = records
    .filter(record => record.validation === 'validated')
    .map(record => ({ record, score: memoryApplicability(record, need) }))
    .filter(entry => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.record.id.localeCompare(right.record.id))
    .slice(0, limit);
  const filteredSources = new Set<string>();
  const items: RetrievedMemory[] = scored.map(({ record, score }) => {
    const filtered = filterMemorySources(record, readableSources);
    filtered.filteredSources.forEach(source => filteredSources.add(source));
    return {
      memoryId: record.id, versionId: record.id, validation: 'validated', scope: record.scope, memberId: record.memberId,
      task: record.content.task, conclusion: record.content.conclusion, limitations: record.content.limitations,
      confidence: record.content.confidence, score, entries: filtered.entries, filteredSources: filtered.filteredSources,
    };
  });
  return { memberId: input.memberId, expertise: items.length ? 'matched' : 'none', items, filteredSources: [...filteredSources] };
}

/** Writes the adopted versions into the manifest record; blocked entries are never recorded. */
export async function adoptMemoryIntoManifest(db: Database, a: Audit, input: RetrievalInput & { readonly manifestId: string }): Promise<{ manifestId: string; retrieval: RetrievalResult; adoptions: DbRow[] }> {
  const ledger = new MemoryLedger(db);
  const retrieval = await retrieveMemory(db, a.tenant, input);
  const selections: AdoptionSelection[] = retrieval.items.map(item => ({ memoryId: item.memoryId, reason: `task:${input.task}` }));
  const adoptions = await ledger.adoptIntoManifest(a, { manifestId: input.manifestId, memberId: input.memberId, selections });
  return { manifestId: input.manifestId, retrieval, adoptions };
}
export async function manifestMemoryAdoptions(db: Database, tenant: string, manifestId: string): Promise<DbRow[]> {
  return new MemoryLedger(db).manifestAdoptions(tenant, manifestId);
}