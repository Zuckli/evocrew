import { randomUUID } from 'node:crypto';
import { digest, requireRule } from '@harness/domain';
import type { ExecutionLease, SnapshotRef, WorkerEvent } from '@harness/contracts';
import type { HermesPersonaSessionBridge, HermesSkillSummary, HermesSkillViewResult } from '@harness/role-extensions';
import type { PiEngine, EngineEvent, TeamDreamSessionBridge } from './engine.js';
import { hasUnpairedToolCalls, parseSnapshot, validateTree, type SessionSnapshot } from './snapshot.js';

export interface WorkerTransport { request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> }

const DROPPABLE_DELTA_KINDS = new Set([
  'token_delta',
  'assistant.thinking_delta',
  'assistant.toolcall_delta',
  'tool.output_delta',
]);

const COALESCEABLE_DELTA_KINDS = new Set([
  'assistant.text_delta',
  'assistant.thinking_delta',
  'assistant.toolcall_delta',
]);

function stripNullBytes<T>(value: T): T {
  if (typeof value === 'string') {
    return (value.includes('\u0000') ? value.replace(/\u0000/g, '') : value) as T;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map(item => {
      const clean = stripNullBytes(item);
      if (clean !== item) changed = true;
      return clean;
    });
    return (changed ? next : value) as T;
  }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const cleanKey = k.includes('\u0000') ? k.replace(/\u0000/g, '') : k;
        const cleanVal = stripNullBytes(v);
        if (cleanKey !== k || cleanVal !== v) changed = true;
        out[cleanKey] = cleanVal;
      }
      return (changed ? out : value) as T;
    }
  }
  return value;
}

export class EventBuffer {
  private sequence = 0;
  /**
   * Highest `local_seq` currently serialized into an in-flight HTTP batch.
   * `acknowledge(highwater)` drops everything up to that seq, so an event inside the in-flight window
   * must never be mutated: its bytes were already sent, and any token appended afterwards would be
   * shifted out of `pending` and lost forever (mid-sentence truncation in the live UI).
   */
  private inflightHighwater = 0;
  readonly pending: WorkerEvent[] = [];
  overflow = false;
  constructor(readonly capacity = 256) {}

  /** Freezes every event up to `highwater`: pushes from now on start a fresh event instead of coalescing. */
  markInflight(highwater: number): void {
    if (highwater > this.inflightHighwater) this.inflightHighwater = highwater;
  }

  clearInflight(): void {
    this.inflightHighwater = 0;
  }

  push(event: EngineEvent): void {
    if (DROPPABLE_DELTA_KINDS.has(event.kind) && this.pending.length >= this.capacity / 2) return;
    if (COALESCEABLE_DELTA_KINDS.has(event.kind) && this.pending.length > 0) {
      const last = this.pending.at(-1)!;
      // Never mutate an event that is already on the wire, and never merge a streamed `reply_user`
      // answer with the model's post-reply wrap-up prose (they are different bubble sources).
      if (
        last.local_seq > this.inflightHighwater &&
        (last.payload.source ?? null) === (event.payload.source ?? null) &&
        last.kind === event.kind &&
        typeof last.payload.delta === 'string' &&
        typeof event.payload.delta === 'string' &&
        last.payload.delta.length < 2048
      ) {
        const cleanDelta = event.payload.delta.includes('\u0000')
          ? event.payload.delta.replace(/\u0000/g, '')
          : event.payload.delta;
        last.payload.delta += cleanDelta;
        return;
      }
    }
    if (this.pending.length >= this.capacity) {
      this.overflow = true;
      return;
    }
    this.pending.push({ local_seq: ++this.sequence, kind: event.kind, payload: stripNullBytes(structuredClone(event.payload)) });
  }

  acknowledge(highwater: number): void {
    while (this.pending[0] && this.pending[0].local_seq <= highwater) this.pending.shift();
  }
}

export class PiWorker {
  private active: AbortController | null = null;
  constructor(
    readonly transport: WorkerTransport,
    readonly engine: PiEngine,
    readonly workerId: string,
    readonly ttlMs = 300000,
  ) {}

  stop(): void {
    this.active?.abort();
  }

