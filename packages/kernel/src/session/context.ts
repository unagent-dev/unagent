import { CONTEXT_CONTRACTS, type ContextProvider } from '@unagent/contracts';
import { requireContract } from '../host/contracts.ts';
import type { Scope } from '../host/scope.ts';

/** The session's history projection, checked against the contract versions this kernel accepts. */
export const requireContext = (scope: Scope): ContextProvider =>
  requireContract('context', scope.tryGet('context'), CONTEXT_CONTRACTS, ['project'], 'add context-default to the profile');

export { resolveRequestMessages } from './resolve-images.ts';
