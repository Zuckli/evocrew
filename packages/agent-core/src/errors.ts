/**
 * Core error codes. Deliberately small and free of product meaning: a core code
 * says what the runtime refused, never which business rule refused it.
 */
export const CORE_CODES = [
  'profile_invalid',
  'section_required_missing',
  'tool_binding_missing',
  'tool_unbound',
  'tool_args_invalid',
  'tool_slot_required',
  'tool_slot_unknown',
  'tool_slot_args_mismatch',
  'budget_exhausted',
  'engine_error',
  'run_aborted',
  'run_not_settled',
] as const;

export type CoreCode = (typeof CORE_CODES)[number];

export class AgentCoreError extends Error {
  readonly code: CoreCode;
  readonly detail: Record<string, unknown>;

  constructor(code: CoreCode, detail: Record<string, unknown> = {}) {
    super(`${code}${Object.keys(detail).length ? ` ${JSON.stringify(detail)}` : ''}`);
    this.name = 'AgentCoreError';
    this.code = code;
    this.detail = detail;
  }
}

export function isCoreError(error: unknown): error is AgentCoreError {
  return error instanceof AgentCoreError;
}