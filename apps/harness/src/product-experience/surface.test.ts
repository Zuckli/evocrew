import { createHash } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { inheritMemberPersonaOnForkTx, PersonaStore } from '@harness/db';
import { beginTransfer, completeTransfer, createAssetIntent, verifyTransfer } from '../../../../packages/db/src/assets.js';
import { buildHarnessApp } from '../app.js';
import { createHarnessFixture } from '../testing.js';

const audit = { tenant: 'tenant', actor: 'user', correlation: 'product-experience-test' };
const headers = { authorization: 'Bearer internal' };
const sha = (bytes: Uint8Array | string): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const parse = (res: { body: string }) => JSON.parse(res.body) as Record<string, unknown>;

let f: Awaited<ReturnType<typeof createHarnessFixture>>;
let app: ReturnType<typeof buildHarnessApp>;
let parentMemberId = '';
let forkedMemberId = '';

beforeAll(async () => {
  f = await createHarnessFixture();
  parentMemberId = f.team.memberId;
  app = buildHarnessApp(f.service, { internal: { kind: 'api', tenant: audit.tenant, id: 'api' } });
  const personas = new PersonaStore(f.db);

  // Graduate parentMemberId from blank-slate to specialist via a Hermes SKILL.md
  await personas.updateProfile(audit, parentMemberId, {
    display_name: '苏砚 · 事实核查专家',
    bio: '擅长一手权威来源交叉核验与时间线对齐',
    specialty_tags: ['事实核查', '调研'],
  });
  await personas.manageSkill(
    audit,
    parentMemberId,
    {
      action: 'create',
      slug: 'source-fact-check',
      name: '权威信源交叉核查',
      description: '对冲突数据进行双源交叉审计',
      category: 'research',
      content: '# 权威信源交叉核查\n\n1. 提取原始披露\n2. 对比口径差异',
    },
    { projectId: f.projectId, workitemId: 'wi-wave1' },
  );

  // Fork a child specialist branch through the real member hire surface to exercise lineage tree
  forkedMemberId = 'member-fork-branch-01';
  const hireRes = await app.inject({
    method: 'POST',
    url: `/internal/teams/${encodeURIComponent(f.team.teamId)}/members`,
    headers,
    payload: {
      actor: { tenant: audit.tenant, id: audit.actor },
      idempotency_key: 'idem-fork-01',
      member_id: forkedMemberId,
      parent_member_id: parentMemberId,
      projects: '*',
    },
  });
  expect(hireRes.statusCode, hireRes.body).toBe(201);
  await f.db.transaction(c => inheritMemberPersonaOnForkTx(c, audit, parentMemberId, forkedMemberId));

  // Revise a 2-wave DAG plan on f.projectId and simulate worker reassignment + deliverable
  await f.plan([
    {
      id: 'wi-wave1',
      title: '搜集一手政策原文',
      revision: 1,
      state: 'ready',
      dependencies: [],
      actions: [],
      evidence: [],
      accepted: false,
    },
    {
      id: 'wi-wave2',
      title: '交叉审计并输出最终报告',
      revision: 1,
      state: 'proposed',
      dependencies: ['wi-wave1'],
      actions: [],
      evidence: [],
      accepted: false,
    },
  ]);

  // Record two bindings on wi-wave1 to exercise worker reassignment timeline (parentMemberId -> forkedMemberId)
  await f.db.query(
    `INSERT INTO bindings(tenant_id, id, project_id, workitem_id, work_revision, member_id, role, generation, state, actor_id, correlation_id)
     VALUES ($1, 'bind-gen-1', $2, 'wi-wave1', 1, $3, 'member', 1, 'released', 'user', 'corr-1'),
            ($1, 'bind-gen-2', $2, 'wi-wave1', 1, $4, 'member', 2, 'active', 'user', 'corr-2')`,
    [audit.tenant, f.projectId, parentMemberId, forkedMemberId],
  );

  // Upload one verified Markdown deliverable
  const mdBytes = Buffer.from('# 政策核查简报\n\n| 指标 | 数值 |\n|---|---|\n| 样本数 | 42 |\n', 'utf8');
  await createAssetIntent(f.db, audit, {
    id: 'intent-report-md',
    projectId: f.projectId,
    workitemId: 'wi-wave1',
    name: 'fact_check_report.md',
    declaredBytes: mdBytes.byteLength,
    declaredSha256: sha(mdBytes),
    assetId: 'asset-report-md',
    contentType: 'text/markdown',
  });
  const tr = await beginTransfer(f.db, audit, { intentId: 'intent-report-md', supersedes: null });
  const key = String((tr.object_ref as { key: string }).key);
  await completeTransfer(f.db, audit, {
    transferId: String(tr.id),
    byteLength: mdBytes.byteLength,
    sha256: sha(mdBytes),
    objectVersion: sha(mdBytes),
  });
  await f.service.objects.put(key, mdBytes);
  await verifyTransfer(
    f.db,
    { measure: async () => ({ digest: sha(mdBytes), byte_length: mdBytes.byteLength }) },
    audit,
    String(tr.id),
  );
});

