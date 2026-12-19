import type { ToolDefinition } from '@unagent/contracts';
import { describe, expect, it } from 'vitest';
import { createToolRegistry, denyFilteredToolRegistry, filteredToolRegistry } from '../src/tools/registry.ts';

const tool = (name: string): ToolDefinition => ({
  name,
  description: name,
  input: { type: 'object', properties: {} },
  annotations: { readOnly: true },
  execute: async () => ({ status: 'ok', output: name }),
});

describe('tool registry filters', () => {
  it('denyFilteredToolRegistry hides blocked tools from list and get but passes registration through', () => {
    const base = createToolRegistry();
    const disposeA = base.register(tool('ask_human'));
    const disposeB = base.register(tool('shell'));
    const filtered = denyFilteredToolRegistry(base, ['ask_human', 'later_denied']);

    expect(filtered.list().map((t) => t.name)).toEqual(['shell']);
    expect(filtered.get('ask_human')).toBeUndefined();
    expect(filtered.get('shell')?.name).toBe('shell');

    // Tools registered through the deny view (e.g. session MCP/catalog) still
    // land in the underlying registry and are filtered by the same deny list.
    const disposeC = filtered.register(tool('mcp_tool'));
    expect(filtered.list().map((t) => t.name)).toEqual(['shell', 'mcp_tool']);

    // A denied name registered after the view was created is still hidden.
    const disposeDenied = filtered.register(tool('later_denied'));
    expect(filtered.get('later_denied')).toBeUndefined();
    expect(filtered.list().some((t) => t.name === 'later_denied')).toBe(false);

    disposeA();
    disposeB();
    disposeC();
    disposeDenied();
  });

  it('allow and deny filters compose as an intersection', () => {
    const base = createToolRegistry();
    base.register(tool('a'));
    base.register(tool('b'));
    base.register(tool('c'));
    const allowed = filteredToolRegistry(base, ['a', 'b'], true);
    const combined = denyFilteredToolRegistry(allowed, ['b']);
    expect(combined.list().map((t) => t.name)).toEqual(['a']);
  });
});
