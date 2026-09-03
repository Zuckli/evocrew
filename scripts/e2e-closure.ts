/**
 * WBS-2.4/2.5 closure script: user message → leader plan → auto-dispatch → worker settle → leader
 * review → workitem accepted, over real PostgreSQL and real HTTP.
 *
 * Two leader paths, both closed end to end:
 * - no model configured: the deterministic fixture planner runs in-process and the run reports
 *   `model: 'fixture'`;
 * - `PI_MODEL_PROVIDER`/`PI_MODEL_ID` set: the plan comes from a real Pi `leader_decision` attempt
 *   (real model + role host), and the run fails (exit 1) unless that attempt recorded `plan.proposed`
 *   and made zero `propose_operation` calls. A configured model is a verified path, never an
 *   "unverified" exit.
 *
 * Two member paths as well: the default deterministic engine, and `MEMBER_ENGINE=pi` (or
 * `PI_ENGINE=pi`) which executes the member attempt with the real Pi engine (`PiSdkAdapter`). The
 * run reports `member_engine: 'pi' | 'fixture'`; a requested `pi` member without model
 * configuration exits 2 rather than faking a pass.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { testDatabase, destroyTestDatabase } from '../packages/db/src/testing.js';
import { MemoryObjectFixture, PmFixture, ToolFixture } from '../packages/adapters/src/fixtures.js';
import type { Actor, ProjectProjection } from '@harness/contracts';
import { HarnessService } from '../apps/harness/src/gateway.js';
import { buildHarnessApp } from '../apps/harness/src/app.js';
import { FixtureLeaderPlanner } from '../apps/harness/src/leader/fixture-planner.js';
import { HttpHarnessClient } from '../apps/api/src/client.js';
import { PiWorker } from '../apps/worker/src/worker.js';
import { FakePiEngine, type PiEngine } from '../apps/worker/src/engine.js';
import { configuredEngine } from '../apps/worker/src/runtime.js';

const EXIT_FAILED = 1, EXIT_MISSING_PREREQUISITE = 2;
const TENANT = 'tenant', PROJECT = 'closure', OWNER = 'e2e-closure', PLANNED_WORKITEMS = 3;
const provider = process.env.PI_MODEL_PROVIDER, modelId = process.env.PI_MODEL_ID;
/** A configured model must plan through a real `leader_decision` attempt; it never downgrades to the fixture. */
const runModel = Boolean(provider && modelId);
const requestedMemberEngine = (process.env.MEMBER_ENGINE ?? '').trim().toLowerCase();
if (requestedMemberEngine && !['pi', 'fixture'].includes(requestedMemberEngine)) {
 console.log(JSON.stringify({ status: 'unverified', reason: `MEMBER_ENGINE must be pi or fixture, got ${requestedMemberEngine}`, exit_code: EXIT_MISSING_PREREQUISITE }));
 process.exit(EXIT_MISSING_PREREQUISITE);
}
/** `MEMBER_ENGINE=pi` or `PI_ENGINE=pi` runs the member attempt on the real Pi engine. */
const runMemberPi = requestedMemberEngine === 'pi' || (!requestedMemberEngine && (process.env.PI_ENGINE ?? '').trim() === 'pi');

const runId = randomUUID(), root = resolve('.data/e2e-closure', runId), startedAt = Date.now();
const steps: { step: string; at_ms: number; detail: Record<string, unknown> }[] = [];
const step = (name: string, detail: Record<string, unknown> = {}): void => { steps.push({ step: name, at_ms: Date.now() - startedAt, detail }); };

/**
 * Member execution for the leader-planned workitems. Leader plans themselves carry no effects; the
 * script pins one concrete action on the first workitem (through `RevisePlan`, never a direct write)
 * so a member attempt really has something to propose and the run can assert `propose_operation`.
 */
const MEMBER_STEP = { generation: 1, action: 'save', target: 'job1', args: { step: 1 } } as const;

