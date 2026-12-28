import { MULTIAGENT_CONTRACTS, type AgentCatalogView, type ModelChoice, type MountablePlugin, type PluginEntry, type SessionHostOptions, type ToolDefinition } from '@unagent/contracts';
import { requireContract } from './host/contracts.ts';
import { CommandBus } from './bus/command-bus.ts';
import { createCommandRegistry } from './commands/registry.ts';
import { loadPlugins } from './host/plugin-host.ts';
import { checkProfile, type PluginEventRegistry } from './host/profile-check.ts';
import { Scope } from './host/scope.ts';
import type { EventLog } from './log/event-log.ts';
import { prepareCatalog, type AgentCatalog, type PreparedCatalog } from './session/catalog.ts';
import { createModelDirectory, mergeModelEntries, type ModelEntrySpec, type SessionModelResolution } from './session/directory.ts';
import { SessionManager } from './session/manager.ts';
import { DEFAULT_SESSION_CONFIG, type SessionConfig } from './session/session.ts';
import { createToolRegistry } from './tools/registry.ts';
import { EMPTY_MOUNTS, prepareMounts, type MountRegistry } from './mounts/registry.ts';
import { MOUNT_TOOLS, STORE_TOOLS } from './mounts/tools.ts';
import { runScriptTool } from './scripts/tool.ts';
import { PLUGIN_RUNNER_CONTRACTS, PLUGIN_STORE_CONTRACTS } from '@unagent/contracts';

export type { CatalogCapability, CatalogModel, CatalogPreset, AgentCatalog } from './session/catalog.ts';

export interface KernelOptions {
  plugins: readonly PluginEntry[];
  /** Models, capabilities and presets a subagent may be composed from. Only names reach the model. */
  subagents?: AgentCatalog;
  /** Plugins an agent may load, replace and unload while it runs (plugin_load). Operator-chosen; only names reach the model. */
  mountable?: readonly MountablePlugin[];
  /** Static session defaults, or a resolver invoked when a new top-level session is created. */
  session?: Partial<SessionConfig> | (() => Partial<SessionConfig> | Promise<Partial<SessionConfig>>);
  /**
   * Every model a session may switch to with `/model`, and the plugin that
   * serves each. The profile's own model entry is what runs until one is chosen.
   */
  models?: readonly ModelEntrySpec[];
  /** The model the profile runs (`selected_model`), so `/model` can mark it in the list. */
  selectedModel?: string;
  /** Persisted `[selected_model].reasoning_effort` adopted by fresh top-level sessions before any in-session switch. */
  initialEffort?: string;
  /** Told after a session's model/effort switches; the daemon writes it back to settings.toml. */
  onModelChange?: (choice: ModelChoice, effort: string | null | undefined, contextWindow: number) => void;
  /** Persists a session compaction-ratio change to host settings. */
  onCompactionRatioChange?: (ratio: number) => void;
  /** Told first when `/autocompact` sets or clears the cap; the daemon writes it back to settings.toml. */
  onAutoCompactChange?: (tokens: number | null) => void | Promise<void>;
  /**
   * Runs after a session scope forks and its composition plugins load, before
   * the session serves turns. Used to shadow process-level services (for
   * example an approver built from that session's fresh settings) without the
   * kernel knowing about any plugin. The fourth argument exposes the session
   * log so hosts can bind session-scoped blob-backed services.
   */
  provideSessionServices?: (scope: Scope, config: SessionConfig, host?: SessionHostOptions, context?: { log: EventLog }) => void | Promise<void>;
  /**
   * Builds the model directory (and may shadow `model` in the session scope)
   * from that session's fresh settings. When absent the kernel-wide startup
   * directory is shared. The returned directory is bound by the caller to the
   * session scope so its providers dispose with the session. `isNew` is true
   * for a freshly created session (empty log), false for resume/children.
   */
  resolveSessionModels?: (args: { scope: Scope; config: SessionConfig; isNew: boolean }) => SessionModelResolution | undefined | Promise<SessionModelResolution | undefined>;
  /**
   * Resolves a fresh subagent catalog for a session from current operator
   * config. When supplied and the multiagent provider exposes the catalog/team
   * split, catalog-dependent tools are registered per session from this view
   * instead of once at profile scope.
   */
  resolveSessionCatalog?: (args: { scope: Scope; config: SessionConfig }) => PreparedCatalog | undefined | Promise<PreparedCatalog | undefined>;
  /** Extra tool names from composition-root session contributions for child ceilings. */
  extraBaseToolNames?: () => readonly string[];
  /** Maximum detached agent tasks one parent session may run concurrently. */
  backgroundTaskMaxPerSession?: number;
  now?: () => number;
}

