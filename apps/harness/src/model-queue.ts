/**
 * Bounded in-process queue for every model call (Superagent decision, later Leader planning).
 *
 * The control loop (outbox/lease/reconcile/revoke) must never wait for a model, so each
 * caller hands over a task and keeps going. The queue owns the concurrency budget, the
 * queue length cap and the per-task deadline; every decision records queue_wait_ms,
 * model_ms and attempts so a slow lane is visible in logs.
 */
export type ModelQueueOutcome = 'ok' | 'error' | 'timeout' | 'rejected';
export type ModelQueueErrorCode = 'model_queue_full' | 'model_timeout';

export interface ModelQueueLogger {
 info(event: string, data: Record<string, unknown>): void;
 warn(event: string, data: Record<string, unknown>): void;
}

export class ModelQueueError extends Error {
 constructor(readonly code: ModelQueueErrorCode, message?: string) { super(message ?? code); this.name = 'ModelQueueError'; }
}

export interface ModelQueueOptions {
 maxConcurrent?: number;
 maxQueued?: number;
 deadlineMs?: number;
 logger?: ModelQueueLogger;
}

export interface ModelQueueTaskOptions { label?: string; deadlineMs?: number }

export interface ModelQueueStats {
 queued: number;
 running: number;
 rejected: number;
 maxConcurrent: number;
 maxQueued: number;
 deadlineMs: number;
 completed: number;
 failed: number;
 timedOut: number;
}

interface QueueEntry {
 task: (signal: AbortSignal) => Promise<unknown>;
 label: string;
 deadlineMs: number;
 enqueuedAt: number;
 resolve: (value: unknown) => void;
 reject: (error: unknown) => void;
}

