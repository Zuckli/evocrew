import type { SessionCheckpoint } from './events.js';

/**
 * Session format owned by the core. Engines may store more inside an entry;
 * only `id` / `parent_id` are load-bearing for restore.
 */

export interface CoreSessionEntry {
  id: string;
  parent_id: string | null;
  kind: 'message' | 'tool';
  role: string | null;
  text: string | null;
  at: string;
}

export const SESSION_FORMAT_VERSION = 1;

export function emptySession(runId: string, now: Date = new Date()): SessionCheckpoint {
  return {
    format_version: SESSION_FORMAT_VERSION,
    header: { type: 'session', version: SESSION_FORMAT_VERSION, id: runId, created_at: now.toISOString() },
    entries: [],
    active_leaf_id: null,
  };
}

/** Append-only. Returns a new checkpoint so callers cannot mutate a saved one. */
export function appendEntry(
  checkpoint: SessionCheckpoint,
  entry: Omit<CoreSessionEntry, 'parent_id'> & { parent_id?: string | null },
): SessionCheckpoint {
  const entries = [...checkpoint.entries, { ...entry, parent_id: entry.parent_id ?? checkpoint.active_leaf_id }];
  return { ...checkpoint, entries, active_leaf_id: entry.id };
}

export function leafId(checkpoint: SessionCheckpoint): string | null {
  return checkpoint.active_leaf_id;
}

export function entryCount(checkpoint: SessionCheckpoint): number {
  return checkpoint.entries.length;
}

/** Stable id for a copied checkpoint, so `checkpoint.saved` can be referenced. */
export function checkpointId(checkpoint: SessionCheckpoint): string {
  return `cp:${checkpoint.entries.length}:${checkpoint.active_leaf_id ?? 'root'}`;
}