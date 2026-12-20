import type { JsonSchema } from '@unagent/contracts';

export type StructuredOutputMode = 'json_object' | 'json_schema' | 'none';

const STRICT_UNSUPPORTED_KEYS = new Set([
  '$schema', '$id', '$ref', '$defs', 'definitions', 'examples', 'default',
  'format', 'readOnly', 'writeOnly', 'deprecated', 'title', 'description',
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Normalizes a schema to the OpenAI strict subset. Returns undefined when the
 * schema uses a construct strict mode cannot express; callers then fall back to
 * plain json_object while the kernel AJV gate still enforces the full schema.
 */
export const toStrictJsonSchema = (schema: JsonSchema): JsonSchema | undefined => {
  const clone = JSON.parse(JSON.stringify(schema)) as unknown;
  const visit = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.every(visit);
    if (!isRecord(node)) return true;
    if (Object.keys(node).some((key) => STRICT_UNSUPPORTED_KEYS.has(key))) return false;
    if (['$ref', 'oneOf', 'anyOf', 'allOf'].some((key) => node[key] !== undefined)) return false;
    if (node.type === 'object' || node.properties !== undefined) {
      const properties = isRecord(node.properties) ? node.properties : {};
      const keys = Object.keys(properties);
      node.properties = properties;
      node.required = keys;
      node.additionalProperties = false;
      for (const value of Object.values(properties)) {
        if (!visit(value)) return false;
      }
    }
    if (isRecord(node.items) && !visit(node.items)) return false;
    return true;
  };
  return visit(clone) ? (clone as JsonSchema) : undefined;
};

/** Builds the native response_format field, or undefined when native hints are off. */
export const renderResponseFormat = (
  schema: JsonSchema | undefined,
  mode: StructuredOutputMode | undefined,
): Record<string, unknown> | undefined => {
  if (schema === undefined || mode === 'none' || mode === undefined) return undefined;
  if (mode === 'json_object') return { type: 'json_object' };
  const strict = toStrictJsonSchema(schema);
  if (strict === undefined) return { type: 'json_object' };
  return {
    type: 'json_schema',
    json_schema: { name: 'structured_output', strict: true, schema: strict },
  };
};
