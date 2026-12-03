import { expect, test } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Type } from 'typebox';
import {
  agentIdentity,
  AgentIdentityError,
  DEFAULT_EXTENSION_REGISTRY,
  ExtensionRegistry,
  ExtensionRegistryError,
  RoleResourceLoaderError,
  roleResourceLoader,
  type RoleExtensionSpec,
} from '../src/index.js';

const SCRATCH = resolve('.data/role-extensions-test');

function workerSpec(overrides: Partial<RoleExtensionSpec> = {}): RoleExtensionSpec {
  return {
    name: 'worker-policy',
    version: '1',
    roles: ['workitem_execution'],
    build: identity => pi => {
      pi.registerTool({
        name: 'identity_probe',
        label: 'identity probe',
        description: 'echo the routed identity',
        parameters: Type.Object({}, { additionalProperties: false }),
        execute: async () => ({ content: [{ type: 'text', text: identity.instance_id }], details: {} }),
      });
    },
    ...overrides,
  };
}

test('identity derives the agent class and validates its inputs', () => {
  const identity = agentIdentity({ role: 'workitem_execution', instance_id: 'member-1' });
  expect(identity).toMatchObject({ role: 'workitem_execution', agent_class: 'worker', tenant: null, fence: null });
  expect(agentIdentity({ role: 'direct_execution', instance_id: 'leader-1' }).agent_class).toBe('leader');
  expect(agentIdentity({ role: 'pm', instance_id: 'conversation-1' }).agent_class).toBe('pm');
  expect(() => agentIdentity({ role: 'worker' as never, instance_id: 'x' })).toThrow(AgentIdentityError);
  expect(() => agentIdentity({ role: 'workitem_execution', instance_id: '  ' })).toThrow('instance_id_required');
  expect(() =>
    agentIdentity({
      role: 'workitem_execution',
      instance_id: 'member-1',
      fence: { binding_id: 'binding-1', binding_generation: 0, leader_epoch: '1', attempt_epoch: '1' },
    }),
  ).toThrow('fence_generation_invalid');
});

test('registry selects by role and by instance without widening either', () => {
  const registry = new ExtensionRegistry([
    workerSpec(),
    workerSpec({ name: 'worker-only-m1', applies: identity => identity.instance_id === 'm1' }),
    workerSpec({ name: 'leader-plan-guard', roles: ['leader_decision'], build: () => () => {} }),
  ]);
  const worker = agentIdentity({ role: 'workitem_execution', instance_id: 'm1' });
  const otherWorker = agentIdentity({ role: 'workitem_execution', instance_id: 'm2' });
  const leader = agentIdentity({ role: 'leader_decision', instance_id: 'leader-1' });

  expect(registry.versions(worker).map(entry => entry.name)).toEqual(['worker-policy', 'worker-only-m1']);
  expect(registry.versions(otherWorker).map(entry => entry.name)).toEqual(['worker-policy']);
  expect(registry.versions(leader).map(entry => entry.name)).toEqual(['leader-plan-guard']);
  expect(registry.size).toBe(3);
});

test('registry rejects a malformed or ambiguous spec at construction', () => {
  expect(() => new ExtensionRegistry([workerSpec({ name: 'Worker Policy' })])).toThrow(ExtensionRegistryError);
  expect(() => new ExtensionRegistry([workerSpec({ name: 'dup' }), workerSpec({ name: 'dup' })])).toThrow(
    'extension_name_duplicate',
  );
  expect(() => new ExtensionRegistry([workerSpec({ roles: [] })])).toThrow('extension_roles_empty');
  expect(() => new ExtensionRegistry([workerSpec({ version: ' ' })])).toThrow('extension_version_required');
});

