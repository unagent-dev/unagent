import { HarnessError, type ToolDefinition, type ToolRegistry } from '@unagent/contracts';

const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

export const isToolName = (name: string): boolean => TOOL_NAME.test(name);

export const createToolRegistry = (): ToolRegistry => {
  const tools = new Map<string, ToolDefinition>();
  return {
    register(tool) {
      if (!TOOL_NAME.test(tool.name)) throw new HarnessError('config_invalid', `invalid tool name "${tool.name}"`);
      if (tools.has(tool.name)) throw new HarnessError('plugin_duplicate_service', `tool "${tool.name}" is already registered`);
      tools.set(tool.name, tool);
      return () => {
        if (tools.get(tool.name) === tool) tools.delete(tool.name);
      };
    },
    get: (name) => tools.get(name),
    list: () => [...tools.values()],
  };
};

/**
 * A session's view of the registry restricted to `allowed`; subagent child
 * sessions run with one. With `passRegister`, plugins loaded for that session
 * register into `registry` (their tools are visible only if allowed).
 */
export const filteredToolRegistry = (registry: ToolRegistry, allowed: readonly string[], passRegister = false): ToolRegistry => {
  const names = new Set(allowed);
  return {
    register: (tool) => {
      if (passRegister) return registry.register(tool);
      throw new HarnessError('contract_violation', 'tools cannot be registered on a restricted session registry');
    },
    get: (name) => (names.has(name) ? registry.get(name) : undefined),
    list: () => registry.list().filter((tool) => names.has(tool.name)),
  };
};

/**
 * A session view that hides `denied` tools (blacklist, the inverse of
 * {@link filteredToolRegistry}). Registrations pass through to the underlying
 * registry so session-scoped MCP/catalog tools added later still register; the
 * denied names stay absent from both schemas (`list`) and execution (`get`).
 */
export const denyFilteredToolRegistry = (registry: ToolRegistry, denied: readonly string[]): ToolRegistry => {
  const names = new Set(denied);
  return {
    register: (tool) => registry.register(tool),
    get: (name) => (names.has(name) ? undefined : registry.get(name)),
    list: () => registry.list().filter((tool) => !names.has(tool.name)),
  };
};

/**
 * A subagent's own tool table on top of its parent profile's: tools registered
 * here are seen only by this session; a name may not shadow an inherited tool.
 */
export const layeredToolRegistry = (parent: ToolRegistry): ToolRegistry => {
  const own = createToolRegistry();
  return {
    register(tool) {
      if (parent.get(tool.name) !== undefined) throw new HarnessError('plugin_duplicate_service', `tool "${tool.name}" is already registered`);
      return own.register(tool);
    },
    get: (name) => own.get(name) ?? parent.get(name),
    list: () => [...parent.list(), ...own.list()],
  };
};
