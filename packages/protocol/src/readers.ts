import { asRequestId, asSessionId, type RequestId, type SessionId } from '@unagent/contracts';
import { RpcError } from './errors.ts';

/** Wire-boundary readers: validate types, ignore unknown fields. */
export const paramsObject = (params: unknown): Record<string, unknown> => {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    throw new RpcError('invalid_params', 'params must be an object');
  }
  return params as Record<string, unknown>;
};

export const readString = (params: Record<string, unknown>, key: string): string => {
  const value = params[key];
  if (typeof value !== 'string' || value === '') throw new RpcError('invalid_params', `"${key}" must be a non-empty string`);
  return value;
};

export const readInteger = (params: Record<string, unknown>, key: string, fallback?: number): number => {
  const value = params[key] ?? fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RpcError('invalid_params', `"${key}" must be a non-negative integer`);
  }
  return value;
};

export const readEnum = <T extends string>(params: Record<string, unknown>, key: string, allowed: readonly T[]): T => {
  const value = params[key];
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new RpcError('invalid_params', `"${key}" must be one of ${allowed.join(', ')}`);
  }
  return value as T;
};

export const readSessionId = (params: Record<string, unknown>): SessionId => asSessionId(readString(params, 'sessionId'));
export const readRequestId = (params: Record<string, unknown>): RequestId => asRequestId(readString(params, 'requestId'));