afterAll(async () => {
  await app.close();
  await f.close();
});

test('UX-1 teams directory surfaces non-blank specialists, lineage and verified team deliverables', async () => {
  const res = await app.inject({ method: 'GET', url: '/internal/teams/directory', headers });
  expect(res.statusCode, res.body).toBe(200);
  const data = parse(res);
  const specialists = data.specialists as Record<string, unknown>[];
  expect(specialists.map(s => s.member_id)).toEqual(expect.arrayContaining([parentMemberId, forkedMemberId]));
  const forkEntry = specialists.find(s => s.member_id === forkedMemberId)!;
  expect(forkEntry.parent_member_id).toBe(parentMemberId);
  expect(forkEntry.occupied).toBe(true);
});

test('UX-2 worker profile returns parent/children lineage tree, skills and deliverables portfolio', async () => {
  const parentRes = await app.inject({
    method: 'GET',
    url: `/internal/members/${encodeURIComponent(parentMemberId)}/profile`,
    headers,
  });
  expect(parentRes.statusCode, parentRes.body).toBe(200);
  const parentProfile = parse(parentRes);
  const lineage = parentProfile.lineage as { parent: unknown; children: { member_id: string }[] };
  expect(lineage.parent).toBeNull();
  expect(lineage.children.map(c => c.member_id)).toContain(forkedMemberId);

  const childRes = await app.inject({
    method: 'GET',
    url: `/internal/members/${encodeURIComponent(forkedMemberId)}/profile`,
    headers,
  });
  expect(childRes.statusCode).toBe(200);
  const childLineage = parse(childRes).lineage as { parent: { member_id: string } | null };
  expect(childLineage.parent?.member_id).toBe(parentMemberId);
});

test('UX-3 workitems board & activities expose current owner, 2-wave DAG topology and reassignment handoff', async () => {
  const boardRes = await app.inject({
    method: 'GET',
    url: `/internal/projects/${encodeURIComponent(f.projectId)}/workitems-board`,
    headers,
  });
  expect(boardRes.statusCode, boardRes.body).toBe(200);
  const board = parse(boardRes);
  const waves = board.waves as { wave: number; workitem_ids: string[] }[];
  expect(waves).toHaveLength(2);
  expect(waves[0]?.workitem_ids).toEqual(['wi-wave1']);
  expect(waves[1]?.workitem_ids).toEqual(['wi-wave2']);

  const items = board.workitems as { workitem_id: string; owner: { member_id: string } | null; owners_history: unknown[] }[];
  const w1 = items.find(w => w.workitem_id === 'wi-wave1')!;
  expect(w1.owner?.member_id).toBe(forkedMemberId);
  expect(w1.owners_history).toHaveLength(2);

  const actRes = await app.inject({
    method: 'GET',
    url: `/internal/projects/${encodeURIComponent(f.projectId)}/workitems/wi-wave1/activities`,
    headers,
  });
  expect(actRes.statusCode, actRes.body).toBe(200);
  const acts = parse(actRes).items as { kind: string; from_member_id: string | null; to_member_id: string | null }[];
  const handoff = acts.find(a => a.kind === 'worker_reassigned');
  expect(handoff).toBeDefined();
  expect(handoff?.from_member_id).toBe(parentMemberId);
  expect(handoff?.to_member_id).toBe(forkedMemberId);
});

test('UX-4 deliverables hub groups verified artifacts and serves inline UTF-8 preview', async () => {
  const hubRes = await app.inject({
    method: 'GET',
    url: `/internal/projects/${encodeURIComponent(f.projectId)}/deliverables`,
    headers,
  });
  expect(hubRes.statusCode, hubRes.body).toBe(200);
  const hub = parse(hubRes);
  expect((hub.summary as { deliverable_count: number }).deliverable_count).toBe(1);
  expect((hub.summary as { primary_deliverable_count: number }).primary_deliverable_count).toBe(1);

  const previewRes = await app.inject({
    method: 'GET',
    url: `/internal/projects/${encodeURIComponent(f.projectId)}/assets/asset-report-md/preview`,
    headers,
  });
  expect(previewRes.statusCode, previewRes.body).toBe(200);
  const preview = parse(previewRes);
  expect(preview.previewable).toBe(true);
  expect(String(preview.text)).toContain('# 政策核查简报');
});

