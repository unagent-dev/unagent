import type { ModelRequest } from '@unagent/contracts';
import { describe, expect, it } from 'vitest';
import { buildBody } from '../src/mapping.ts';
import { renderResponseFormat, toStrictJsonSchema } from '../src/structured-output.ts';

const schema = {
  type: 'object',
  properties: { name: { type: 'string' }, age: { type: 'integer' } },
  required: ['name'],
};

describe('renderResponseFormat', () => {
  it('renders plain json_object for the safe mode', () => {
    expect(renderResponseFormat(schema, 'json_object')).toEqual({ type: 'json_object' });
  });
  it('renders strict json_schema and forces every property required + additionalProperties false', () => {
    const out = renderResponseFormat(schema, 'json_schema');
    expect(out?.type).toBe('json_schema');
    const jsonSchema = (out as { json_schema: { strict: boolean; schema: Record<string, unknown> } }).json_schema;
    expect(jsonSchema.strict).toBe(true);
    expect(jsonSchema.schema.required).toEqual(['name', 'age']);
    expect(jsonSchema.schema.additionalProperties).toBe(false);
  });
  it('downgrades strict to json_object for unsupported constructs', () => {
    const refSchema = { type: 'object', properties: { a: { $ref: '#/$defs/A' } } };
    expect(toStrictJsonSchema(refSchema)).toBeUndefined();
    expect(renderResponseFormat(refSchema, 'json_schema')).toEqual({ type: 'json_object' });
  });
  it('omits the field when disabled or no schema', () => {
    expect(renderResponseFormat(schema, 'none')).toBeUndefined();
    expect(renderResponseFormat(undefined, 'json_object')).toBeUndefined();
    expect(renderResponseFormat(schema, undefined)).toBeUndefined();
  });
});

describe('buildBody structured output', () => {
  const request = { system: '', messages: [], tools: [], outputSchema: schema } as unknown as ModelRequest;
  it('adds response_format for an active schema and mode', () => {
    const body = buildBody(request, 'm', true, { thinking: null, reasoningEffort: null }, false, 'json_object');
    expect(body.response_format).toEqual({ type: 'json_object' });
  });
  it('omits response_format without a mode (back-compat)', () => {
    const body = buildBody({ ...request, outputSchema: undefined }, 'm', true);
    expect(body.response_format).toBeUndefined();
  });
});
