import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { AgentSession, AgentSessionEvent, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { ProjectWorkspaceVfs } from '@harness/adapters';
import { createHarnessFixture } from '../../harness/src/testing.js';
import { buildHarnessApp } from '../../harness/src/app.js';
import { HttpHarnessClient } from '../../api/src/client.js';
import { PiSdkAdapter, type SessionFactory } from './sdk.js';
import { PiWorker } from './worker.js';

let f: Awaited<ReturnType<typeof createHarnessFixture>>;
let app: ReturnType<typeof buildHarnessApp>;
let workerClient: HttpHarnessClient;
let apiClient: HttpHarnessClient;
let vfsRoot: string;
let vfs: ProjectWorkspaceVfs;

beforeEach(async () => {
  vfsRoot = await mkdtemp(join(tmpdir(), 'harness-phase2-'));
  process.env.VFS_ROOT = vfsRoot;
  vfs = new ProjectWorkspaceVfs(vfsRoot);
  f = await createHarnessFixture();
  app = buildHarnessApp(f.service, {
    worker: { kind: 'worker', tenant: f.actor.tenant, id: 'worker' },
    api: { kind: 'api', tenant: f.actor.tenant, id: 'api' },
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  workerClient = new HttpHarnessClient(url, 'worker');
  apiClient = new HttpHarnessClient(url, 'api');
});

afterEach(async () => {
  delete process.env.VFS_ROOT;
  await app.close();
  await f.close();
  if (vfsRoot) await rm(vfsRoot, { recursive: true, force: true });
});

test('Sandbox Worker mounts CoW layer, executes Hermes skill_manage & submit_deliverable over lease fence, and streams delta events', async () => {
  const sandboxProjectId = 'sandbox-proj';
  await f.command(
    {
      kind: 'CreateProject',
      payload: {
        user_choice: 'new',
        team_id: f.team.teamId,
        name: 'Sandbox Analytics',
        description: 'Analyze input CSV and distill reusable skill.',
        workspace_mode: 'sandbox_v1',
      },
    },
    sandboxProjectId,
  );
  await f.service.setPolicy(f.actor, sandboxProjectId, 'full_access', 0, 'sandbox-policy');
  await vfs.materializeProjectInputs({
    tenantId: f.actor.tenant,
    projectId: sandboxProjectId,
    projectName: 'Sandbox Analytics',
    description: 'Analyze input CSV and distill reusable skill.',
    attachments: [{ name: 'metrics.csv', bytes: Buffer.from('day,val\n1,42\n') }],
  });

  await f.command(
    {
      kind: 'RevisePlan',
      payload: {
        workitems: [
          {
            id: 'wi-1',
            title: '分析指标并输出报告',
            revision: 1,
            state: 'ready',
            dependencies: [],
            evidence: [],
            accepted: false,
            meta: {
              description: '读取 inputs/metrics.csv，写出 report.md 并提炼分析技能。',
              acceptance_criteria: ['产出 report.md'],
            },
          },
        ],
      },
    },
    sandboxProjectId,
  );

  const lane = await f.service.claimLeader(f.a, sandboxProjectId, 'leader-pod', 120000);
  await f.service.assign(f.a, sandboxProjectId, {
    member_id: f.team.memberId,
    workitem_id: 'wi-1',
    work_revision: 1,
    holder: 'leader-pod',
    leader_epoch: Number(lane.epoch),
    request_id: 'req-wi-1',
  });

  const model = { provider: 'fixture', id: 'fixture-model' };
  const runtime = { getModel: () => model } as unknown as ModelRuntime;

  const factory: SessionFactory = async options => {
    // Verify sandbox + Hermes tools are unlocked for sandbox_v1 manifest
    expect(options.tools).toEqual(
      expect.arrayContaining(['read', 'write', 'edit', 'bash', 'skills_list', 'skill_view', 'skill_manage', 'memory_manage', 'submit_deliverable']),
    );
    const loadedExts = options.resourceLoader?.getExtensions().extensions ?? [];
    const hermesExt = loadedExts.find(e => e.path === '<inline:hermes_persona>');
    expect(hermesExt).toBeDefined();
    let listener: (ev: AgentSessionEvent) => void = () => {};
    const fake = {
      model,
      isIdle: true,
      subscribe(cb: (ev: AgentSessionEvent) => void) {
        listener = cb;
        return () => {};
      },
      async bindExtensions() {},
      async prompt() {
        listener({ type: 'turn_start' } as AgentSessionEvent);
        listener({
          type: 'message_update',
          message: { role: 'assistant', content: [] },
          assistantMessageEvent: { type: 'text_delta', delta: '正在读取 inputs/metrics.csv ' },
        } as unknown as AgentSessionEvent);
        listener({
          type: 'message_update',
          message: { role: 'assistant', content: [] },
          assistantMessageEvent: { type: 'text_delta', delta: '并生成分析报告…' },
        } as unknown as AgentSessionEvent);
        listener({ type: 'bash_execution_update', id: 'bash-1', delta: 'day,val\n1,42\n' } as AgentSessionEvent);

        // Write deliverable inside mounted CoW workspace
        await writeFile(join(options.cwd!, 'report.md'), '# Report\nVal = 42\n', 'utf8');
        const submitTool = options.customTools?.find(t => t.name === 'submit_deliverable')!;
        await submitTool.execute('call-sub', { files: ['report.md'], summary: 'Generated report.md' } as never, undefined, undefined, {} as never);

        // Invoke Hermes skill_manage tool to distill skill into DB!
        const skillManage = hermesExt!.tools.get('skill_manage')!;
        await skillManage.definition.execute(
          'call-skill',
          {
            action: 'create',
            name: 'CSV Metric Analyzer',
            slug: 'csv-metric-analyzer',
            description: 'Parse metric CSV files and validate daily totals.',
            category: 'analytics',
            tags: ['csv', 'metrics'],
            content: '# CSV Metric Analyzer\n\n## Steps\n1. Validate header columns.\n2. Output summary.',
          } as never,
          undefined,
          undefined,
          {} as never,
        );

        listener({ type: 'agent_settled', aborted: false });
      },
      async abort() {},
      async waitForIdle() {},
      dispose() {},
    };
    return { session: fake as unknown as AgentSession };
  };

  const engine = new PiSdkAdapter(join(vfsRoot, 'pi-ws'), async () => runtime, factory, 120000, undefined, vfs);
  const runResult = await new PiWorker(workerClient, engine, 'worker').runOnce();
  expect(runResult?.phase).toBe('succeeded');

  // Verify persona graduated from blank_slate -> specialist with skill in DB!
  const persona = await apiClient.request<{ is_blank_slate: boolean; skills: { slug: string }[] }>(
    'GET',
    `/internal/members/${f.team.memberId}/persona`,
  );
  expect(persona.is_blank_slate).toBe(false);
  expect(persona.skills.map(s => s.slug)).toContain('csv-metric-analyzer');

  // Verify live session listing & SSE frames contain coalesced text_delta, bash output_delta, skill.managed, and deliverable.submitted!
  const sessions = await apiClient.request<{ items: { attempt_id: string; persona: { display_name: string } }[] }>(
    'GET',
    `/internal/projects/${sandboxProjectId}/agent-sessions`,
  );
  expect(sessions.items).toHaveLength(1);

  const sseRes = await apiClient.raw('GET', `/internal/projects/${sandboxProjectId}/agent-sessions/stream?once=1`);
  const sseText = sseRes.body.toString('utf8');
  expect(sseText).toContain('event: assistant.text_delta');
  expect(sseText).toContain('正在读取 inputs/metrics.csv 并生成分析报告…');
  expect(sseText).toContain('event: tool.output_delta');
  expect(sseText).toContain('event: deliverable.submitted');
  expect(sseText).toContain('event: skill.managed');
});
