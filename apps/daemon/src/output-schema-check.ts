import type { Kernel } from '@unagent/kernel';
import { RpcError } from '@unagent/protocol';

/**
 * Eagerly compiles a caller schema so a malformed one rejects the RPC with
 * invalid_params instead of failing the turn later. Structural shape is already
 * checked by readOutputSchema; the AJV service supplies compile-time checks.
 */
export const assertOutputSchemaCompilable = (kernel: Kernel, schema: unknown): void => {
  if (schema === undefined) return;
  const validator = kernel.profile.tryGet('validator');
  if (validator === undefined) return;
  try {
    validator.validate(schema as Parameters<typeof validator.validate>[0], {});
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new RpcError('invalid_params', `"outputSchema" is not a valid JSON Schema: ${detail}`);
  }
};
