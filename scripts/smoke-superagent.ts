import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { proposeDecision } from '../apps/harness/src/decisions.js';
import { configureSuperagent, type SuperagentContext } from '../apps/harness/src/superagent.js';

// Real-model smoke for the Superagent lane. Requires a configured provider; skipped otherwise.
if (!process.env.SUPERAGENT_MODEL_PROVIDER || !process.env.SUPERAGENT_MODEL_ID) {
  console.log(JSON.stringify({ status: 'skipped', reason: 'SUPERAGENT_MODEL_PROVIDER and SUPERAGENT_MODEL_ID are required; no real inference was run' }));
  process.exit(2);
}

const runId = randomUUID();
const root = resolve('.data/superagent-smoke', runId);
const configured = await configureSuperagent({ ...process.env, SUPERAGENT_ENGINE: 'pi', DATA_DIR: root });
if (configured.engine !== 'pi') {
  console.error(JSON.stringify({ status: 'failed', reason: configured.fallbackReason, hint: 'check SUPERAGENT_MODEL_*, PI_MODELS_PATH and PI_AUTH_PATH' }));
  process.exit(1);
}

const context: SuperagentContext = {
  conversationId: `smoke-${runId}`,
  messageId: `message-${runId}`,
  text: '请帮我分析这批实验，给我复现实验报告',
  projects: [
    { id: 'project-smoke', name: '实验复现', description: '上一轮实验复现与对照分析', status: 'active', team_id: 'team-smoke', open_workitems: 2, recent_activity: new Date(0).toISOString() },
  ],
  teams: [
    { id: 'team-smoke', name: '实验复现团队', expertise: ['实验复现', '数据分析'], member_count: 2, project_count: 1 },
  ],
  recentMessages: [{ role: 'user', content: '上次的实验复现先按对照组分两个阶段推进。' }],
};

try {
  const outcome = await configured.runner.decide(context);
  const proposeCall = outcome.traces.find(trace => trace.tool === 'propose_decision');
  assert(proposeCall && proposeCall.outcome === 'ok', 'the real model must call propose_decision');
  const rules = proposeDecision({ text: context.text, projects: context.projects, teams: context.teams });
  assert(/[\u4e00-\u9fff]/.test(outcome.proposal.rationale), 'rationale must be Chinese');
  assert(outcome.proposal.rationale.length <= 200, 'rationale must stay within contract');
  assert.notEqual(outcome.proposal.rationale, rules.rationale, 'rationale must not be the rules template text');
  assert(['new_project', 'attach_to_existing', 'ask_user'].includes(outcome.proposal.decision));
  console.log(JSON.stringify({
    status: 'passed', run_id: runId, engine: 'pi', real_model: true,
    decision: outcome.proposal.decision, rationale: outcome.proposal.rationale,
    project_id: outcome.proposal.project_id, team_id: outcome.proposal.team_id,
    assistant_text: outcome.assistantText, degrade_reason: outcome.degradeReason, traces: outcome.traces,
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ status: 'failed', run_id: runId, reason: error instanceof Error ? error.message : 'unknown' }));
  process.exit(1);
}