export type { SessionModelResolution } from './session/directory.ts';

export interface Kernel {
  root: Scope;
  profile: Scope;
  sessions: SessionManager;
  bus: CommandBus;
  events: PluginEventRegistry;
  dispose(): Promise<void>;
}

/**
 * The plugin and script tools the kernel registers itself: mount tools with a
 * registry or a store plus runner, store tools with a store, and run_script
 * with a runner that can run scripts.
 */
/**
 * Registers multiagent tools. When per-session catalog resolution is enabled
 * and the provider supports the catalog/team split, only the catalog-independent
 * team tools go to profile scope and a per-view catalog-tool builder is
 * returned; otherwise the full tool set is registered once (embedder default).
 * The spawn-risk name set always includes every multiagent tool name.
 */
const registerMultiagentTools = (
  profile: Scope,
  catalog: PreparedCatalog,
  teamTools: Set<string>,
  perSessionCatalog: boolean,
): ((view: AgentCatalogView) => ToolDefinition[]) | undefined => {
  const subagent = profile.tryGet('multiagent');
  if (subagent === undefined) return undefined;
  const provider = requireContract('multiagent', subagent, MULTIAGENT_CONTRACTS, ['tools'], '');
  const allTools = provider.tools(catalog.view);
  for (const tool of allTools) teamTools.add(tool.name);
  // A per-session catalog resolver can enable `start_agent`/`agent_catalog` even
  // when the startup catalog view was empty (for example discovery fills the
  // session catalog later). The pipeline injects SpawnHandle from this
  // process-wide name set, so reserve the conditional names up front; otherwise
  // the tool is registered and callable but fails with "not available here".
  teamTools.add('start_agent');
  teamTools.add('agent_catalog');
  const split = perSessionCatalog
    && typeof provider.catalogTools === 'function'
    && typeof provider.teamTools === 'function';
  if (split) {
    for (const tool of provider.teamTools!()) profile.defer(profile.get('tools').register(tool));
    return (view) => provider.catalogTools!(view);
  }
  for (const tool of allTools) profile.defer(profile.get('tools').register(tool));
  return undefined;
};

const kernelToolsFor = (profile: Scope, hasMountable: boolean): ToolDefinition[] => {
  const store = profile.tryGet('pluginStore');
  if (store !== undefined) requireContract('pluginStore', store, PLUGIN_STORE_CONTRACTS, ['list', 'get', 'save', 'read'], '');
  // Saved plugins can be loaded only through a runner; without one the store is search and save only.
  const runner = profile.tryGet('pluginRunner');
  if (runner !== undefined) requireContract('pluginRunner', runner, PLUGIN_RUNNER_CONTRACTS, ['start'], '');
  return [
    ...(hasMountable || (store !== undefined && runner !== undefined) ? MOUNT_TOOLS : []),
    ...(store !== undefined ? STORE_TOOLS : []),
    ...(runner?.runScript !== undefined ? [runScriptTool] : []),
  ];
};

/**
 * root (commands) -> profile (plugins, tool table) -> session. Every capability,
 * including workspace and prompt, comes from a profile plugin.
 */