  async runOnce(): Promise<{ attempt_id: string; phase: string } | null> {
    const { lease } = await this.transport.request<{ lease: ExecutionLease | null }>('POST', '/internal/leases/claim', { ttl_ms: this.ttlMs });
    if (!lease) return null;
    requireRule(lease.worker_id === this.workerId && digest(lease.manifest) === lease.manifest_digest, 'context_manifest_integrity');
    requireRule(
      lease.manifest.schema_version === 1 && lease.manifest.pi_version === '1.4.0' && lease.manifest.extension_versions.controlled_tools === '1',
      'context_manifest_incompatible',
    );
    requireRule(new Date(lease.deadline).getTime() > Date.now(), 'lease_expired');

    const controller = new AbortController();
    this.active = controller;
    const events = new EventBuffer(2048);
    let leaseLost = false;
    let flushing: Promise<void> | null = null;

    const flush = (): Promise<void> => {
      if (flushing) return flushing;
      const batch = events.pending.slice(0, 100);
      if (!batch.length) return Promise.resolve();
      const batchId = randomUUID();
      // Freeze the batch BEFORE the POST: while this request is on the wire, incoming deltas must open a
      // new event instead of appending to one whose bytes were already serialized into `batch`.
      events.markInflight(batch.at(-1)!.local_seq);
      flushing = (async () => {
        let error: unknown;
        // 事件上报偶发失败（harness 慢查询 / 网关抖动）不该直接判死一次长跑：
        // 4 次带退避的重试之后才把异常抛给 drain，由它决定是否终止本次 attempt。
        for (let attempt = 1; attempt <= 4; attempt++) {
          try {
            const ack = await this.transport.request<{ highwater: number }>('POST', `/internal/leases/${lease.id}/events`, {
              claim_generation: lease.claim_generation,
              batch_id: batchId,
              events: batch,
            });
            events.acknowledge(ack.highwater);
            events.clearInflight();
            return;
          } catch (e) {
            error = e;
            if (attempt < 4) await new Promise(resolve => setTimeout(resolve, 150 * attempt));
          }
        }
        throw error;
      })().finally(() => {
        events.clearInflight();
        flushing = null;
      });
      return flushing;
    };

    const renew = setInterval(() => {
      // 单次续租失败不等于租约丢了：harness 短暂抖动/慢查询不该把还在干活的 attempt 判死，
      // 连续 3 次都失败才认定租约丢失（此时才是真的联系不上控制面）。
      void (async () => {
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            await this.transport.request('POST', `/internal/leases/${lease.id}/renew`, { claim_generation: lease.claim_generation, ttl_ms: this.ttlMs });
            return;
          } catch (error) {
            if (attempt === 3) {
              console.error(`worker lease renew failed (lease=${lease.id} attempt=${lease.manifest.attempt_id}):`, error instanceof Error ? error.message : String(error));
              leaseLost = true;
              controller.abort();
              return;
            }
            await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
          }
        }
      })();
    }, Math.max(20, Math.floor(this.ttlMs / 3)));

    const drain = setInterval(() => {
      void flush().catch(error => {
        console.error(`worker event flush failed (lease=${lease.id} attempt=${lease.manifest.attempt_id}):`, error instanceof Error ? error.message : String(error));
        leaseLost = true;
        controller.abort();
      });
    }, 40);

    let steerHandler: ((message: string, sourceKind?: 'direct_worker' | 'team_broadcast') => Promise<void>) | null = null;
    const queuedSteers: { message: string; source_kind: 'direct_worker' | 'team_broadcast' }[] = [];
    let pollingSteers = false;

    const deliverQueuedSteers = async (): Promise<void> => {
      if (!steerHandler) return;
      while (queuedSteers.length > 0 && !controller.signal.aborted) {
        const next = queuedSteers.shift()!;
        try {
          await steerHandler(next.message, next.source_kind);
        } catch {
          /* session may have settled between poll and steer */
        }
      }
    };

    const shouldPollSteers = lease.manifest.role === 'member' && lease.manifest.workspace_mode === 'sandbox_v1';
    const steerPoll = shouldPollSteers
      ? setInterval(() => {
          if (pollingSteers || controller.signal.aborted) return;
          pollingSteers = true;
          void (async () => {
            try {
              const res = await this.transport.request<{
                steers?: { id: string; source_kind: 'direct_worker' | 'team_broadcast'; message: string }[];
              }>('POST', `/internal/leases/${lease.id}/steers`, {
                claim_generation: lease.claim_generation,
              });
              for (const item of res?.steers ?? []) {
                if (item?.message?.trim()) {
                  queuedSteers.push({
                    message: item.message.trim(),
                    source_kind: item.source_kind === 'team_broadcast' ? 'team_broadcast' : 'direct_worker',
                  });
                }
              }
              await deliverQueuedSteers();
            } catch {
              /* optional endpoint in minimal mocks or transient network blip */
            } finally {
              pollingSteers = false;
            }
          })();
        }, 1200)
      : null;

    const personaBridge: HermesPersonaSessionBridge = {
      listSkills: async () => {
        const res = await this.transport.request<{ skills: HermesSkillSummary[] }>('POST', `/internal/leases/${lease.id}/persona/skills`, {
          claim_generation: lease.claim_generation,
        });
        return res.skills;
      },
      viewSkill: async (_id, name, filePath) =>
        this.transport.request<HermesSkillViewResult>('POST', `/internal/leases/${lease.id}/persona/skills/view`, {
          claim_generation: lease.claim_generation,
          name,
          ...(filePath !== undefined ? { file_path: filePath } : {}),
        }),
      manageSkill: async (_id, op) =>
        this.transport.request<{ skill: (HermesSkillSummary & { content_sha256?: string }) | null; action: string }>(
          'POST',
          `/internal/leases/${lease.id}/persona/skills/manage`,
          { claim_generation: lease.claim_generation, op },
        ),
      manageSkillBatch: async (_id, ops) =>
        this.transport.request<{ results: { skill: (HermesSkillSummary & { content_sha256?: string }) | null; action: string }[] }>(
          'POST',
          `/internal/leases/${lease.id}/persona/skills/manage`,
          { claim_generation: lease.claim_generation, operations: ops },
        ),
      manageMemory: async (_id, operations) =>
        this.transport.request('POST', `/internal/leases/${lease.id}/persona/memory/manage`, {
          claim_generation: lease.claim_generation,
          operations,
        }),
      updatePersonaSummary: async (_id, patch) =>
        this.transport.request('POST', `/internal/leases/${lease.id}/persona/profile`, {
          claim_generation: lease.claim_generation,
          ...patch,
        }),
      searchNotes: async (_id, query) => {
        const res = await this.transport.request<{ notes: unknown[] }>('POST', `/internal/leases/${lease.id}/persona/notes/search`, {
          claim_generation: lease.claim_generation,
          ...(query.note_id !== undefined ? { note_id: query.note_id } : {}),
          ...(query.query !== undefined ? { query: query.query } : {}),
          ...(query.tags !== undefined ? { tags: query.tags } : {}),
          ...(query.limit !== undefined ? { limit: query.limit } : {}),
        });
        return (res.notes ?? []) as Awaited<ReturnType<NonNullable<HermesPersonaSessionBridge['searchNotes']>>>;
      },
      manageNote: async (_id, op) =>
        this.transport.request('POST', `/internal/leases/${lease.id}/persona/notes/manage`, {
          claim_generation: lease.claim_generation,
          op,
        }),
    };

    const dreamBridge: TeamDreamSessionBridge = {
      viewTeamSkill: input =>
        this.transport.request('POST', `/internal/leases/${lease.id}/dream/skill-view`, {
          claim_generation: lease.claim_generation,
          ...input,
        }),
      managePlaybook: input =>
        this.transport.request('POST', `/internal/leases/${lease.id}/dream/playbook`, {
          claim_generation: lease.claim_generation,
          ...input,
        }),
      harmonizeSkill: input =>
        this.transport.request('POST', `/internal/leases/${lease.id}/dream/harmonize-skill`, {
          claim_generation: lease.claim_generation,
          ...input,
        }),
      pruneSkill: input =>
        this.transport.request('POST', `/internal/leases/${lease.id}/dream/prune-skill`, {
          claim_generation: lease.claim_generation,
          ...input,
        }),
      consolidateFork: input =>
        this.transport.request('POST', `/internal/leases/${lease.id}/dream/consolidate-fork`, {
          claim_generation: lease.claim_generation,
          ...input,
        }),
      manageTeamRoster: input =>
        this.transport.request('POST', `/internal/leases/${lease.id}/dream/manage-roster`, {
          claim_generation: lease.claim_generation,
          op: input,
        }),
      viewMemberNotes: input =>
        this.transport.request('POST', `/internal/leases/${lease.id}/dream/member-notes`, {
          claim_generation: lease.claim_generation,
          ...input,
        }),
    };

    try {
      let restore = null;
      let contextRebuilt = false;
      if (lease.snapshot_ref) {
        const data = await this.transport.request<{ bytes: string }>('POST', `/internal/leases/${lease.id}/restore`, {
          claim_generation: lease.claim_generation,
        });
        const snapshot = parseSnapshot(Buffer.from(data.bytes, 'base64'));
        if (hasUnpairedToolCalls(snapshot)) contextRebuilt = true;
        else restore = snapshot;
      }

      const result = await this.engine.run({
        manifest: lease.manifest,
        restore,
        signal: controller.signal,
        emit: event => {
          events.push(event);
          if (events.overflow) controller.abort();
        },
        propose: (effectId, payloadDigest, args, toolCallId) =>
          this.transport.request('POST', '/internal/gateway/propose', {
            lease_id: lease.id,
            claim_generation: lease.claim_generation,
            effect_id: effectId,
            tool_call_id: toolCallId,
            payload_digest: payloadDigest,
            args,
            fence: {
              authorityEpoch: lease.manifest.authority_epoch,
              leaderEpoch: lease.manifest.leader_epoch,
              attemptEpoch: lease.manifest.attempt_epoch,
              bindingGeneration: lease.manifest.binding_generation,
            },
          }),
        personaBridge,
        dreamBridge,
        inspectTeamProfiles: () =>
          this.transport.request('POST', `/internal/leases/${lease.id}/team-personas`, {
            claim_generation: lease.claim_generation,
          }),
        inspectMemberDossier: (memberId: string) =>
          this.transport.request('POST', `/internal/leases/${lease.id}/member-dossier`, {
            claim_generation: lease.claim_generation,
            member_id: memberId,
          }),
        fetchMergeHandoverBundle: () =>
          this.transport.request('POST', `/internal/leases/${lease.id}/merge/handover-bundle`, {
            claim_generation: lease.claim_generation,
          }),
        onSteerReady: handler => {
          steerHandler = handler;
          void deliverQueuedSteers();
        },
      });

      requireRule(!leaseLost && !events.overflow, 'execution_not_durably_settled');
      validateTree(result.tree);
      while (events.pending.length) await flush();

      const highwater = lease.manifest.mailbox_inputs.at(-1)?.seq ?? '0';
      const snapshot: SessionSnapshot = {
        schema_version: 1,
        pi_version: lease.manifest.pi_version,
        ...structuredClone(result.tree),
        attempt_id: lease.manifest.attempt_id,
        manifest_digest: lease.manifest_digest,
        mailbox_highwater: highwater,
        entry_count: result.tree.entries.length,
        last_appended_entry_id: (result.tree.entries.at(-1)?.id as string) ?? null,
        context_rebuilt: contextRebuilt,
      };
      const bytes = Buffer.from(JSON.stringify(snapshot));
      const generation = (lease.snapshot_ref?.generation ?? 0) + 1;
      const ref = await this.transport.request<SnapshotRef>('POST', `/internal/leases/${lease.id}/snapshot`, {
        claim_generation: lease.claim_generation,
        generation,
        bytes: bytes.toString('base64'),
      });
      const settlement = {
        claim_generation: lease.claim_generation,
        snapshot: ref,
        expected_snapshot_generation: generation - 1,
        aborted: result.aborted,
        evidence: result.evidence,
        mailbox_highwater: highwater,
      };
      try {
        await this.transport.request('POST', `/internal/leases/${lease.id}/settle`, settlement);
      } catch {
        await this.transport.request('POST', `/internal/leases/${lease.id}/settle`, settlement);
      }
      return {
        attempt_id: lease.manifest.attempt_id,
        phase: result.aborted ? 'cancelled' : result.stopReason === 'error' ? 'failed' : 'succeeded',
      };
    } finally {
      clearInterval(renew);
      clearInterval(drain);
      if (steerPoll) clearInterval(steerPoll);
      const tail = flushing as Promise<void> | null;
      if (tail) await tail.catch(() => {});
      this.active = null;
    }
  }
}
