import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { ContextManifest } from '@harness/contracts';
import { RuntimeGuardrail, computeWorkspaceSignature } from './runtime-guardrail.js';
import { buildRoleHost } from './role-host.js';
import { materializeMergeHandoverWorkspace } from './sdk.js';

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('v2.4 RuntimeGuardrail (wall-clock, 75% soft steer, stagnation loop sentinel)', () => {
  test('triggers single 75% soft steer before deliverable and hard abort at 100% wall clock', () => {
    let now = 1_000_000;
    const g = new RuntimeGuardrail({
      wallClockMs: 40 * 60_000,
      enableSoftWallClockSteer: true,
      enableLoopSentinel: true,
      now: () => now,
    });

    // At 50% (20m): no action
    now += 20 * 60_000;
    expect(g.checkClock()).toEqual({ action: 'none' });

    // At 75% (30m): single soft steer
    now += 10 * 60_000;
    const soft = g.checkClock();
    expect(soft).toMatchObject({ action: 'steer', code: 'wall_clock_soft_warning' });

    // At 85% (34m): soft steer must NOT repeat
    now += 4 * 60_000;
    expect(g.checkClock()).toEqual({ action: 'none' });

    // At 100% (40m): hard wall-clock abort
    now += 6 * 60_000;
    expect(g.checkClock()).toMatchObject({
      action: 'abort',
      code: 'wall_clock_budget_exhausted',
      limit: 'wall_clock',
      value: 40 * 60_000,
    });
  });

  test('suppresses 75% soft steer once deliverable is submitted', () => {
    let now = 5_000;
    const g = new RuntimeGuardrail({
      wallClockMs: 100_000,
      enableSoftWallClockSteer: true,
      enableLoopSentinel: true,
      now: () => now,
    });
    g.markDeliverableSubmitted();
    now += 80_000;
    expect(g.checkClock()).toEqual({ action: 'none' });
    now += 25_000;
    expect(g.checkClock()).toMatchObject({ action: 'abort', code: 'wall_clock_budget_exhausted' });
  });

  test('exact identical tool+args loop triggers steer at 3 and abort at 5, reset by progress', () => {
    let now = 10_000;
    const g = new RuntimeGuardrail({
      wallClockMs: 40 * 60_000,
      enableSoftWallClockSteer: false,
      enableLoopSentinel: true,
      now: () => now,
    });
    g.seedWorkspaceSignature('sig-0');

    expect(g.recordToolCall({ toolName: 'read', args: { path: 'a.md' } })).toEqual({ action: 'none' });
    expect(g.recordToolCall({ toolName: 'read', args: { path: 'a.md' } })).toEqual({ action: 'none' });
    expect(g.recordToolCall({ toolName: 'read', args: { path: 'a.md' } })).toMatchObject({
      action: 'steer',
      code: 'duplicate_tool_call_warning',
    });
    expect(g.recordToolCall({ toolName: 'read', args: { path: 'a.md' } })).toEqual({ action: 'none' });
    // Real progress (`write`) resets counter!
    expect(g.recordToolCall({ toolName: 'write', args: { path: 'b.md', content: 'ok' } })).toEqual({ action: 'none' });

    // Now repeat identical bash command without changing workspace signature 5 times -> abort on 5th
    for (let i = 1; i <= 5; i++) {
      const dec = g.recordToolCall({
        toolName: 'bash',
        args: { command: 'ls -la' },
        workspaceSignature: 'sig-0',
      });
      if (i === 3) expect(dec).toMatchObject({ action: 'steer', code: 'duplicate_tool_call_warning' });
      else if (i === 5) expect(dec).toMatchObject({ action: 'abort', code: 'stagnation_loop_detected', limit: 'stagnation_loop' });
      else expect(dec).toEqual({ action: 'none' });
    }
  });

  test('exploration stagnation triggers steer at >=12 calls & >=5m, then abort after >=8 more calls & >=3m; bash file change or new search resets', () => {
    let now = 100_000;
    const g = new RuntimeGuardrail({
      wallClockMs: 40 * 60_000,
      enableSoftWallClockSteer: false,
      enableLoopSentinel: true,
      now: () => now,
    });
    g.seedWorkspaceSignature('sig-initial');

    // 11 read calls over 6 minutes -> not yet 12 calls
    for (let i = 0; i < 11; i++) {
      now += 35_000;
      expect(g.recordToolCall({ toolName: 'read', args: { path: `f-${i}.md` } })).toEqual({ action: 'none' });
    }
    // 12th read call -> steer!
    now += 10_000;
    expect(g.recordToolCall({ toolName: 'grep', args: { pattern: 'foo' } })).toMatchObject({
      action: 'steer',
      code: 'stagnation_loop_warning',
    });

    // A brand new web search query resets stagnation!
    expect(g.recordToolCall({ toolName: 'anysearch', args: { query: 'new empirical data 2026' } })).toEqual({ action: 'none' });

    // Repeat same query + probes -> counts again; bash modifying workspace resets!
    for (let i = 0; i < 10; i++) {
      now += 40_000;
      expect(g.recordToolCall({ toolName: 'bash', args: { command: `cat file-${i}` }, workspaceSignature: 'sig-initial' })).toEqual({
        action: 'none',
      });
    }
    expect(g.recordToolCall({ toolName: 'bash', args: { command: 'echo ok > out.md' }, workspaceSignature: 'sig-mutated' })).toEqual({
      action: 'none',
    });

    // Now stall completely across 12 + 8 probes over 5m + 3m -> steer then abort!
    let steered = false;
    let aborted = false;
    for (let i = 0; i < 25; i++) {
      now += 30_000; // 30s per step
      const dec = g.recordToolCall({ toolName: 'find', args: { pattern: `*.md-${i}` } });
      if (dec.action === 'steer') steered = true;
      if (dec.action === 'abort') {
        aborted = true;
        expect(dec).toMatchObject({ code: 'stagnation_loop_detected', limit: 'stagnation_loop' });
        break;
      }
    }
    expect(steered).toBe(true);
    expect(aborted).toBe(true);
  });

  test('computeWorkspaceSignature detects file creation and edits cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'guardrail-sig-'));
    tempDirs.push(dir);
    const sig0 = await computeWorkspaceSignature(dir);
    await writeFile(join(dir, 'draft.md'), 'hello', 'utf8');
    const sig1 = await computeWorkspaceSignature(dir);
    expect(sig1).not.toBe(sig0);
    await writeFile(join(dir, 'draft.md'), 'hello world updated', 'utf8');
    const sig2 = await computeWorkspaceSignature(dir);
    expect(sig2).not.toBe(sig1);
  });
});