const DEFAULT_MAX_CONCURRENT = 2, DEFAULT_MAX_QUEUED = 32, DEFAULT_DEADLINE_MS = 60000;
const now = (): number => performance.now();
const bounded = (name: string, value: number | undefined, fallback: number, min: number, max: number): number => {
 const resolved = value ?? fallback;
 if (!Number.isSafeInteger(resolved) || resolved < min || resolved > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
 return resolved;
};

export class ModelQueue {
 private readonly maxConcurrent: number;
 private readonly maxQueued: number;
 private readonly defaultDeadlineMs: number;
 private readonly logger: ModelQueueLogger | undefined;
 private readonly waiting: QueueEntry[] = [];
 private readonly idleWaiters: (() => void)[] = [];
 private runningCount = 0;
 private rejectedCount = 0;
 private completedCount = 0;
 private failedCount = 0;
 private timedOutCount = 0;

 constructor(options: ModelQueueOptions = {}) {
  this.maxConcurrent = bounded('MODEL_QUEUE_CONCURRENCY', options.maxConcurrent, DEFAULT_MAX_CONCURRENT, 1, 64);
  this.maxQueued = bounded('MODEL_QUEUE_MAX_QUEUED', options.maxQueued, DEFAULT_MAX_QUEUED, 0, 4096);
  this.defaultDeadlineMs = bounded('SUPERAGENT_TIMEOUT_MS', options.deadlineMs, DEFAULT_DEADLINE_MS, 1, 600000);
  this.logger = options.logger;
 }

 get stats(): ModelQueueStats {
  return {
   queued: this.waiting.length, running: this.runningCount, rejected: this.rejectedCount,
   maxConcurrent: this.maxConcurrent, maxQueued: this.maxQueued, deadlineMs: this.defaultDeadlineMs,
   completed: this.completedCount, failed: this.failedCount, timedOut: this.timedOutCount,
  };
 }

 /** Never throws synchronously; a full queue returns a rejected promise so callers stay non-blocking. */
 run<T>(task: (signal: AbortSignal) => Promise<T>, options: ModelQueueTaskOptions = {}): Promise<T> {
  const label = options.label ?? 'model';
  if (this.runningCount >= this.maxConcurrent && this.waiting.length >= this.maxQueued) {
   this.rejectedCount += 1;
   this.logger?.warn('model_queue_full', { label, queued: this.waiting.length, running: this.runningCount, maxConcurrent: this.maxConcurrent, maxQueued: this.maxQueued, attempts: 0 });
   return Promise.reject(new ModelQueueError('model_queue_full', `model queue full (${this.waiting.length}/${this.maxQueued} queued, ${this.runningCount}/${this.maxConcurrent} running)`));
  }
  return new Promise<T>((resolve, reject) => {
   this.waiting.push({ task: task as (signal: AbortSignal) => Promise<unknown>, label, deadlineMs: options.deadlineMs ?? this.defaultDeadlineMs, enqueuedAt: now(), resolve: resolve as (value: unknown) => void, reject });
   this.pump();
  });
 }

 /** Resolves once nothing is queued or running. Used by tests and graceful shutdown. */
 idle(): Promise<void> {
  if (this.runningCount === 0 && this.waiting.length === 0) return Promise.resolve();
  return new Promise<void>(resolve => { this.idleWaiters.push(resolve); });
 }

 private pump(): void {
  while (this.runningCount < this.maxConcurrent && this.waiting.length > 0) {
   const entry = this.waiting.shift();
   if (!entry) break;
   this.runningCount += 1;
   void this.execute(entry);
  }
  if (this.runningCount === 0 && this.waiting.length === 0) {
   for (const resolve of this.idleWaiters.splice(0)) resolve();
  }
 }

 private async execute(entry: QueueEntry): Promise<void> {
  const startedAt = now(), queueWaitMs = startedAt - entry.enqueuedAt;
  const controller = new AbortController();
  let timedOut = false, timer: ReturnType<typeof setTimeout> | undefined;
  try {
   const task = entry.task(controller.signal);
   // The deadline race may settle first; the model promise must never become an unhandled rejection.
   task.catch(() => {});
   const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { timedOut = true; controller.abort(); reject(new ModelQueueError('model_timeout', `${entry.label} exceeded ${entry.deadlineMs}ms`)); }, entry.deadlineMs);
   });
   const value = await Promise.race([task, deadline]);
   this.completedCount += 1;
   this.record('ok', entry, queueWaitMs, now() - startedAt, 1);
   entry.resolve(value);
  } catch (error) {
   const timeout = timedOut || (error instanceof ModelQueueError && error.code === 'model_timeout');
   if (timeout) { this.timedOutCount += 1; this.record('timeout', entry, queueWaitMs, now() - startedAt, 1); }
   else { this.failedCount += 1; this.record('error', entry, queueWaitMs, now() - startedAt, 1); }
   entry.reject(error);
  } finally {
   if (timer) clearTimeout(timer);
   this.runningCount -= 1;
   this.pump();
  }
 }

 private record(outcome: ModelQueueOutcome, entry: QueueEntry, queueWaitMs: number, modelMs: number, attempts: number): void {
  const data = { label: entry.label, outcome, queue_wait_ms: Math.round(queueWaitMs), model_ms: Math.round(modelMs), attempts, queued: this.waiting.length, running: this.runningCount };
  if (outcome === 'ok') this.logger?.info('model_task', data);
  else this.logger?.warn(outcome === 'timeout' ? 'model_timeout' : 'model_failed', data);
 }
}

/** Queue parameters from the environment; invalid values fail fast instead of silently shrinking the budget. */
export function modelQueueOptionsFromEnv(env: { [key: string]: string | undefined }): ModelQueueOptions {
 const int = (name: string, fallback: number): number => {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error(`${name} must be an integer`);
  return value;
 };
 return { maxConcurrent: bounded('MODEL_QUEUE_CONCURRENCY', int('MODEL_QUEUE_CONCURRENCY', DEFAULT_MAX_CONCURRENT), DEFAULT_MAX_CONCURRENT, 1, 64), maxQueued: bounded('MODEL_QUEUE_MAX_QUEUED', int('MODEL_QUEUE_MAX_QUEUED', DEFAULT_MAX_QUEUED), DEFAULT_MAX_QUEUED, 0, 4096), deadlineMs: bounded('SUPERAGENT_TIMEOUT_MS', int('SUPERAGENT_TIMEOUT_MS', DEFAULT_DEADLINE_MS), DEFAULT_DEADLINE_MS, 1, 600000) };
}