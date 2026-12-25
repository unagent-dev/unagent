import { AGENT_LAUNCH_TOOL_NAMES } from '@unagent/contracts';

/**
 * Code/PTC presentation: data-plane tools are hidden from the model's direct
 * tool schemas and documented here as bindings a `run_script` program can call.
 * Control-plane tools stay directly callable so the model can still load/save
 * plugins and coordinate agents without going through another script.
 */

const CONTROL_TOOLS = new Set<string>([
  'run_script',
  'tool_search',
  'plugin_list',
  'plugin_load',
  'plugin_search',
  'plugin_save',
  'plugin_unload',
  'plugin_call',
  'update_plan',
  'read_output',
  ...AGENT_LAUNCH_TOOL_NAMES,
]);

export const isCodeDirectTool = (name: string): boolean =>
  CONTROL_TOOLS.has(name) || name.startsWith('agent_');

/**
 * Whether Code projection may hide data-plane schemas: the routed mode must be
 * code and the session must actually expose the `run_script` bridge. Without a
 * runner or a bridged narrowed child, direct schemas stay visible.
 */
export const codeProjectionEnabled = (routedCode: boolean, toolNames: readonly string[]): boolean =>
  routedCode && toolNames.includes('run_script');

type CatalogTool = { name: string; description: string; input: unknown };

const quote = (value: string): string => JSON.stringify(value);

const objectType = (value: Record<string, unknown>, depth: number): string => {
  const properties = (value.properties ?? {}) as Record<string, unknown>;
  const required = new Set(Array.isArray(value.required) ? value.required.map(String) : []);
  const indent = '  '.repeat(depth + 1);
  const closing = '  '.repeat(depth);
  const members = Object.entries(properties).map(([key, child]) => {
    const name = /^[A-Za-z_$][\w$]*$/.test(key) ? key : quote(key);
    return `${indent}${name}${required.has(key) ? '' : '?'}: ${jsonSchemaToTs(child, depth + 1)};`;
  });
  return members.length === 0 ? 'Record<string, unknown>' : `{\n${members.join('\n')}\n${closing}}`;
};

const scalarType = (value: Record<string, unknown>, depth: number): string | undefined => {
  const type = Array.isArray(value.type) ? value.type[0] : value.type;
  if (type === 'string') return 'string';
  if (type === 'integer' || type === 'number') return 'number';
  if (type === 'boolean') return 'boolean';
  if (type === 'array') return `Array<${jsonSchemaToTs(value.items, depth)}>`;
  if (type === 'object' || value.properties !== undefined) return objectType(value, depth);
  return undefined;
};

/** Minimal JSON-Schema -> TypeScript type renderer; unknown shapes fall back to `unknown`. */
export const jsonSchemaToTs = (schema: unknown, depth = 0): string => {
  if (schema === true) return 'unknown';
  if (schema === false || schema === null || schema === undefined) return 'never';
  if (Array.isArray(schema)) return schema.map((item) => jsonSchemaToTs(item, depth)).join(' | ');
  if (typeof schema !== 'object') return 'unknown';
  const value = schema as Record<string, unknown>;
  if (Array.isArray(value.enum)) return value.enum.map((item) => (typeof item === 'string' ? quote(item) : String(item))).join(' | ');
  if (value.const !== undefined) return typeof value.const === 'string' ? quote(value.const as string) : String(value.const);
  const union = value.anyOf ?? value.oneOf;
  if (Array.isArray(union)) return union.map((item) => jsonSchemaToTs(item, depth)).join(' | ');
  return scalarType(value, depth) ?? 'unknown';
};

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Compact generated TypeScript binding catalog, sorted for prompt-cache stability. */
export const renderCodeModeNote = (sdkTools: readonly CatalogTool[]): string => {
  const catalog = [...sdkTools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((tool) => {
      const args = jsonSchemaToTs(tool.input);
      const comment = oneLine(tool.description);
      return `  /** ${comment} */\n  ${JSON.stringify(tool.name)}(args: ${args}): Promise<ToolResult>;`;
    })
    .join('\n');
  return [
    '# Code mode (PTC presentation)',
    'Only `run_script` and the control tools listed in the tool schema are directly callable this turn.',
    'Use `run_script` to combine the data-plane tools below: pass their names in `tools`, then `await call(name, args)` inside the program.',
    'Run independent reads/searches in parallel with `Promise.all`; carry dependent results forward inside the script; return only compact JSON facts, paths, counts and failures rather than whole files or raw results.',
    'A failed child call resolves to `{ status: "error", code, message }`; handle it in code when the program can recover.',
    '',
    '## Script bindings',
    '```ts',
    'type ToolResult = { status: "ok"; output?: unknown } | { status: "error"; code: string; message: string };',
    'interface ScriptTools {',
    catalog === '' ? '  // no additional data tools are visible' : catalog,
    '}',
    '```',
  ].join('\n');
};