test('UX-5 deliverables hub separates primary reports from .py/.txt/.json supporting files and agent-sessions enriches Leader/Worker context', async () => {
  // Upload an intermediate Python self-check script on wi-wave1
  const pyBytes = Buffer.from('print("check ok")\n', 'utf8');
  await createAssetIntent(f.db, audit, {
    id: 'deliv-check-py',
    projectId: f.projectId,
    workitemId: 'wi-wave1',
    name: 't1_check.py',
    declaredBytes: pyBytes.byteLength,
    declaredSha256: sha(pyBytes),
    assetId: 'asset-check-py',
    contentType: 'text/x-python',
  });
  const pyTr = await beginTransfer(f.db, audit, { intentId: 'deliv-check-py', supersedes: null });
  const pyKey = String((pyTr.object_ref as { key: string }).key);
  await completeTransfer(f.db, audit, {
    transferId: String(pyTr.id),
    byteLength: pyBytes.byteLength,
    sha256: sha(pyBytes),
    objectVersion: sha(pyBytes),
  });
  await f.service.objects.put(pyKey, pyBytes);
  await verifyTransfer(
    f.db,
    { measure: async () => ({ digest: sha(pyBytes), byte_length: pyBytes.byteLength }) },
    audit,
    String(pyTr.id),
  );

  const hubRes = await app.inject({
    method: 'GET',
    url: `/internal/projects/${encodeURIComponent(f.projectId)}/deliverables`,
    headers,
  });
  expect(hubRes.statusCode).toBe(200);
  const hub = parse(hubRes);
  const sum = hub.summary as {
    deliverable_count: number;
    primary_deliverable_count: number;
    supporting_artifact_count: number;
  };
  expect(sum.deliverable_count).toBe(2);
  expect(sum.primary_deliverable_count).toBe(1);
  expect(sum.supporting_artifact_count).toBe(1);

  // Seed 2 Leader attempts (initial plan + failure recovery) and 1 reworked Worker attempt to verify semantic context
  await f.db.query(
    `INSERT INTO bindings(tenant_id, id, project_id, workitem_id, work_revision, member_id, role, generation, state, actor_id, correlation_id)
     VALUES ($1, 'bind-leader-ux', $2, '__leader_plan__', 1, $3, 'leader', 1, 'released', 'user', 'corr-l1')`,
    [audit.tenant, f.projectId, f.team.leaderId],
  );
  await f.db.query(
    `INSERT INTO context_manifests(tenant_id, id, digest, data, actor_id, correlation_id)
     VALUES
      ($1, 'cm-l-init', 'sha256:l1', '{"role_intent":"leader_decision","mailbox_inputs":[{"id":"m1","seq":"1","text":"{\\"kind\\":\\"CreateProject\\"}"}]}'::jsonb, 'user', 'corr-cm-1'),
      ($1, 'cm-l-fail', 'sha256:l2', '{"role_intent":"leader_decision","mailbox_inputs":[{"id":"m2","seq":"2","text":"{\\"kind\\":\\"WorkerFailureReported\\",\\"workitem_title\\":\\"搜集一手政策原文\\"}"}]}'::jsonb, 'user', 'corr-cm-2'),
      ($1, 'cm-w-rework', 'sha256:w1', '{"role_intent":"workitem_execution"}'::jsonb, 'user', 'corr-cm-3')`,
    [audit.tenant],
  );
  await f.db.query(
    `INSERT INTO attempts(tenant_id, id, binding_id, binding_generation, epoch, authority_epoch, assigned_by_leader_epoch, phase, writable, context_manifest_ref, actor_id, correlation_id, created_at)
     VALUES
      ($1, 'att-l-init', 'bind-leader-ux', 1, 1, '1', 1, 'succeeded', false, 'cm-l-init', 'user', 'corr-a-1', now() - interval '10 minutes'),
      ($1, 'att-l-fail', 'bind-leader-ux', 1, 2, '2', 2, 'succeeded', false, 'cm-l-fail', 'user', 'corr-a-2', now() - interval '5 minutes'),
      ($1, 'att-w-rework', 'bind-gen-1', 1, 1, '1', 1, 'succeeded', false, 'cm-w-rework', 'user', 'corr-a-3', now() - interval '8 minutes')`,
    [audit.tenant],
  );
  await f.db.query(
    `INSERT INTO project_events(tenant_id, project_id, kind, data, actor_id, correlation_id)
     VALUES ($1, $2, 'leader_review', '{"attempt_id":"att-w-rework","work_item_id":"wi-wave1","decision":"rework","reason":"缺少官方文号对照"}'::jsonb, 'leader', 'corr-rev')`,
    [audit.tenant, f.projectId],
  );

  const sessRes = await app.inject({
    method: 'GET',
    url: `/internal/projects/${encodeURIComponent(f.projectId)}/agent-sessions`,
    headers,
  });
  expect(sessRes.statusCode, sessRes.body).toBe(200);
  const sessions = (parse(sessRes).items ?? []) as {
    attempt_id: string;
    workitem_title: string;
    session_context: {
      category_label: string;
      display_title: string;
      trigger_reason: string;
      business_status: string;
      workitem_deliverables: { name: string; artifact_tier: string }[];
    };
  }[];

  const initLeader = sessions.find(s => s.attempt_id === 'att-l-init')!;
  const failLeader = sessions.find(s => s.attempt_id === 'att-l-fail')!;
  expect(initLeader.session_context.category_label).toBe('立项规划');
  expect(failLeader.session_context.category_label).toBe('故障恢复');
  expect(failLeader.session_context.display_title).toContain('搜集一手政策原文');

  const reworkedWorker = sessions.find(s => s.attempt_id === 'att-w-rework')!;
  expect(reworkedWorker.session_context.business_status).toBe('rework_requested');
  expect(reworkedWorker.session_context.workitem_deliverables[0]?.name).toBe('fact_check_report.md');
  expect(reworkedWorker.session_context.workitem_deliverables[0]?.artifact_tier).toBe('primary');
});

