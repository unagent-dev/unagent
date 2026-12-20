import type { JsonSchema } from '@unagent/contracts';
import { RpcError } from './errors.ts';

/** Bound on a caller-supplied JSON Schema to keep prompts and logs bounded. */
export const MAX_OUTPUT_SCHEMA_BYTES = 64 * 1024;

/** Structural validation for a caller JSON Schema; compile-time validation happens at the daemon boundary. */
export const readOutputSchema = (value: unknown): JsonSchema => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RpcError('invalid_params', '"outputSchema" must be a JSON Schema object');
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new RpcError('invalid_params', '"outputSchema" must be JSON-serializable');
  }
  if (serialized.length > MAX_OUTPUT_SCHEMA_BYTES) {
    throw new RpcError('invalid_params', '"outputSchema" may contain at most ' + MAX_OUTPUT_SCHEMA_BYTES + ' bytes');
  }
  return value as JsonSchema;
};
