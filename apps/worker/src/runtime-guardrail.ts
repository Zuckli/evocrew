import { createHash } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';

export type GuardrailDecision =
  | { readonly action: 'none' }
  | {
      readonly action: 'steer';
      readonly code: 'wall_clock_soft_warning' | 'duplicate_tool_call_warning' | 'stagnation_loop_warning';
      readonly message: string;
      readonly detail: Record<string, unknown>;
    }
  | {
      readonly action: 'abort';
      readonly code: 'wall_clock_budget_exhausted' | 'stagnation_loop_detected';
      readonly limit: 'wall_clock' | 'stagnation_loop';
      readonly value: number;
      readonly detail: Record<string, unknown>;
    };

export interface RuntimeGuardrailOptions {
  /** Hard wall-clock cap for a single attempt (ms). 0 disables wall-clock limits. */
  readonly wallClockMs: number;
  /** Fraction of wallClockMs at which to send one-shot soft reminder (default 0.75). */
  readonly softWallClockRatio?: number;
  /** Enable soft wall-clock reminder (typically true for workitem_execution / direct_execution). */
  readonly enableSoftWallClockSteer?: boolean;
  /** Enable composite stagnation / duplicate loop sentinel (default true). */
  readonly enableLoopSentinel?: boolean;
  /** Signal A: exact (tool + normalized args) repetition count without progress for soft steer (default 3). */
  readonly duplicateSteerThreshold?: number;
  /** Signal A: exact (tool + normalized args) repetition count without progress for hard abort (default 5). */
  readonly duplicateAbortThreshold?: number;
  /** Signal B: consecutive probe calls without progress for soft steer (default 12). */
  readonly probeSteerCalls?: number;
  /** Signal B: elapsed ms without progress before soft steer (default 5 min). */
  readonly probeSteerWindowMs?: number;
  /** Signal B: additional probe calls after soft steer before hard abort (default 8). */
  readonly probeAbortCallsAfterSteer?: number;
  /** Signal B: additional ms after soft steer before hard abort (default 3 min). */
  readonly probeAbortWindowAfterSteerMs?: number;
  /** Injectable clock for deterministic testing. */
  readonly now?: () => number;
}

const DIRECT_PROGRESS_TOOLS = new Set([
  'write',
  'edit',
  'submit_deliverable',
  'publish_project_delivery',
  'skill_manage',
  'note_manage',
  'memory_manage',
  'update_persona_summary',
  'propose_plan',
  'keep_current_plan',
  'reply_user',
  'manage_failed_workitem',
  'submit_failure_report',
  'complete_team_dream',
  'manage_team_roster',
  'manage_team_playbook',
  'harmonize_member_skill',
  'prune_team_skill',
  'consolidate_fork_member',
  'direct_worker',
  'broadcast_team_notice',
  'propose_operation',
]);

const NOVEL_FETCH_TOOLS = new Set(['anysearch', 'academic_search', 'deep_read']);
const PROBE_TOOLS = new Set(['bash', 'grep', 'read', 'find', 'ls']);
const IGNORED_SCAN_DIRS = new Set(['.git', 'node_modules', '.pi', 'controlled-agent', '__pycache__']);

