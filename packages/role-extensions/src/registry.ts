/**
 * Extension registry — "which extensions exist" separated from "which one this
 * agent gets".
 *
 * A spec is written once and can apply to several roles; the identity (not the
 * process) decides which specs are built and, because `build` runs once per
 * session, every agent instance gets its own extension instance with its own
 * closure state.
 */
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { ROLE_KEYS, type AgentIdentity, type AgentRoleKey } from './identity.js';

/** Host callbacks an extension may use. Filled by the host; extension code must not invent ports. */
export type ExtensionPorts = Readonly<Record<string, unknown>>;

export interface RoleExtensionSpec {
  /** Stable id, unique in the registry. Shows up as `<inline:name>` in diagnostics. */
  readonly name: string;
  readonly version: string;
  /** Roles this extension serves, or `'all'`. Never widened by `applies`. */
  readonly roles: readonly AgentRoleKey[] | 'all';
  /** Optional per-instance narrowing (member/project/tenant). Must be pure. */
  readonly applies?: (identity: AgentIdentity) => boolean;
  /** Builds one extension for one session. Per-agent state belongs in this closure. */
  readonly build: (identity: AgentIdentity, ports: ExtensionPorts) => ExtensionFactory;
}

export interface ResolvedRoleExtension {
  readonly name: string;
  readonly version: string;
  readonly factory: ExtensionFactory;
}

export class ExtensionRegistryError extends Error {
  constructor(readonly code: string, readonly detail: Record<string, unknown> = {}) {
    super(code);
    this.name = 'ExtensionRegistryError';
  }
}

const NAME_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;

export class ExtensionRegistry {
  private readonly specs: readonly RoleExtensionSpec[];

  constructor(specs: readonly RoleExtensionSpec[] = []) {
    const seen = new Set<string>();
    for (const spec of specs) {
      if (!NAME_PATTERN.test(spec.name)) throw new ExtensionRegistryError('extension_name_invalid', { name: spec.name });
      if (!spec.version.trim()) throw new ExtensionRegistryError('extension_version_required', { name: spec.name });
      if (spec.roles !== 'all') {
        if (spec.roles.length === 0) throw new ExtensionRegistryError('extension_roles_empty', { name: spec.name });
        for (const role of spec.roles) {
          if (!ROLE_KEYS.includes(role)) throw new ExtensionRegistryError('extension_role_unknown', { name: spec.name, role });
        }
      }
      if (seen.has(spec.name)) throw new ExtensionRegistryError('extension_name_duplicate', { name: spec.name });
      seen.add(spec.name);
    }
    this.specs = [...specs];
  }

  /** Specs this identity gets, each already built with the identity in its closure. */
  forIdentity(identity: AgentIdentity, ports: ExtensionPorts = {}): ResolvedRoleExtension[] {
    const resolved: ResolvedRoleExtension[] = [];
    for (const spec of this.specs) {
      if (spec.roles !== 'all' && !spec.roles.includes(identity.role)) continue;
      if (spec.applies && !spec.applies(identity)) continue;
      resolved.push({ name: spec.name, version: spec.version, factory: spec.build(identity, ports) });
    }
    return resolved;
  }

  /** name/version pairs for `ContextManifest.extension_versions` stamping. */
  versions(identity: AgentIdentity): Array<{ name: string; version: string }> {
    return this.specs
      .filter(spec => (spec.roles === 'all' || spec.roles.includes(identity.role)) && (!spec.applies || spec.applies(identity)))
      .map(spec => ({ name: spec.name, version: spec.version }));
  }

  get size(): number {
    return this.specs.length;
  }
}

/** Registry with no extensions: the P0 default, byte-for-byte today's behaviour. */
export const DEFAULT_EXTENSION_REGISTRY = new ExtensionRegistry([]);