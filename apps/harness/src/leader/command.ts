/**
 * Waits for a submitted command to reach a terminal status by draining the outbox.
 * The harness control loop is the only writer, so a bounded drain is a deterministic wait.
 */
import { setTimeout as delay } from 'node:timers/promises';
import type { Database } from '@harness/db';

export const TERMINAL_COMMAND_STATUS = ['confirmed', 'rejected', 'conflict', 'outcome_unknown'] as const;

export interface CommandWaiter { db: Database; processOne(owner: string): Promise<boolean> }

export async function awaitCommandSettled(runtime: CommandWaiter, tenant: string, commandId: string, owner: string, maxSteps = 120): Promise<string> {
 let status = 'accepted';
 for (let i = 0; i < maxSteps && !(TERMINAL_COMMAND_STATUS as readonly string[]).includes(status); i++) {
  const row = (await runtime.db.query('SELECT status FROM commands WHERE tenant_id=$1 AND id=$2', [tenant, commandId])).rows[0];
  status = String(row?.status ?? status);
  if ((TERMINAL_COMMAND_STATUS as readonly string[]).includes(status)) break;
  const processed = await runtime.processOne(owner);
  status = String((await runtime.db.query('SELECT status FROM commands WHERE tenant_id=$1 AND id=$2', [tenant, commandId])).rows[0]?.status ?? status);
  if ((TERMINAL_COMMAND_STATUS as readonly string[]).includes(status)) break;
  if (!processed) {
   // In multi-pod mode, a sibling Harness process may currently hold `state = 'claimed'` on this command's outbox job.
   const ob = (
    await runtime.db.query(
     "SELECT state FROM outbox WHERE tenant_id=$1 AND (aggregate_id=$2 OR payload->>'command_id'=$2) ORDER BY created_at DESC LIMIT 1",
     [tenant, commandId],
    )
   ).rows[0];
   if (!ob || (ob.state !== 'pending' && ob.state !== 'claimed')) break;
   await delay(25);
  }
 }
 return status;
}