describe('v2.4 worker_merge_absorption role host, handover materialization & rank tier isolation', () => {
  const baseManifest = (overrides: Partial<ContextManifest> = {}): ContextManifest => ({
    schema_version: 1,
    id: 'cm-1',
    tenant_id: 't1',
    project_id: 'p1',
    workitem: { id: '__merge__:g1', title: '合岗交接', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false, meta: {} },
    authority_epoch: '1',
    attempt_id: 'att-1',
    attempt_epoch: 1,
    leader_epoch: 1,
    plan_digest: 'pd-1',
    work_revision: 1,
    memory_ref: null,
    pi_version: '1.4.0',
    extension_versions: { controlled_tools: '1' },
    binding_id: 'b-1',
    binding_generation: 1,
    member_id: 'm-target',
    role: 'member',
    role_intent: 'worker_merge_absorption',
    workspace_mode: 'sandbox_v1',
    model: { provider: 'openai', id: 'gpt-5' },
    tools: [],
    action_slots: [],
    policy_version: 1,
    global_epoch: 1,
    project_epoch: 1,
    mailbox_inputs: [],
    reconciled_effects_highwater: '0',
    ...overrides,
  });

  test('worker_merge_absorption grants only read-only file tools + personal knowledge tools (no write/edit/bash/web)', () => {
    const host = buildRoleHost(
      baseManifest({
        persona_snapshot: {
          display_name: '主干专才',
          bio: '核心专才',
          is_blank_slate: false,
          specialty_tags: ['macro'],
          bounded_memory: '',
          skills_catalog: [],
          runner_config: {},
        },
        project_context: {
          merge_handover: {
            group_id: 'g1',
            target_member_id: 'm-target',
            role_expectation: '整合两位宏观研究同事的指标框架，形成统一的跨行业研究主干。',
            sources: [
              {
                member_id: 'm-src1',
                display_name: '林雾',
                rank_tier: 1,
                bio: '宏观指标分析',
                specialty_tags: ['macro'],
                skills_count: 2,
                notes_count: 1,
              },
            ],
          },
        },
      }),
    );

    expect(host.role).toBe('worker_merge_absorption');
    expect(host.tools).toEqual(
      expect.arrayContaining(['read', 'ls', 'find', 'grep', 'skill_view', 'skill_manage', 'notes_search', 'note_manage', 'memory_manage', 'update_persona_summary']),
    );
    expect(host.tools).not.toContain('write');
    expect(host.tools).not.toContain('edit');
    expect(host.tools).not.toContain('bash');
    expect(host.tools).not.toContain('anysearch');
    expect(host.tools).not.toContain('deep_read');
    expect(host.systemPrompt).toContain('【严禁自创铁律】');
    expect(host.systemPrompt).toContain('严禁脱离自己与交接目录');
    expect(host.systemPrompt).toContain('handover/LEADER_EXPECTATION.md');
    expect(host.budget.wallClockMs).toBe(10 * 60_000);
  });

  test('leader_decision prompt renders rank tier (段) only and never exposes sublevels (级)', () => {
    const host = buildRoleHost(
      baseManifest({
        role: 'leader',
        role_intent: 'leader_decision',
        workitem: { id: '__leader_plan__', title: '统筹规划', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false, meta: {} },
        project_context: {
          team_personas: [
            {
              member_id: 'm-1',
              display_name: '沈策',
              role: 'member',
              roster_tier: 'core',
              rank_tier: 2,
              bio: '跨行业深度分析主干',
              specialty_tags: ['analysis'],
              skills: [{ slug: 'framework-1', name: '框架一', description: '核心分析框架', category: 'research' }],
              is_blank_slate: false,
            },
          ],
        },
      }),
    );
    expect(host.systemPrompt).toContain('[core 常驻专才 · 2段]');
    expect(host.systemPrompt).not.toMatch(/2-1|2-2|2-3|rank_level|rank_sublevel/);
  });

  test('materializeMergeHandoverWorkspace writes full handover tree and blocks path traversal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'handover-mat-'));
    tempDirs.push(dir);
    await materializeMergeHandoverWorkspace(dir, {
      group_id: 'grp-123',
      team_id: 'team-1',
      project_id: 'proj-1',
      target_member_id: 'm-target',
      target_display_name: '主干专才',
      role_expectation: '统一承担金融与宏观研究',
      sources: [
        {
          member_id: 'm-src-abcdef01',
          display_name: '陈默',
          rank_tier: 1,
          rank_tier_label: '1段',
          bio: '长期追踪利率与汇率周期',
          specialty_tags: ['rates', 'fx'],
          recent_projects: [{ project_id: 'p0', workitem_title: '利率专题', role_expectation: '产出实证框架' }],
          skills: [
            {
              slug: 'macro-rates',
              name: '宏观利率研究',
              description: '利率周期分析方法',
              category: 'finance',
              tags: ['rates'],
              skill_md: '# 宏观利率研究\n完整正文内容',
              supporting_files: {
                'references/curve.md': '收益率曲线分析参考',
                '../escape.txt': 'MUST NOT BE WRITTEN',
              },
            },
          ],
          notes: [
            {
              id: 'note-001',
              topic: '央行口径避坑',
              content: '区分 MLF 与 LPR 调整窗口',
              tags: ['pboc'],
              hit_count: 3,
              verified_project_ids: ['p0'],
            },
          ],
        },
      ],
    });

    const exp = await readFile(join(dir, 'handover', 'LEADER_EXPECTATION.md'), 'utf8');
    expect(exp).toContain('统一承担金融与宏观研究');
    const profile = await readFile(join(dir, 'handover', 'sources', '陈默__m-src-ab', 'PROFILE.md'), 'utf8');
    expect(profile).toContain('1段');
    expect(profile).toContain('长期追踪利率与汇率周期');
    const skillMd = await readFile(join(dir, 'handover', 'sources', '陈默__m-src-ab', 'skills', 'macro-rates', 'SKILL.md'), 'utf8');
    expect(skillMd).toContain('完整正文内容');
    const refMd = await readFile(
      join(dir, 'handover', 'sources', '陈默__m-src-ab', 'skills', 'macro-rates', 'references', 'curve.md'),
      'utf8',
    );
    expect(refMd).toContain('收益率曲线分析参考');
    const noteMd = await readFile(join(dir, 'handover', 'sources', '陈默__m-src-ab', 'notes', 'note-001.md'), 'utf8');
    expect(noteMd).toContain('区分 MLF 与 LPR 调整窗口');
    // Traversal file must NOT exist
    await expect(readFile(join(dir, 'handover', 'sources', '陈默__m-src-ab', 'skills', 'escape.txt'), 'utf8')).rejects.toThrow();
    // v2.5 subtraction & main-trunk-first guidance
    expect(exp).toContain('无全盘继承义务');
    expect(exp).toContain('主干优先');
  });

  test('v2.5 leader_decision renders folded reserve specialist index separately from core cards', () => {
    const host = buildRoleHost(
      baseManifest({
        role: 'leader',
        role_intent: 'leader_decision',
        workitem: { id: '__leader_plan__', title: '统筹规划', revision: 1, state: 'ready', dependencies: [], evidence: [], accepted: false, meta: {} },
        project_context: {
          team_personas: [
            {
              member_id: 'm-core',
              display_name: '沈策',
              role: 'member',
              roster_tier: 'core',
              rank_tier: 2,
              bio: '跨行业深度分析主干',
              specialty_tags: ['analysis'],
              skills: [{ slug: 'framework-1', name: '框架一', description: '核心分析框架', category: 'research' }],
              is_blank_slate: false,
            },
            {
              member_id: 'm-res',
              display_name: '林泉',
              role: 'member',
              roster_tier: 'reserve',
              rank_tier: 1,
              bio: '水利水电流域径流建模',
              specialty_tags: ['hydrology', 'dam'],
              skills: [{ slug: 'hydro-1', name: '水文', description: '流域水文', category: 'science' }],
              is_blank_slate: false,
            },
          ],
        },
      }),
    );
    expect(host.systemPrompt).toContain('`m-core` 沈策 [core 常驻专才 · 2段]');
    expect(host.systemPrompt).toContain('【储备池专才索引（1 人');
    expect(host.systemPrompt).toContain('`m-res` 林泉(1段):hydrology/dam');
  });

  test('v2.5 stagnation_loop_warning warns against /tmp writes and points to workspace/.sources/data', () => {
    let t = 1_000_000;
    const g = new RuntimeGuardrail({
      wallClockMs: 0,
      probeSteerCalls: 3,
      probeSteerWindowMs: 1000,
      now: () => t,
    });
    g.seedWorkspaceSignature('sig-0');
    expect(g.recordToolCall({ toolName: 'bash', args: { command: 'curl -s https://example.com > /tmp/a.json' }, workspaceSignature: 'sig-0' }).action).toBe('none');
    t += 500;
    expect(g.recordToolCall({ toolName: 'bash', args: { command: 'curl -s https://example.com > /tmp/b.json' }, workspaceSignature: 'sig-0' }).action).toBe('none');
    t += 1000;
    const d = g.recordToolCall({ toolName: 'bash', args: { command: 'curl -s https://example.com > /tmp/c.json' }, workspaceSignature: 'sig-0' });
    expect(d.action).toBe('steer');
    if (d.action === 'steer') {
      expect(d.code).toBe('stagnation_loop_warning');
      expect(d.message).toContain('/tmp');
      expect(d.message).toContain('.sources/data/');
    }
  });
});
