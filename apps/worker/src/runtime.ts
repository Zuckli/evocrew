import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { ModelRuntime, type CreateModelRuntimeOptions } from '@earendil-works/pi-coding-agent';
import { ProjectWorkspaceVfs } from '@harness/adapters';
import { requireRule } from '@harness/domain';
import { DEFAULT_EXTENSION_REGISTRY } from '@harness/role-extensions';
import { FakePiEngine, type PiEngine } from './engine.js';
import { PiSdkAdapter, resolveRoleModelRoutingFromEnv, type ModelRef } from './sdk.js';

export type EngineEnv = Record<string, string | undefined>;
export type RuntimeFactory = (options: CreateModelRuntimeOptions) => Promise<ModelRuntime>;

function verifyModelAvailable(runtime: ModelRuntime, ref: ModelRef, label: string, providers: readonly string[]): void {
  requireRule(
    runtime.getModel(ref.provider, ref.id) && runtime.getAvailableSnapshot().some(m => m.provider === ref.provider && m.id === ref.id),
    `${label}_unavailable (${ref.provider}/${ref.id}); available providers: ${providers.join(', ') || '(none)'}`,
  );
}

export async function configuredEngine(
  env: EngineEnv,
  create: RuntimeFactory = options => ModelRuntime.create(options),
): Promise<{ engine: PiEngine; mode: string; model: { provider: string; id: string } }> {
  const mode = env.PI_ENGINE ?? (env.DEMO_MODE === 'true' ? 'fixture' : 'unconfigured');
  const dataRoot = resolve(env.VFS_ROOT ?? env.DATA_DIR ?? '.data');
  const vfs = new ProjectWorkspaceVfs(dataRoot);
  if (mode === 'fixture') return { engine: new FakePiEngine(vfs), mode, model: { provider: 'fixture', id: 'fixture-model' } };
  requireRule(mode === 'pi', 'PI_ENGINE must be fixture or pi');
  requireRule(env.PI_MODEL_PROVIDER && env.PI_MODEL_ID, 'PI_MODEL_PROVIDER and PI_MODEL_ID are required');
  requireRule(
    Boolean(env.PI_LEADER_MODEL_PROVIDER) === Boolean(env.PI_LEADER_MODEL_ID),
    'PI_LEADER_MODEL_PROVIDER and PI_LEADER_MODEL_ID must be set together',
  );
  requireRule(
    Boolean(env.PI_EDITOR_MODEL_PROVIDER) === Boolean(env.PI_EDITOR_MODEL_ID),
    'PI_EDITOR_MODEL_PROVIDER and PI_EDITOR_MODEL_ID must be set together',
  );
  const model = { provider: env.PI_MODEL_PROVIDER, id: env.PI_MODEL_ID };
  const modelRouting = resolveRoleModelRoutingFromEnv(env);
  const root = resolve(env.PI_WORKSPACE_ROOT ?? resolve(dataRoot, 'pi-workspaces'));
  let runtime: ModelRuntime;
  try {
    runtime = await create({
      modelsPath: resolve(env.PI_MODELS_PATH ?? resolve(homedir(), '.pi/agent/models.json')),
      authPath: resolve(env.PI_AUTH_PATH ?? resolve(homedir(), '.pi/agent/auth.json')),
      modelsStorePath: resolve(root, 'models-store.json'),
      allowModelNetwork: false,
    });
  } catch {
    throw new Error('pi_runtime_configuration_failed (check explicit model/auth paths; credentials omitted)');
  }
  const providers = [...new Set(runtime.getAvailableSnapshot().map(m => m.provider))].sort();
  verifyModelAvailable(runtime, model, 'configured_model', providers);
  if (modelRouting.leader) verifyModelAvailable(runtime, modelRouting.leader, 'configured_leader_model', providers);
  if (modelRouting.editor) verifyModelAvailable(runtime, modelRouting.editor, 'configured_editor_model', providers);
  // 静默窗口（毫秒），不是墙钟预算：0 = 不判（真正按 Pi 默认跑到模型自己结束）。
  const timeout = Number(env.PI_RUN_TIMEOUT_MS ?? 600000);
  requireRule(Number.isSafeInteger(timeout) && timeout >= 0 && timeout <= 3600000, 'invalid_pi_timeout');
  return {
    mode,
    model,
    engine: new PiSdkAdapter(
      root,
      async manifest => {
        requireRule(manifest.model.provider === model.provider && manifest.model.id === model.id, 'project_model_not_configured_on_worker');
        return runtime;
      },
      undefined,
      timeout,
      DEFAULT_EXTENSION_REGISTRY,
      vfs,
      900000,
      modelRouting,
    ),
  };
}
