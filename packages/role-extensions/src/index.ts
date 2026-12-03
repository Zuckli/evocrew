/**
 * Role extensions: identity → extension set → per-session Pi resource loader.
 *
 * The host owns identity and the registry; Pi owns extension lifecycle. Nothing in
 * here reads ambient process state, so several agents can run at once in one
 * process and each still gets its own extension instances.
 */
export {
  agentIdentity,
  AgentIdentityError,
  ROLE_CLASS,
  ROLE_KEYS,
  type AgentClass,
  type AgentFence,
  type AgentIdentity,
  type AgentIdentityInput,
  type AgentRoleKey,
} from './identity.js';
export {
  DEFAULT_EXTENSION_REGISTRY,
  ExtensionRegistry,
  ExtensionRegistryError,
  type ExtensionPorts,
  type ResolvedRoleExtension,
  type RoleExtensionSpec,
} from './registry.js';
export {
  roleResourceLoader,
  RoleResourceLoaderError,
  type RoleResourceLoaderOptions,
  type RoleResourceLoaderResult,
} from './loader.js';
export {
  HERMES_PERSONA_EXTENSION_SPEC,
  type HermesMemoryOperation,
  type HermesPersonaPorts,
  type HermesPersonaSessionBridge,
  type HermesSkillManageAction,
  type HermesSkillSummary,
  type HermesSkillViewResult,
} from './hermes-persona.js';
export {
  ANYSEARCH_EXTENSION_SPEC,
  executeAnySearchSingle,
  formatAnySearchMarkdown,
  resetAnySearchKeyCursorForTests,
  resolveAnySearchConfig,
  resolveWebSearchConfigPath,
  type AnySearchConfig,
  type AnySearchPorts,
  type AnySearchQueryResponse,
  type AnySearchResultItem,
} from './anysearch.js';
