export class DomainError extends Error {
  constructor(public readonly code: string, message = code) { super(message); this.name = 'DomainError'; }
}
export function requireRule(value: unknown, code: string): asserts value {
  if (!value) throw new DomainError(code);
}
export function immutable<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(immutable);
    Object.freeze(value);
  }
  return value;
}
export type Role = 'leader' | 'member';
export type BindingState = 'reserved' | 'active' | 'quiescing' | 'released';
export type AttemptPhase = 'created' | 'running' | 'waiting_external' | 'recovering' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
export type CommandStatus = 'accepted' | 'awaiting_pm' | 'awaiting_approval' | 'running' | 'confirmed' | 'rejected' | 'conflict' | 'outcome_unknown';
const transitions: Record<CommandStatus, readonly CommandStatus[]> = {
  accepted: ['awaiting_pm','awaiting_approval','running','rejected','conflict'],
  awaiting_pm: ['confirmed','rejected','conflict','outcome_unknown','running'],
  awaiting_approval: ['running','rejected','conflict'],
  running: ['confirmed','rejected','conflict','outcome_unknown','awaiting_pm','awaiting_approval'],
  outcome_unknown: ['confirmed','rejected','conflict'],
  confirmed: [], rejected: [], conflict: [],
};
export function transitionCommand(from: CommandStatus, to: CommandStatus): CommandStatus {
  requireRule(from === to || transitions[from].includes(to), 'command_transition');
  return to;
}