function stableCanonical(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'string') return JSON.stringify(value.trim());
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(v => stableCanonical(v)).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableCanonical(v)}`);
    return `{${entries.join(',')}}`;
  }
  return String(value);
}

function argsDigest(toolName: string, args: unknown): string {
  const payload = `${toolName}::${stableCanonical(args ?? {})}`;
  return createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

/**
 * Lightweight workspace file fingerprint (relPath + byte size + mtimeMs) used to verify whether
 * a `bash` call actually produced/modified sandbox files versus read-only inspection looping.
 */
export async function computeWorkspaceSignature(rootDir: string, maxFiles = 2000): Promise<string> {
  const entries: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    if (entries.length >= maxFiles) return;
    let items;
    try {
      items = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (entries.length >= maxFiles) break;
      if (item.name === '.DS_Store') continue;
      const full = join(dir, item.name);
      if (item.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(item.name)) continue;
        await walk(full);
      } else if (item.isFile()) {
        try {
          const st = await stat(full);
          entries.push(`${relative(rootDir, full)}:${st.size}:${Math.floor(st.mtimeMs)}`);
        } catch {
          /* ignore transient file */
        }
      }
    }
  };
  await walk(rootDir);
  return createHash('sha256').update(entries.join('\n')).digest('hex').slice(0, 24);
}

export class RuntimeGuardrail {
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly wallClockMs: number;
  private readonly softWallClockMs: number;
  private readonly enableSoftWallClockSteer: boolean;
  private readonly enableLoopSentinel: boolean;
  private readonly duplicateSteerThreshold: number;
  private readonly duplicateAbortThreshold: number;
  private readonly probeSteerCalls: number;
  private readonly probeSteerWindowMs: number;
  private readonly probeAbortCallsAfterSteer: number;
  private readonly probeAbortWindowAfterSteerMs: number;

  private softWallClockSent = false;
  private deliverableSubmitted = false;
  private lastWorkspaceSignature: string | null = null;

  // Progress watermark & stagnation state (reset immediately on any genuine progress)
  private noProgressStartedAt: number | null = null;
  private exactRepeatCounts = new Map<string, number>();
  private exactSteeredKeys = new Set<string>();
  private seenFetchKeys = new Set<string>();
  private probeCallsSinceProgress = 0;
  private probeSteerSentAt: number | null = null;
  private probeCallsAfterSteer = 0;

  constructor(options: RuntimeGuardrailOptions) {
    this.now = options.now ?? (() => Date.now());
    this.startedAt = this.now();
    this.wallClockMs = Math.max(0, Math.floor(options.wallClockMs));
    const ratio = options.softWallClockRatio ?? 0.75;
    this.softWallClockMs = this.wallClockMs > 0 ? Math.floor(this.wallClockMs * ratio) : 0;
    this.enableSoftWallClockSteer = options.enableSoftWallClockSteer ?? false;
    this.enableLoopSentinel = options.enableLoopSentinel ?? true;
    this.duplicateSteerThreshold = Math.max(2, options.duplicateSteerThreshold ?? 3);
    this.duplicateAbortThreshold = Math.max(this.duplicateSteerThreshold + 1, options.duplicateAbortThreshold ?? 5);
    this.probeSteerCalls = Math.max(3, options.probeSteerCalls ?? 12);
    this.probeSteerWindowMs = Math.max(1000, options.probeSteerWindowMs ?? 5 * 60_000);
    this.probeAbortCallsAfterSteer = Math.max(2, options.probeAbortCallsAfterSteer ?? 8);
    this.probeAbortWindowAfterSteerMs = Math.max(1000, options.probeAbortWindowAfterSteerMs ?? 3 * 60_000);
  }

  seedWorkspaceSignature(signature: string): void {
    this.lastWorkspaceSignature = signature;
  }

  markDeliverableSubmitted(): void {
    this.deliverableSubmitted = true;
    this.resetStagnation();
  }

  private resetStagnation(): void {
    this.noProgressStartedAt = null;
    this.exactRepeatCounts.clear();
    this.exactSteeredKeys.clear();
    this.probeCallsSinceProgress = 0;
    this.probeSteerSentAt = null;
    this.probeCallsAfterSteer = 0;
  }

  /** Periodic wall-clock check (dimensions 1 & 2). */
  checkClock(): GuardrailDecision {
    if (this.wallClockMs <= 0) return { action: 'none' };
    const elapsed = this.now() - this.startedAt;
    if (elapsed >= this.wallClockMs) {
      return {
        action: 'abort',
        code: 'wall_clock_budget_exhausted',
        limit: 'wall_clock',
        value: this.wallClockMs,
        detail: { elapsed_ms: elapsed, wall_clock_ms: this.wallClockMs },
      };
    }
    if (
      this.enableSoftWallClockSteer &&
      !this.softWallClockSent &&
      !this.deliverableSubmitted &&
      this.softWallClockMs > 0 &&
      elapsed >= this.softWallClockMs
    ) {
      this.softWallClockSent = true;
      const elapsedMin = Math.round(elapsed / 60_000);
      const remainMin = Math.max(1, Math.round((this.wallClockMs - elapsed) / 60_000));
      return {
        action: 'steer',
        code: 'wall_clock_soft_warning',
        message: `【运行时提醒】本次执行已持续约 ${elapsedMin} 分钟，距离单次执行硬超时还剩约 ${remainMin} 分钟。请核查核心产出是否已完备，优先收口并调用 submit_deliverable（若是终局交付项请一并调用 publish_project_delivery），避免在局部核对上持续空转。`,
        detail: { elapsed_ms: elapsed, remain_ms: this.wallClockMs - elapsed, wall_clock_ms: this.wallClockMs },
      };
    }
    return { action: 'none' };
  }

  /**
   * Evaluates one completed tool call against all 3 guardrail dimensions.
   * For `bash`, pass the freshly scanned `workspaceSignature` so file-mutating shell commands
   * are recognized as real progress while read-only verification loops are caught accurately.
   */
  recordToolCall(input: {
    toolName: string;
    args?: unknown;
    isError?: boolean;
    workspaceSignature?: string | null;
  }): GuardrailDecision {
    // Dimension 1 & 2 take precedence if wall-clock already tripped
    const clockDecision = this.checkClock();
    if (clockDecision.action === 'abort') return clockDecision;

    if (!this.enableLoopSentinel) return clockDecision;

    const tool = input.toolName;
    const isError = Boolean(input.isError);
    const key = argsDigest(tool, input.args);
    const now = this.now();

    // Check whether workspace files actually changed
    let workspaceChanged = false;
    if (typeof input.workspaceSignature === 'string' && input.workspaceSignature.length > 0) {
      if (this.lastWorkspaceSignature !== null && input.workspaceSignature !== this.lastWorkspaceSignature) {
        workspaceChanged = true;
      }
      this.lastWorkspaceSignature = input.workspaceSignature;
    }

    // Determine whether this call represents genuine substantive progress
    let madeProgress = false;
    if (!isError) {
      if (tool === 'submit_deliverable' || tool === 'publish_project_delivery') {
        this.deliverableSubmitted = true;
        madeProgress = true;
      } else if (DIRECT_PROGRESS_TOOLS.has(tool)) {
        madeProgress = true;
      } else if (tool === 'bash' && workspaceChanged) {
        madeProgress = true;
      } else if (NOVEL_FETCH_TOOLS.has(tool)) {
        if (!this.seenFetchKeys.has(key)) {
          this.seenFetchKeys.add(key);
          madeProgress = true;
        }
      }
    }

    if (madeProgress) {
      this.resetStagnation();
      return clockDecision;
    }

    if (this.noProgressStartedAt === null) {
      this.noProgressStartedAt = now;
    }

    // Signal A: Exact same tool + normalized args repeated without substantive progress
    const prevCount = this.exactRepeatCounts.get(key) ?? 0;
    const nextCount = prevCount + 1;
    this.exactRepeatCounts.set(key, nextCount);

    if (nextCount >= this.duplicateAbortThreshold) {
      return {
        action: 'abort',
        code: 'stagnation_loop_detected',
        limit: 'stagnation_loop',
        value: nextCount,
        detail: {
          signal: 'exact_duplicate_tool_call',
          tool,
          repeat_count: nextCount,
          no_progress_ms: now - this.noProgressStartedAt,
        },
      };
    }
    if (nextCount >= this.duplicateSteerThreshold && !this.exactSteeredKeys.has(key)) {
      this.exactSteeredKeys.add(key);
      return {
        action: 'steer',
        code: 'duplicate_tool_call_warning',
        message: `【运行时提醒】检测到你在无实质文件进展状态下已连续重复调用相同参数的 \`${tool}\` 工具 ${nextCount} 次。请立刻跳出重复调用循环，换用其他方法推进或基于已有成果收口提交。`,
        detail: {
          signal: 'exact_duplicate_tool_call',
          tool,
          repeat_count: nextCount,
          no_progress_ms: now - this.noProgressStartedAt,
        },
      };
    }

    // Signal B: Sustained probing/checking (`bash` with unchanged workspace, `grep`, `read`, `find`, `ls`) with zero progress
    if (PROBE_TOOLS.has(tool)) {
      this.probeCallsSinceProgress += 1;
      const noProgressElapsed = now - this.noProgressStartedAt;

      if (this.probeSteerSentAt !== null) {
        this.probeCallsAfterSteer += 1;
        const postSteerElapsed = now - this.probeSteerSentAt;
        if (
          this.probeCallsAfterSteer >= this.probeAbortCallsAfterSteer &&
          postSteerElapsed >= this.probeAbortWindowAfterSteerMs
        ) {
          return {
            action: 'abort',
            code: 'stagnation_loop_detected',
            limit: 'stagnation_loop',
            value: this.probeCallsSinceProgress,
            detail: {
              signal: 'probe_stagnation_after_steer',
              tool,
              probe_calls_since_progress: this.probeCallsSinceProgress,
              probe_calls_after_steer: this.probeCallsAfterSteer,
              no_progress_ms: noProgressElapsed,
              post_steer_ms: postSteerElapsed,
            },
          };
        }
      } else if (
        this.probeCallsSinceProgress >= this.probeSteerCalls &&
        noProgressElapsed >= this.probeSteerWindowMs
      ) {
        this.probeSteerSentAt = now;
        this.probeCallsAfterSteer = 0;
        const mins = Math.max(1, Math.round(noProgressElapsed / 60_000));
        return {
          action: 'steer',
          code: 'stagnation_loop_warning',
          message: `【运行时提醒】你已在未检测到工作区文件写入进展的情况下连续执行了 ${this.probeCallsSinceProgress} 次探测/核对调用（约 ${mins} 分钟）。注意：运行时仅通过当前沙箱工作区内的文件变更感知进展，请勿把脚本或拉取的数据留在工作区外的 \`/tmp\`（建议写进当前工作区或使用 \`deep_read(action="download")\` 落盘到 \`.sources/data/\`）。若主体成果已就绪，请直接收口并调用 submit_deliverable；若需继续推进，请将阶段性数据或正文明确落盘到工作区文件。`,
          detail: {
            signal: 'probe_stagnation',
            tool,
            probe_calls_since_progress: this.probeCallsSinceProgress,
            no_progress_ms: noProgressElapsed,
          },
        };
      }
    }

    return clockDecision;
  }
}
