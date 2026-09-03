import { defineProfile, type AgentProfile } from '../profile.js';

/**
 * Three example profiles. They exist to prove one claim: the same core, driven
 * by different data, behaves as a worker, a leader or a superagent. Nothing
 * here is a product definition — a real deployment supplies its own profiles.
 *
 * Note what differs and what does not:
 *   differs  → tool surface, budget, prompt sections, capabilities
 *   same     → runtime, gates, event stream, evidence rules, session format
 */

export const workerProfile: AgentProfile = defineProfile({
  id: 'worker',
  version: 1,
  model: { provider: 'litellm', id: 'deepseek-v4.1-flash', thinking: 'off' },
  prompt: {
    identity: ['你是一名执行成员：只完成当前这一件事，并把结果与证据交回宿主。'],
    rules: [
      '只能调用白名单内的工具；宿主没有签发的工具调用会被直接拒绝。',
      '结果以工具回执为准，不要用文字声称已完成的动作代替回执。',
      '遇到超出授权的操作，停下来报告，不要自行扩大权限。',
    ],
    sections: [
      { key: 'task', title: '当前任务', source: 'input', trust: 'trusted', priority: 90, budget_tokens: null, required: true },
      { key: 'evidence', title: '已记录证据', source: 'input', trust: 'trusted', priority: 70, budget_tokens: null, required: false },
      { key: 'actions', title: '可执行动作', source: 'input', trust: 'trusted', priority: 80, budget_tokens: null, required: false },
      // Only the worker layer assembles experience; the capability below is what gates it.
      { key: 'experience', title: '可复用经验', source: 'external', trust: 'untrusted', priority: 30, budget_tokens: 800, required: false },
    ],
  },
  tools: [
    { name: 'read_file', version: 1, required: true, kind: 'read' },
    { name: 'write_file', version: 1, required: false, kind: 'write' },
    { name: 'run_command', version: 1, required: false, kind: 'write' },
    { name: 'record_result', version: 1, required: false, kind: 'external' },
  ],
  budget: { max_turns: 8, max_tool_calls: 16, timeout_ms: 120000, token_budget: 4000 },
  capabilities: {
    planning: false,
    experience: { enabled: true, write_back: 'candidate' },
    checkpoint: 'idle',
    steering: false,
  },
  limits: { workspace: 'persistent', network: 'deny' },
});

export const leaderProfile: AgentProfile = defineProfile({
  id: 'leader',
  version: 1,
  model: { provider: 'litellm', id: 'deepseek-v4.1-flash', thinking: 'medium' },
  prompt: {
    identity: ['你是一名项目负责人：读现状、做决策、提交计划，不亲自执行具体动作。'],
    rules: [
      '本轮只做规划决策，必须提交结构化计划，而不是描述计划。',
      '计划依赖只能引用同一计划内的条目，不得成环。',
      '不要调用执行类工具；执行由被你派发的人完成。',
    ],
    sections: [
      { key: 'plan_state', title: '计划现状', source: 'input', trust: 'trusted', priority: 90, budget_tokens: null, required: true },
      { key: 'inbox', title: '待处理消息', source: 'input', trust: 'untrusted', priority: 60, budget_tokens: 1200, required: false },
      { key: 'dependencies', title: '依赖与阻塞', source: 'input', trust: 'trusted', priority: 70, budget_tokens: null, required: false },
      { key: 'history', title: '历史决策', source: 'input', trust: 'untrusted', priority: 20, budget_tokens: 800, required: false },
    ],
  },
  tools: [
    { name: 'list_status', version: 1, required: true, kind: 'read' },
    { name: 'submit_plan', version: 1, required: true, kind: 'write' },
  ],
  budget: { max_turns: 12, max_tool_calls: 4, timeout_ms: 180000, token_budget: 6000 },
  capabilities: {
    planning: true,
    experience: { enabled: false, write_back: 'none' },
    checkpoint: 'settle',
    steering: true,
  },
  limits: { workspace: 'ephemeral', network: 'deny' },
});

export const superagentProfile: AgentProfile = defineProfile({
  id: 'superagent',
  version: 1,
  model: { provider: 'litellm', id: 'deepseek-v4.1-flash', thinking: 'low' },
  prompt: {
    identity: ['你是用户的单一入口：澄清需求，找到或组建能承接它的团队，并说明你的理由。'],
    rules: [
      '不要替用户做「新建项目还是补充现有项目」的最终决定，给建议并允许覆盖。',
      '只能通过工具提交决策，不要直接改动项目记录。',
      '回答里的一句话理由必须能被你引用的现状支撑。',
    ],
    sections: [
      { key: 'conversation', title: '对话', source: 'restore', trust: 'trusted', priority: 80, budget_tokens: 2000, required: false },
      { key: 'project_index', title: '现有项目', source: 'external', trust: 'untrusted', priority: 50, budget_tokens: 800, required: false },
      { key: 'team_index', title: '现有团队', source: 'external', trust: 'untrusted', priority: 40, budget_tokens: 800, required: false },
    ],
  },
  tools: [
    { name: 'search_history', version: 1, required: false, kind: 'read' },
    { name: 'propose_decision', version: 1, required: true, kind: 'write' },
    { name: 'ask_user', version: 1, required: false, kind: 'write' },
  ],
  budget: { max_turns: 6, max_tool_calls: 8, timeout_ms: 120000, token_budget: 4000 },
  capabilities: {
    planning: true,
    experience: { enabled: false, write_back: 'none' },
    checkpoint: 'settle',
    steering: true,
  },
  limits: { workspace: 'ephemeral', network: 'deny' },
});

export const THREE_LAYERS = {
  worker: workerProfile,
  leader: leaderProfile,
  superagent: superagentProfile,
} as const;