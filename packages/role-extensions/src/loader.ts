/**
 * Role resource loader — the router itself.
 *
 * One loader per session. It keeps today's isolation (no project/global extension
 * discovery, no skills, prompts, themes or context files) and adds exactly the
 * extensions this identity resolved to, plus explicitly named file extensions.
 *
 * Every failure mode is fail-closed: a role that expected an extension never runs
 * without it, and an unexpected discovered resource aborts the run instead of
 * silently widening the agent.
 */
import {
  DefaultResourceLoader,
  SettingsManager,
  type ResourceLoader,
} from '@earendil-works/pi-coding-agent';
import type { AgentIdentity } from './identity.js';
import type { ExtensionPorts, ExtensionRegistry } from './registry.js';

export interface RoleResourceLoaderOptions {
  identity: AgentIdentity;
  registry: ExtensionRegistry;
  cwd: string;
  agentDir: string;
  /** Host-built system prompt. The loader never discovers one from disk. */
  systemPrompt: string;
  ports?: ExtensionPorts;
  /** File-based extensions, absolute paths, loaded in the given order after the inline ones. */
  extensionPaths?: readonly string[];
  /** `throw` (default) or `collect`; collected errors are returned instead of aborting. */
  onLoadError?: 'throw' | 'collect';
}

export interface RoleResourceLoaderResult {
  loader: ResourceLoader;
  identity: AgentIdentity;
  /** Extensions this identity resolved to, in load order. Stamp these into the manifest. */
  extensions: ReadonlyArray<{ name: string; version: string }>;
  errors: ReadonlyArray<{ path: string; error: string }>;
}

export class RoleResourceLoaderError extends Error {
  constructor(readonly code: string, readonly detail: Record<string, unknown> = {}) {
    super(code);
    this.name = 'RoleResourceLoaderError';
  }
}

export async function roleResourceLoader(options: RoleResourceLoaderOptions): Promise<RoleResourceLoaderResult> {
  const onLoadError = options.onLoadError ?? 'throw';
  const resolved = options.registry.forIdentity(options.identity, options.ports ?? {});
  const extensionPaths = options.extensionPaths ?? [];

  const loader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager: SettingsManager.inMemory({}),
    // Paths below stay on: `noExtensions` keeps only explicitly listed CLI/additional
    // paths (no project dir, no agentDir extensions, no built-in mcp/codemode).
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: options.systemPrompt,
    ...(extensionPaths.length ? { additionalExtensionPaths: [...extensionPaths] } : {}),
    extensionFactories: resolved.map(entry => ({ name: entry.name, factory: entry.factory })),
  });
  await loader.reload();

  const violations = isolationViolations(loader, options.systemPrompt);
  if (violations.length) throw new RoleResourceLoaderError('role_resources_not_isolated', { violations });

  const loaded = loader.getExtensions();
  const errors = loaded.errors.map(error => ({ path: error.path, error: error.error }));
  if (errors.length && onLoadError === 'throw') throw new RoleResourceLoaderError('role_extension_load_failed', { errors });

  const expected = resolved.map(entry => `<inline:${entry.name}>`).sort();
  const actual = loaded.extensions.map(extension => extension.path).filter(path => path.startsWith('<inline:')).sort();
  if (expected.join('|') !== actual.join('|')) {
    throw new RoleResourceLoaderError('role_extension_set_mismatch', { expected, actual });
  }

  return {
    loader,
    identity: options.identity,
    extensions: resolved.map(entry => ({ name: entry.name, version: entry.version })),
    errors,
  };
}

/** What the loader must NOT contain. Returns one string per violated property. */
function isolationViolations(loader: ResourceLoader, systemPrompt: string): string[] {
  const violations: string[] = [];
  if (loader.getSystemPrompt() !== systemPrompt) violations.push('system_prompt_replaced');
  if (loader.getSkills().skills.length > 0) violations.push('skills_discovered');
  if (loader.getPrompts().prompts.length > 0) violations.push('prompt_templates_discovered');
  if (loader.getThemes().themes.length > 0) violations.push('themes_discovered');
  if (loader.getAgentsFiles().agentsFiles.length > 0) violations.push('context_files_discovered');
  if (loader.getAppendSystemPrompt().length > 0) violations.push('appended_prompt_discovered');
  return violations;
}