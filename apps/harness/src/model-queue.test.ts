import { expect, test } from 'vitest';
import { ModelQueue, ModelQueueError, modelQueueOptionsFromEnv, type ModelQueueLogger } from './model-queue.js';

type Logged = { event: string; data: Record<string, unknown> };
function recorder(): { events: Logged[]; logger: ModelQueueLogger } {
 const events: Logged[] = [];
 return { events, logger: { info: (event, data) => { events.push({ event, data }); }, warn: (event, data) => { events.push({ event, data }); } } };
}
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

test('runs maxConcurrent tasks and keeps the rest in FIFO order', async () => {
 const queue = new ModelQueue({ maxConcurrent: 2, maxQueued: 8, deadlineMs: 1000 });
 const started: number[] = [];
 const task = (n: number) => queue.run(async () => { started.push(n); await sleep(20); return n; });
 const all = [task(1), task(2), task(3)];
 expect(queue.stats).toMatchObject({ running: 2, queued: 1, rejected: 0, maxConcurrent: 2, maxQueued: 8 });
 expect(await Promise.all(all)).toEqual([1, 2, 3]);
 expect(started).toEqual([1, 2, 3]);
 expect(queue.stats).toMatchObject({ running: 0, queued: 0, completed: 3, failed: 0, timedOut: 0 });
});

test('a full queue rejects with model_queue_full instead of growing without bound', async () => {
 const { events, logger } = recorder();
 const queue = new ModelQueue({ maxConcurrent: 1, maxQueued: 0, logger });
 const first = queue.run(async () => { await sleep(20); return 1; });
 const error = await queue.run(async () => 2).catch((reason: unknown) => reason);
 expect(error).toBeInstanceOf(ModelQueueError);
 expect((error as ModelQueueError).code).toBe('model_queue_full');
 expect(queue.stats.rejected).toBe(1);
 expect(events.filter(entry => entry.event === 'model_queue_full')).toHaveLength(1);
 expect(await first).toBe(1);
 // The budget frees up again once the running task settles.
 expect(await queue.run(async () => 3)).toBe(3);
});

test('each task records queue_wait_ms, model_ms and attempts', async () => {
 const { events, logger } = recorder();
 const queue = new ModelQueue({ maxConcurrent: 1, deadlineMs: 1000, logger });
 const first = queue.run(async () => { await sleep(30); return 'a'; }, { label: 'first' });
 const second = queue.run(async () => 'b', { label: 'second' });
 expect(await Promise.all([first, second])).toEqual(['a', 'b']);
 const ok = events.filter(entry => entry.event === 'model_task');
 expect(ok.map(entry => entry.data.label)).toEqual(['first', 'second']);
 for (const entry of ok) expect(entry.data).toMatchObject({ outcome: 'ok', attempts: 1 });
 expect(Number(ok[1]?.data.queue_wait_ms)).toBeGreaterThanOrEqual(20);
 expect(Number(ok[0]?.data.model_ms)).toBeGreaterThanOrEqual(20);
});

test('a task that outlives its deadline is aborted and logged as model_timeout', async () => {
 const { events, logger } = recorder();
 const queue = new ModelQueue({ maxConcurrent: 1, maxQueued: 1, deadlineMs: 20, logger });
 let aborted = false;
 const slow = queue.run(async signal => {
  signal.addEventListener('abort', () => { aborted = true; });
  await sleep(200);
  return 'too late';
 }, { label: 'slow' });
 await expect(slow).rejects.toMatchObject({ code: 'model_timeout' });
 expect(aborted).toBe(true);
 expect(queue.stats).toMatchObject({ timedOut: 1, running: 0, queued: 0 });
 const logged = events.filter(entry => entry.event === 'model_timeout');
 expect(logged).toHaveLength(1);
 expect(logged[0]?.data).toMatchObject({ label: 'slow', outcome: 'timeout', attempts: 1 });
 await queue.idle();
});

test('queue parameters come from the environment with safe defaults', () => {
 expect(modelQueueOptionsFromEnv({})).toEqual({ maxConcurrent: 2, maxQueued: 32, deadlineMs: 60000 });
 expect(modelQueueOptionsFromEnv({ MODEL_QUEUE_CONCURRENCY: '3', MODEL_QUEUE_MAX_QUEUED: '4', SUPERAGENT_TIMEOUT_MS: '1500' })).toEqual({ maxConcurrent: 3, maxQueued: 4, deadlineMs: 1500 });
 expect(() => modelQueueOptionsFromEnv({ MODEL_QUEUE_CONCURRENCY: '0' })).toThrow(/MODEL_QUEUE_CONCURRENCY/);
 expect(() => modelQueueOptionsFromEnv({ MODEL_QUEUE_MAX_QUEUED: 'nope' })).toThrow(/MODEL_QUEUE_MAX_QUEUED/);
});