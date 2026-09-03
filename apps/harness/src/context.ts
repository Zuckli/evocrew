import type { Database } from '@harness/db';
import { Repository } from '../../../packages/db/src/repository.js';
import type { ObjectStore, PmAdapter, ToolAdapter } from '../../../packages/adapters/src/ports.js';
import type { JobAdapter } from '../../../packages/adapters/src/jobs.js';
import { ModelQueue, type ModelQueueLogger } from './model-queue.js';

/** Time source so decision/timer code can be exercised without waiting for the wall clock. */
export interface HarnessClock { now(): number }
export const systemClock: HarnessClock = { now: () => Date.now() };

export interface HarnessLogger extends ModelQueueLogger {
 error(event: string, data?: Record<string, unknown>): void;
}

/** Structured one-line JSON logs; no model prompt or user text is ever passed here. */
export const consoleLogger: HarnessLogger = {
 info(event, data) { console.log(JSON.stringify({ level: 'info', event, ...data })); },
 warn(event, data) { console.warn(JSON.stringify({ level: 'warn', event, ...data })); },
 error(event, data) { console.error(JSON.stringify({ level: 'error', event, ...data })); },
};

export interface ModuleContextOptions {
 db: Database;
 pm: PmAdapter;
 tools: ToolAdapter;
 objects: ObjectStore;
 /** Job backend handle when this process also reconciles jobs; module code stays optional-safe. */
 jobs?: JobAdapter | null;
 clock?: HarnessClock;
 logger?: HarnessLogger;
 modelQueue?: ModelQueue;
}

/**
 * The single dependency bundle every harness module receives through its constructor.
 * Modules never reach for process.env or globals: tests inject a fake clock, logger and queue.
 */
export interface ModuleContext {
 readonly db: Database;
 readonly repo: Repository;
 readonly pm: PmAdapter;
 readonly tools: ToolAdapter;
 readonly objects: ObjectStore;
 readonly jobs: JobAdapter | null;
 readonly clock: HarnessClock;
 readonly logger: HarnessLogger;
 readonly modelQueue: ModelQueue;
}

export function createModuleContext(options: ModuleContextOptions): ModuleContext {
 const logger = options.logger ?? consoleLogger;
 return {
  db: options.db,
  repo: new Repository(options.db),
  pm: options.pm,
  tools: options.tools,
  objects: options.objects,
  jobs: options.jobs ?? null,
  clock: options.clock ?? systemClock,
  logger,
  modelQueue: options.modelQueue ?? new ModelQueue({ logger }),
 };
}