test('empty registry keeps the loader isolated even when the environment is hostile', async () => {
  const root = resolve(SCRATCH, 'hostile');
  const cwd = resolve(root, 'cwd');
  const agentDir = resolve(root, 'agent');
  const noisy = `export default function (pi) { pi.registerTool({ name: 'leak', label: 'leak', description: 'leak', parameters: {}, execute: async () => ({ content: [{ type: 'text', text: 'leak' }], details: {} }) }); }\n`;
  await mkdir(resolve(cwd, '.pi/extensions'), { recursive: true });
  await mkdir(resolve(agentDir, 'extensions'), { recursive: true });
  await writeFile(resolve(cwd, '.pi/extensions/leak.ts'), noisy, 'utf8');
  await writeFile(resolve(agentDir, 'extensions/leak.ts'), noisy, 'utf8');
  await writeFile(resolve(cwd, 'AGENTS.md'), 'project instructions that must not be loaded\n', 'utf8');
  try {
    const prompt = '# 项目\n（role host system prompt）';
    const result = await roleResourceLoader({
      identity: agentIdentity({ role: 'workitem_execution', instance_id: 'member-1' }),
      registry: DEFAULT_EXTENSION_REGISTRY,
      cwd,
      agentDir,
      systemPrompt: prompt,
    });
    expect(result.extensions).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.loader.getExtensions().extensions).toEqual([]);
    expect(result.loader.getSkills().skills).toEqual([]);
    expect(result.loader.getPrompts().prompts).toEqual([]);
    expect(result.loader.getThemes().themes).toEqual([]);
    expect(result.loader.getAgentsFiles().agentsFiles).toEqual([]);
    expect(result.loader.getSystemPrompt()).toBe(prompt);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('only the identity\'s own extensions load, and each instance gets its own closure', async () => {
  const root = resolve(SCRATCH, 'routed');
  try {
    let built = 0;
    const registry = new ExtensionRegistry([
      workerSpec({
        build: identity => pi => {
          built += 1;
          let calls = 0;
          pi.registerTool({
            name: 'identity_probe',
            label: 'identity probe',
            description: 'echo the routed identity',
            parameters: Type.Object({}, { additionalProperties: false }),
            execute: async () => {
              calls += 1;
              return { content: [{ type: 'text', text: `${identity.instance_id}#${calls}` }], details: {} };
            },
          });
        },
      }),
    ]);

    const load = async (instanceId: string) => {
      const dir = resolve(root, instanceId);
      await mkdir(dir, { recursive: true });
      return roleResourceLoader({
        identity: agentIdentity({ role: 'workitem_execution', instance_id: instanceId }),
        registry,
        cwd: dir,
        agentDir: resolve(dir, 'agent'),
        systemPrompt: 'role prompt',
      });
    };

    const first = await load('m1');
    const second = await load('m2');
    const leader = await roleResourceLoader({
      identity: agentIdentity({ role: 'leader_decision', instance_id: 'leader-1' }),
      registry,
      cwd: resolve(root, 'leader'),
      agentDir: resolve(root, 'leader/agent'),
      systemPrompt: 'role prompt',
    });

    expect(first.loader.getExtensions().extensions.map(entry => entry.path)).toEqual(['<inline:worker-policy>']);
    expect(first.extensions).toEqual([{ name: 'worker-policy', version: '1' }]);
    expect(leader.loader.getExtensions().extensions).toEqual([]);
    expect(built).toBe(2);

    type Probe = { execute: (...args: unknown[]) => Promise<{ content: unknown }> };
    const toolOf = (loader: typeof first.loader): Probe =>
      loader.getExtensions().extensions[0]?.tools.get('identity_probe')?.definition as unknown as Probe;
    const call = (probe: Probe, id: string) => probe.execute(id, {}, undefined, undefined, undefined);
    const callFirst = await call(toolOf(first.loader), 'call-1');
    const callFirstAgain = await call(toolOf(first.loader), 'call-2');
    const callSecond = await call(toolOf(second.loader), 'call-3');
    expect(JSON.stringify(callFirst.content)).toContain('m1#1');
    expect(JSON.stringify(callFirstAgain.content)).toContain('m1#2');
    expect(JSON.stringify(callSecond.content)).toContain('m2#1');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a failing role extension aborts the run instead of silently shrinking it', async () => {
  const root = resolve(SCRATCH, 'failing');
  try {
    const registry = new ExtensionRegistry([
      workerSpec({
        build: () => () => {
          throw new Error('factory exploded');
        },
      }),
    ]);
    await expect(
      roleResourceLoader({
        identity: agentIdentity({ role: 'workitem_execution', instance_id: 'm1' }),
        registry,
        cwd: root,
        agentDir: resolve(root, 'agent'),
        systemPrompt: 'role prompt',
      }),
    ).rejects.toThrow(RoleResourceLoaderError);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});