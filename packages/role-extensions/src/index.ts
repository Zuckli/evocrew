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
  type HermesSkillManageLedgerStats,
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
export {
  BlockedSourceGuard,
  clearBlockedSourceCacheForTests,
  EMPTY_BLOCKED_SOURCE_GUARD,
  extractIdentifiersFromText,
  loadBlockedSourceGuardFromFile,
  NEUTRAL_SOURCE_UNAVAILABLE_MESSAGE,
  normalizeDoi,
  normalizeTitle,
  normalizeUrlKey,
  resolveBlockedSourceGuard,
  type BlockedCheckCandidate,
  type BlockedSourceEntry,
  type BlockedSourcePorts,
  type BlockedSourceSpec,
} from './blocked-sources.js';
export {
  ACADEMIC_SEARCH_EXTENSION_SPEC,
  ALL_ACADEMIC_SOURCES,
  executeAcademicSearchSingle,
  formatAcademicSearchMarkdown,
  type AcademicPaperItem,
  type AcademicQueryResponse,
  type AcademicSearchPorts,
  type AcademicSourceName,
} from './academic-search.js';
export {
  DEEP_READ_EXTENSION_SPEC,
  URL_CHECK_LEDGER_FILENAME,
  downloadAndCacheDataFile,
  fetchAndCacheSource,
  readCachedSourceRange,
  recordUrlCheckLedger,
  resolveCanonicalUrls,
  searchCachedSources,
  type DeepReadIndexEntry,
  type DeepReadPorts,
  type DiscoveredDataLink,
  type DownloadDataResultOk,
  type ResolvedCanonicalUrlItem,
  type UrlCheckLedgerEntry,
} from './deep-read.js';