test('UX-6 teams directory exposes bounded Team Playbook & dream ledger while hiding retired ephemeral forks from active gallery', async () => {
  const personas = new PersonaStore(f.db);
  await personas.manageTeamPlaybook(audit, f.team.teamId, {
    playbookOps: [{ action: 'add', content: '多模块合流前统一遵守项目活契约与自检脚本。' }],
    assetOps: [{ action: 'write_file', file_path: 'templates/check.sh', file_content: '#!/bin/sh\nexit 0\n' }],
    projectId: f.projectId,
  });

  // Release forkedMemberId's active binding and consolidate it into parentMemberId
  await f.db.query("UPDATE bindings SET state='released', revision=revision+1 WHERE tenant_id=$1 AND member_id=$2", [audit.tenant, forkedMemberId]);
  const cons = await personas.consolidateForkMember(audit, {
    teamId: f.team.teamId,
    forkMemberId: forkedMemberId,
    decision: 'merge_and_retire',
    reason: '合并并行分支经验后退役临时分身',
    projectId: f.projectId,
  });
  expect(cons.ok).toBe(true);

  const dirRes = await app.inject({
    method: 'GET',
    url: '/internal/teams/directory',
    headers,
  });
  expect(dirRes.statusCode).toBe(200);
  const dir = parse(dirRes);
  const teamCard = ((dir.teams ?? []) as Record<string, unknown>[])[0]!;
  expect(teamCard.retired_fork_count).toBe(1);
  expect((teamCard.team_playbook as { playbook_md: string }).playbook_md).toContain('多模块合流前统一遵守项目活契约');
  expect(((teamCard.recent_dreams ?? []) as unknown[]).length).toBeGreaterThanOrEqual(2);

  // Retired fork is hidden from active specialists gallery, while parent profile lineage still preserves it with lifecycle='retired'
  const activeSpecIds = ((dir.specialists ?? []) as { member_id: string }[]).map(s => s.member_id);
  expect(activeSpecIds).toContain(parentMemberId);
  expect(activeSpecIds).not.toContain(forkedMemberId);

  const parentProfRes = await app.inject({
    method: 'GET',
    url: `/internal/members/${encodeURIComponent(parentMemberId)}/profile`,
    headers,
  });
  expect(parentProfRes.statusCode).toBe(200);
  const parentProf = parse(parentProfRes);
  const children = ((parentProf.lineage as { children: { member_id: string; lifecycle: string }[] }).children);
  expect(children.find(c => c.member_id === forkedMemberId)?.lifecycle).toBe('retired');
});