export const createKernel = async (options: KernelOptions): Promise<Kernel> => {
  const root = new Scope('root');
  root.defer(root.provide('commands', createCommandRegistry()));
  const profile = root.fork('profile');
  // Each profile has its own tool table, so a plugin's tools reach only the sessions of its profile.
  profile.defer(profile.provide('tools', createToolRegistry()));
  let events: PluginEventRegistry;
  let catalog: Awaited<ReturnType<typeof prepareCatalog>>;
  let catalogToolsForView: ((view: AgentCatalogView) => ToolDefinition[]) | undefined;
  const teamTools = new Set<string>();
  const mountTools = new Set<string>();
  let mounts: MountRegistry = EMPTY_MOUNTS;
  try {
    await loadPlugins(profile, options.plugins);
    events = checkProfile(profile, options.plugins);
    catalog = await prepareCatalog(profile, options.subagents);
    catalogToolsForView = registerMultiagentTools(profile, catalog, teamTools, options.resolveSessionCatalog !== undefined);
    if ((options.mountable ?? []).length > 0) {
      const modelVisible = options.plugins.flatMap(({ plugin }) => (plugin.events ?? []).filter((spec) => spec.modelVisible).map((spec) => spec.name));
      mounts = await prepareMounts(profile, options.mountable ?? [], modelVisible);
    }
    // Registered by the kernel, and only these receive a MountHandle.
    for (const tool of kernelToolsFor(profile, (options.mountable ?? []).length > 0)) {
      profile.defer(profile.get('tools').register(tool));
      mountTools.add(tool.name);
    }
  } catch (error) {
    await root.dispose();
    throw error;
  }
  // What the endpoints serve joins the operator's explicit entries. A source fails
  // soft, but a broken one must not take the daemon down either.
  const source = profile.tryGet('modelSource');
  const explicitEntries = options.models ?? [];
  const discoverEntries = async () => {
    const discovered = source === undefined ? [] : await source.list();
    return mergeModelEntries(explicitEntries, discovered);
  };
  const entries = await discoverEntries().catch(() => [...explicitEntries]);
  // Loaded from the profile scope so a provider lives as long as the kernel; a session only shadows it.
  // A source keeps an empty directory alive so /model can retry discovery after a bad startup.
  const models = entries.length === 0 && source === undefined
    ? undefined
    : createModelDirectory(profile, entries, source === undefined ? undefined : discoverEntries);
  // The window the session starts on is the one its own model reports: a `[models.x]`
  // cap the operator wrote, or what the endpoint says about the model it wrote back.
  const started = entries.find((entry) => entry.name === options.selectedModel);
  const resolveSessionConfig = async (): Promise<Partial<SessionConfig> | undefined> =>
    typeof options.session === 'function' ? await options.session() : options.session;
  const resolveConfig = async (): Promise<SessionConfig> => {
    const sessionConfig = await resolveSessionConfig();
    const maxContextTokens = sessionConfig?.maxContextTokens ?? started?.contextWindow;
    return {
      ...DEFAULT_SESSION_CONFIG,
      ...sessionConfig,
      ...(maxContextTokens === undefined ? {} : { maxContextTokens }),
    };
  };
  const sessions = new SessionManager({
    profile, config: resolveConfig, events, teamTools, catalog, mounts: { registry: mounts, tools: mountTools }, models,
    defaultModel: options.selectedModel, now: options.now,
    onModelChange: options.onModelChange, initialEffort: options.initialEffort,
    onCompactionRatioChange: options.onCompactionRatioChange,
    onAutoCompactChange: options.onAutoCompactChange,
    provideSessionServices: options.provideSessionServices, resolveSessionModels: options.resolveSessionModels,
    resolveSessionCatalog: options.resolveSessionCatalog, catalogToolsForView, extraBaseToolNames: options.extraBaseToolNames,
    backgroundTaskMaxPerSession: options.backgroundTaskMaxPerSession,
  });
  return {
    root,
    profile,
    sessions,
    bus: new CommandBus(sessions, profile, events),
    events,
    async dispose() {
      await sessions.closeAll();
      await root.dispose();
    },
  };
};