let db: ReturnType<typeof testDatabase> | undefined, app: ReturnType<typeof buildHarnessApp> | undefined, closed = false;
try { db = testDatabase(); await db.migrate(); }
catch (error) {
 const reason = error instanceof Error ? error.message : String(error);
 await db?.close?.().catch(() => {});
 console.log(JSON.stringify({ status: 'unverified', reason: `PostgreSQL prerequisite failed: ${reason}`, exit_code: EXIT_MISSING_PREREQUISITE }));
 process.exit(EXIT_MISSING_PREREQUISITE);
}

/**
 * The member engine is a real prerequisite, not a hint: asking for `pi` without a usable model
 * configuration exits 2 with the reason, so a missing model can never look like a passing run.
 */
let memberEngine: { engine: PiEngine; model: { provider: string; id: string } } | null = null;
if (runMemberPi) {
 try { memberEngine = await configuredEngine({ ...process.env, PI_ENGINE: 'pi' }); }
 catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  await db?.close?.().catch(() => {});
  console.log(JSON.stringify({ status: 'unverified', reason: `member engine pi prerequisite failed: ${reason}`, exit_code: EXIT_MISSING_PREREQUISITE }));
  process.exit(EXIT_MISSING_PREREQUISITE);
 }
}

let status: 'passed' | 'failed' = 'passed';
const database = db!;
try {
 await mkdir(root, { recursive: true });
 const pm = new PmFixture(), tools = new ToolFixture(), objects = new MemoryObjectFixture();
 const service = new HarnessService({ db: database, pm, tools, objects, leaderPlanner: new FixtureLeaderPlanner({ workitems: PLANNED_WORKITEMS }), leaderLaneTtlMs: 120000 });
 // Planning is the model's job; the review port stays deterministic until WF4 lands a model reviewer.
 const modelEngine = runModel ? await configuredEngine({ ...process.env, PI_ENGINE: 'pi' }) : null;
 const actor: Actor = { tenant: TENANT, id: 'user', role: 'user', projects: ['*'], canApprove: true };
 const a = { tenant: TENANT, actor: actor.id, correlation: id() };
 const team = await service.repo.createTeam(a, 'Closure team');
 const settleOutbox = async (): Promise<void> => { for (let i = 0; i < 100; i++) { if (!(await service.processOne(OWNER))) break; } };
 const command = async (input: Parameters<HarnessService['submit']>[2]): Promise<{ id: string; status: string }> => {
  const row = await service.submit(actor, PROJECT, input, id());
  for (let i = 0; i < 100; i++) {
   const current = String((await database.query('SELECT status FROM commands WHERE id=$1', [row.id])).rows[0]?.status);
   if (!['accepted', 'awaiting_pm', 'running'].includes(current)) return { id: String(row.id), status: current };
   if (!(await service.processOne(OWNER))) break;
  }
  return { id: String(row.id), status: String((await database.query('SELECT status FROM commands WHERE id=$1', [row.id])).rows[0]?.status) };
 };

 // 1. The user states the goal; the leader lane wakes on that mailbox entry.
 const runtimeModel = modelEngine?.model ?? memberEngine?.model ?? null;
 const created = await command({ kind: 'CreateProject', payload: { name: 'Closure project', team_id: team.teamId, user_choice: 'new', ...(runtimeModel ? { runtime: { model: runtimeModel } } : {}) } });
 await service.setPolicy(actor, '*', null, 1, `global-${runId}`); await service.setPolicy(actor, PROJECT, 'full_access', 0, `project-${runId}`);
 const message = await command({ kind: 'Message', payload: { text: '请拆解交付计划：调研、实现、验收三步，按依赖顺序推进。' } });
 step('user_message', { project_command: created, message_command: message, model: runModel ? 'pi' : 'fixture', model_runtime: modelEngine ? modelEngine.model : null });

 const harness = buildHarnessApp(service, { api: { kind: 'api', tenant: TENANT, id: 'api' }, scheduler: { kind: 'scheduler', tenant: TENANT, id: 'leader' }, worker: { kind: 'worker', tenant: TENANT, id: 'worker' } });
 app = harness;
 const url = await app.listen({ host: '127.0.0.1', port: 0 });

 // 2. The leader plans in a real leader_decision attempt (model) or through the persisted port
 // (fixture); either way the settled plan lands through RevisePlan, never by direct write.
 let leaderAttemptId: string | null = null;
 if (modelEngine) {
  const tick = await service.tickLeaderAttempts(OWNER, TENANT);
  const opened = tick.outcomes.find(entry => entry.outcome === 'attempt_created');
  if (tick.created !== 1 || !opened || opened.outcome !== 'attempt_created') throw new Error(`leader activation did not open exactly one attempt: ${JSON.stringify(tick.outcomes)}`);
  leaderAttemptId = opened.attempt_id;
  const leaderWorker = new PiWorker(new HttpHarnessClient(url, 'worker'), modelEngine.engine, 'worker');
  const settledLeader = await leaderWorker.runOnce();
  if (settledLeader?.attempt_id !== leaderAttemptId) throw new Error(`worker settled ${String(settledLeader?.attempt_id)} instead of the leader attempt ${leaderAttemptId}`);
  const applied = await service.settleLeaderAttempts(OWNER, TENANT);
  const landedPlan = applied.find(entry => entry.outcome === 'applied' && entry.attempt_id === leaderAttemptId);
  if (!landedPlan) throw new Error(`the leader attempt produced no applied plan: ${JSON.stringify(applied)}`);
  const kinds = (await database.query('SELECT kind,count(*)::int AS n FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 GROUP BY kind', [TENANT, leaderAttemptId])).rows;
  const count = (kind: string): number => Number(kinds.find(row => row.kind === kind)?.n ?? 0);
  const tools = (await database.query("SELECT payload->>'tool' AS tool,count(*)::int AS n FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='tool.finished' GROUP BY 1", [TENANT, leaderAttemptId])).rows;
  if (count('plan.proposed') < 1) throw new Error('the model leader run recorded no plan.proposed event');
  if (tools.some(row => row.tool === 'propose_operation')) throw new Error('the leader_decision run called propose_operation; planning must only propose a plan');
  if (!tools.some(row => row.tool === 'propose_plan')) throw new Error('the leader_decision run never called propose_plan');
  step('leader_plan', { model: 'pi', model_provider: modelEngine.model.provider, model_id: modelEngine.model.id, attempt_id: leaderAttemptId, attempt_phase: settledLeader.phase, plan_proposed: count('plan.proposed'), tool_calls: tools.map(row => ({ tool: row.tool, calls: Number(row.n) })), propose_operation: 0, mailbox_cursor: opened.mailbox_cursor });
 } else {
  const admitted = await service.tickLeaderPlanning(OWNER, TENANT); await service.settleLeaderPlans();
  step('leader_plan', { admitted_lanes: admitted, model: 'fixture' });
 }
 const planEvent = (await database.query("SELECT seq,data,created_at FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind='plan.recorded' ORDER BY seq DESC LIMIT 1", [TENANT, PROJECT])).rows[0];
 if (!planEvent) throw new Error('no plan.recorded event: the leader plan was not applied');
 const planData = planEvent.data as { workitems?: unknown[]; source_attempt_id?: unknown; plan_digest?: unknown };
 const planned = (planData.workitems ?? []) as { id: string; title: string; depends_on?: string[] }[];
 // The fixture plans exactly PLANNED_WORKITEMS; a model decides its own count (host caps it at 20).
 const minimumPlanned = modelEngine ? 1 : PLANNED_WORKITEMS;
 if (planned.length < minimumPlanned) throw new Error(`leader plan produced ${planned.length} workitems, expected at least ${minimumPlanned}`);
 const landed = (await database.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [TENANT, PROJECT])).rows[0]!.data as ProjectProjection;
 // Roots start ready; work that waits on an unaccepted dependency starts proposed and is promoted later.
 if (landed.workitems.some(item => !['ready', 'proposed'].includes(item.state))) throw new Error(`unexpected planned states: ${landed.workitems.map(item => item.state).join(',')}`);
 step('leader_plan_applied', { plan_event_seq: planEvent.seq, plan_digest: planData.plan_digest, source_attempt_id: planData.source_attempt_id, workitems: planned.map(item => ({ id: item.id, title: item.title, depends_on: item.depends_on ?? [] })), initial_states: landed.workitems.map(item => ({ id: item.id, state: item.state })) });
 // Pin one concrete step on every workitem through the normal plan command, so each member attempt
 // has a real action slot and `propose_operation` is a genuine call rather than a no-op.
 const pinned = await command({ kind: 'RevisePlan', payload: { workitems: landed.workitems.map((item, index) => ({ id: item.id, title: item.title, revision: item.revision, state: item.state, dependencies: item.dependencies, evidence: item.evidence, accepted: item.accepted, actions: [{ step_id: `save-${item.id}`, ...MEMBER_STEP }] })) } });
 if (pinned.status !== 'confirmed') throw new Error(`pinning the member step did not confirm: ${pinned.status}`);
 const scoped = (await database.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [TENANT, PROJECT])).rows[0]!.data as ProjectProjection;
 const scopedAction = scoped.workitems.find(item => (item.actions ?? []).length > 0);
 if (!scopedAction) throw new Error('no workitem carries a concrete action after pinning the member step');
 step('member_scope_pinned', { workitem_id: scopedAction.id, actions: scopedAction.actions });

 const worker = new PiWorker(new HttpHarnessClient(url, 'worker'), memberEngine ? memberEngine.engine : new FakePiEngine(), 'worker');

 // 3. Dispatch, execute and review until every planned workitem is accepted.
 const dispatched: { workitem_id: string; command_id: string; attempt_id: string; status?: string; propose_operations: number }[] = [];
 const reviews: { workitem_id: string; decision: string; work_revision: number }[] = [];
 const acceptedCount = async (): Promise<number> => {
  const data = (await database.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [TENANT, PROJECT])).rows[0]!.data as ProjectProjection;
  return data.workitems.filter(item => item.accepted).length;
 };
 for (let round = 0; round < 12 && (await acceptedCount()) < planned.length; round++) {
  const outcomes = await service.tickReadyDispatch(OWNER, TENANT, [PROJECT]);
  for (const outcome of outcomes) {
   for (const entry of outcome.dispatched) {
    if (entry.status !== 'confirmed') throw new Error(`dispatch of ${entry.workitem_id} did not confirm: ${entry.status}`);
    // The request id lives in the recovery cursor until the worker settles and rewrites it, so resolve it now.
    const attemptId = String((await database.query("SELECT id FROM attempts WHERE tenant_id=$1 AND recovery_cursor->>'request_id'=$2", [TENANT, entry.command_id])).rows[0]?.id ?? '');
    if (!attemptId) throw new Error(`no attempt was opened for ${entry.workitem_id}`);
    const settled = await worker.runOnce();
    if (!settled) throw new Error(`worker settled nothing for ${entry.workitem_id}`);
    if (settled.attempt_id !== attemptId) throw new Error(`worker settled ${settled.attempt_id} instead of ${attemptId}`);
    // A member run is only real when the attempt settled, stored a snapshot and proposed an operation.
    const attemptRow = (await database.query('SELECT phase,snapshot_ref FROM attempts WHERE tenant_id=$1 AND id=$2', [TENANT, attemptId])).rows[0];
    if (String(attemptRow?.phase) !== 'succeeded') throw new Error(`member attempt ${attemptId} ended in phase ${String(attemptRow?.phase)}`);
    if (!attemptRow?.snapshot_ref) throw new Error(`member attempt ${attemptId} settled with no snapshot`);
    const proposedOperations = Number((await database.query("SELECT count(*)::int AS n FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='tool.finished' AND payload->>'tool'='propose_operation'", [TENANT, attemptId])).rows[0]?.n ?? 0);
    if (proposedOperations < 1) throw new Error(`member attempt ${attemptId} (member_engine=${memberEngine ? 'pi' : 'fixture'}) recorded no propose_operation`);
    dispatched.push({ workitem_id: entry.workitem_id, command_id: entry.command_id, attempt_id: attemptId, status: settled.phase, propose_operations: proposedOperations });
   }
   step('dispatch_round', { round, dispatched: outcome.dispatched.map(entry => entry.workitem_id), blocked: outcome.blocked, unblocked: outcome.unblocked, skipped: outcome.skipped, capacity: outcome.capacity });
  }
  const decisions = await service.tickLeaderReview(OWNER, TENANT);
  for (const decision of decisions) reviews.push({ workitem_id: decision.workitem_id, decision: decision.decision, work_revision: decision.work_revision });
 }
 await settleOutbox();

 // 4. The project is only acceptable when every planned workitem is accepted by an explicit review.
 if ((await acceptedCount()) !== planned.length) throw new Error(`only ${await acceptedCount()} of ${planned.length} workitems were accepted`);
 const final = (await database.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [TENANT, PROJECT])).rows[0]!.data as ProjectProjection;
 const reviewEvents = (await database.query("SELECT seq,data FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind='leader_review' ORDER BY seq", [TENANT, PROJECT])).rows;
 if (reviewEvents.length !== planned.length) throw new Error(`${reviewEvents.length} review events for ${planned.length} workitems`);
 const appendOutcomes = (await database.query("SELECT count(*)::int AS n FROM attempts WHERE tenant_id=$1 AND phase<>'succeeded'", [TENANT])).rows[0]!.n;
 if (Number(appendOutcomes) !== 0) throw new Error(`${appendOutcomes} attempts did not settle`);
 step('closure', { accepted_workitems: final.workitems.filter(item => item.accepted).map(item => item.id), workitem_states: final.workitems.map(item => ({ id: item.id, state: item.state, accepted: item.accepted })), review_events: reviewEvents.map(row => ({ seq: row.seq, attempt_id: (row.data as { attempt_id?: unknown }).attempt_id, decision: (row.data as { decision?: unknown }).decision })) });

 const output = {
  status, run_id: runId, model: runModel ? 'pi' : 'fixture', model_runtime: modelEngine ? modelEngine.model : null,
  member_engine: memberEngine ? 'pi' : 'fixture', member_engine_runtime: memberEngine ? memberEngine.model : null, leader_attempt_id: leaderAttemptId,
  postgres: true, http: true, project_id: PROJECT,
  workitems_planned: planned.length, workitems_dispatched: dispatched.length, propose_operations: dispatched.reduce((total, item) => total + item.propose_operations, 0), workitems_accepted: final.workitems.filter(item => item.accepted).length,
  dispatched, reviews, steps, evidence_dir: root,
 };
 await writeFile(resolve(root, 'result.json'), JSON.stringify(output, null, 2)).catch(() => {});
 console.log(JSON.stringify(output, null, 2));
} catch (error) {
 status = 'failed';
 console.error(JSON.stringify({ status, reason: error instanceof Error ? error.message : String(error), steps, evidence_dir: root }));
} finally {
 // Drops the throwaway `test_*` schema so repeated runs do not accumulate state.
 if (!closed) { closed = true; if (app) await app.close(); await destroyTestDatabase(database).catch(() => {}); }
}
if (status !== 'passed') process.exit(EXIT_FAILED);

function id(): string { return randomUUID(); }
