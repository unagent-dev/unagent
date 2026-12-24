import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HarnessError, type ModelInfo, type PluginDefinition, type PluginEntry } from '@unagent/contracts';
import type { ModelEntrySpec } from '@unagent/kernel';
import { approvalAuto } from '@unagent/plugin-approval-auto';
import { approvalClient } from '@unagent/plugin-approval-client';
import { commandsCore } from '@unagent/plugin-commands-core';
import { compaction } from '@unagent/plugin-compaction';
import { contextDefault } from '@unagent/plugin-context-default';
import { loopDefault } from '@unagent/plugin-loop-default';
import { mcpClient } from '@unagent/plugin-mcp-client';
import { memoryLocal } from '@unagent/plugin-memory-local';
import { modelSourceHttp } from '@unagent/plugin-model-source-http';
import { modelSourceReasoningEfforts } from '@unagent/plugin-model-source-reasoning-efforts';
import { packagesLocal } from '@unagent/plugin-packages-local';
import { pluginRunnerNode } from '@unagent/plugin-plugin-runner-node';
import { pluginStoreLocal } from '@unagent/plugin-plugin-store-local';
import { promptDefault } from '@unagent/plugin-prompt-default';
import { modelAnthropic } from '@unagent/plugin-model-anthropic';
import { codexModelSource, defaultCodexAuthPath, modelCodexSubscription } from '@unagent/plugin-model-codex-subscription';
import { modelOpenAiCompat } from '@unagent/plugin-model-openai-compat';
import { modelOpenAiResponses } from '@unagent/plugin-model-openai-responses';
import { modelOpenAiAuto } from './model-auto.ts';
import { storeJsonl } from '@unagent/plugin-store-jsonl';
import { multiagentDefault } from '@unagent/plugin-multiagent-default';
import { toolsFs } from '@unagent/plugin-tools-fs';
import { toolsPlan } from '@unagent/plugin-tools-plan';
import { toolsShell } from '@unagent/plugin-tools-shell';
import { toolsWeb } from '@unagent/plugin-tools-web';
import { userInput } from '@unagent/plugin-user-input';
import { validatorAjv } from '@unagent/plugin-validator-ajv';
import { workspaceLocal } from '@unagent/plugin-workspace-local';
import type { Settings } from './settings.ts';
import type { ProviderEntry } from './provider-settings.ts';
import { DEFAULT_CONTEXT_WINDOW, selectedModel, type ModelEntry } from './model-settings.ts';
import { combineModelSources } from './model-discovery.ts';

/** Plugins a profile file may reference by name. */
export const BUILTIN_PLUGINS: Record<string, PluginDefinition<unknown>> = {
  'approval-auto': approvalAuto,
  'approval-client': approvalClient,
  'commands-core': commandsCore,
  compaction,
  'context-default': contextDefault,
  'loop-default': loopDefault,
  'mcp-client': mcpClient,
  'memory-local': memoryLocal,
  'packages-local': packagesLocal,
  'plugin-runner-node': pluginRunnerNode,
  'plugin-store-local': pluginStoreLocal,
  'prompt-default': promptDefault,
  'model-anthropic': modelAnthropic,
  'model-codex-subscription': modelCodexSubscription,
  'model-openai-compat': modelOpenAiCompat,
  'model-openai-responses': modelOpenAiResponses,
  'model-openai-auto': modelOpenAiAuto,
  'store-jsonl': storeJsonl,
  'multiagent-default': multiagentDefault,
  'tools-fs': toolsFs,
  'tools-plan': toolsPlan,
  'tools-shell': toolsShell,
  'tools-web': toolsWeb,
  'user-input': userInput,
  'validator-ajv': validatorAjv,
  'workspace-local': workspaceLocal,
} as Record<string, PluginDefinition<unknown>>;

/** Built-in model discovery plugins selectable by `[providers.<name>].source`. */
const MODEL_SOURCE_PLUGINS: Record<string, PluginDefinition<unknown>> = {
  [modelSourceHttp.name]: modelSourceHttp,
  [modelSourceReasoningEfforts.name]: modelSourceReasoningEfforts,
};

/** The main agent's model: the `[selected_model]` entry, served by the plugin it names. */
const mainModel = (settings: Settings): PluginEntry => {
  const entry = selectedModel(settings);
  return { plugin: BUILTIN_PLUGINS[entry.plugin] as PluginDefinition<unknown>, config: entry.config };
};

/**
 * Codex and OpenAI-compatible models can both use the neutral message history.
 * Other adapters (e.g. Anthropic with signed blocks) retain their own boundary.
 * The family identifies the HTTP discovery plugin, never the plugin used to run a model.
 */
const OPENAI_MODEL_FAMILY = new Set([
  modelOpenAiAuto.name,
  modelOpenAiCompat.name,
  modelOpenAiResponses.name,
  modelCodexSubscription.name,
]);

const modelSwitchFamily = (plugin: string): string =>
  OPENAI_MODEL_FAMILY.has(plugin) ? modelOpenAiCompat.name : plugin;

/** The endpoint a hand-written entry points at, e.g. "api.deepseek.com"; its name when that cannot be read. */
const hostOf = (entry: ModelEntry): string => {
  const baseUrl = (entry.config as { baseUrl?: unknown }).baseUrl;
  if (typeof baseUrl !== 'string') return entry.name;
  try {
    return new URL(baseUrl).host;
  } catch {
    return entry.name;
  }
};

/** Table value > provider per-model override > provider-wide ladder > the plugin's own ladder. */
const effortLevelsFor = (entry: ModelEntry, plugin: PluginDefinition<unknown>, settings: Settings): readonly string[] | undefined => {
  if (entry.effortLevels !== undefined) return entry.effortLevels;
  const provider = entry.source === undefined ? undefined : settings.providers?.find((item) => item.name === entry.source?.provider);
  const model = entry.source?.model ?? (typeof entry.config.model === 'string' ? entry.config.model : undefined);
  const perModel = model === undefined ? undefined : provider?.effortLevelsByModel?.[model];
  return perModel ?? provider?.effortLevels ?? plugin.modelEffortLevels;
};

export const modelEntries = (settings: Settings, selectedPlugin?: string): ModelEntrySpec[] => settings.models
  .filter((entry) => selectedPlugin === undefined || modelSwitchFamily(entry.plugin) === modelSwitchFamily(selectedPlugin))
  .map((entry) => {
    const plugin = BUILTIN_PLUGINS[entry.plugin] as PluginDefinition<unknown>;
    const effortLevels = effortLevelsFor(entry, plugin, settings);
    // A [models.x] entry is its own endpoint: its own base_url, its own key. One that
    // `[selected_model]` wrote from a provider keeps that provider's name and id.
    const info: ModelInfo = {
      ...(entry.source === undefined ? {} : { id: entry.source.model }),
      ...(effortLevels === undefined ? {} : { effortLevels }),
    };
    return {
      name: entry.name,
      provider: entry.source?.provider ?? hostOf(entry),
      description: entry.description,
      contextWindow: entry.contextWindow,
      plugin,
      config: entry.config,
      ...(Object.keys(info).length === 0 ? {} : { info }),
    };
  });

/**
 * The models each `[providers.x]` endpoint serves, for `/model`. The source plugin
 * does the fetching and keeps a cache, so an endpoint that is down costs a warning
 * at most; the key is the endpoint's own, resolved by the plugin from its env var.
 */
const modelSourceProvider = (entry: ProviderEntry) => ({
  name: entry.name,
  baseUrl: entry.baseUrl,
  plugin: BUILTIN_PLUGINS[entry.plugin] as PluginDefinition<unknown>,
  contextWindow: entry.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
  ...(entry.apiKey === undefined ? {} : { apiKey: entry.apiKey }),
  ...(entry.apiKeyEnv === undefined ? {} : { apiKeyEnv: entry.apiKeyEnv }),
  ...(entry.headers === undefined ? {} : { headers: entry.headers }),
  ...(entry.allow === undefined ? {} : { allow: entry.allow }),
  ...(entry.effortLevels === undefined ? {} : { effortLevels: entry.effortLevels }),
  ...(entry.effortLevelsByModel === undefined ? {} : { effortLevelsByModel: entry.effortLevelsByModel }),
  ...(entry.extra === undefined ? {} : { extra: entry.extra }),
});

const discoverySourceEntries = (dataDir: string, providers: readonly ProviderEntry[]): PluginEntry[] => {
  const bySource = new Map<string, ProviderEntry[]>();
  for (const entry of providers) {
    const source = entry.source ?? modelSourceHttp.name;
    const group = bySource.get(source);
    if (group === undefined) bySource.set(source, [entry]);
    else group.push(entry);
  }
  const entries: PluginEntry[] = [];
  for (const [source, group] of bySource) {
    const plugin = MODEL_SOURCE_PLUGINS[source];
    if (plugin === undefined) {
      throw new HarnessError('config_invalid', `providers.${group[0]?.name ?? '?'}.source: ${JSON.stringify(source)} is not a built-in model source`);
    }
    entries.push({
      plugin,
      config: { home: dataDir, providers: group.map(modelSourceProvider) },
    });
  }
  return entries;
};

const codexProxyConfig = (settings: Settings, cfg: Record<string, unknown>): { proxyUrl?: string } => {
  const proxyUrl = typeof settings.codexProxyUrl === 'string'
    ? settings.codexProxyUrl
    : typeof cfg.proxyUrl === 'string' ? cfg.proxyUrl : undefined;
  return proxyUrl === undefined ? {} : { proxyUrl };
};

export const discoveryPluginEntries = (dataDir: string, settings: Settings): PluginEntry[] => {
  // Selecting Codex must not remove the HTTP sources that let the user switch back.
  // Codex itself has its own /codex/models source below, not a generic GET /models.
  const httpPlugin = modelSwitchFamily(selectedModel(settings).plugin);
  const providers = (settings.providers ?? []).filter((entry) => entry.discover && modelSwitchFamily(entry.plugin) === httpPlugin);
  const entries = discoverySourceEntries(dataDir, providers);

  // Codex catalog source (`/codex/models`) registration.
  //
  // Default (auto_detect on): any local `codex login` state makes the full
  // account catalog available in /model with zero settings. The source fails
  // soft (expired/offline auth yields no entries) and is omitted when no auth
  // file exists, so users without Codex see no change.
  //
  // `[codex] auto_detect = false`: the login file is never probed and nothing
  // is auto-injected; only an explicit hand-written [models.*] codex table or
  // [providers.*] codex endpoint registers the source. A Codex entry synthesized
  // from a persisted `[selected_model] provider = "codex"` pair has `source`
  // set and is selection-only (e.g. the legacy opt-out compatibility fallback),
  // so it must not register discovery on its own.
  const codexModel = (settings.models ?? []).find((entry) => entry.plugin === modelCodexSubscription.name);
  const explicitCodexModel = (settings.models ?? []).some(
    (entry) => entry.plugin === modelCodexSubscription.name && entry.source === undefined,
  );
  const explicitCodexProvider = (settings.providers ?? []).some(
    (entry) => entry.plugin === modelCodexSubscription.name,
  );
  let hasCodexLogin = false;
  if (settings.codexAutoDetect !== false) {
    const codexAuthFile = codexModel ? (codexModel.config as Record<string, unknown>).authFile : undefined;
    hasCodexLogin = typeof codexAuthFile === 'string'
      ? existsSync(codexAuthFile)
      : existsSync(defaultCodexAuthPath());
  }
  if (explicitCodexModel || explicitCodexProvider || hasCodexLogin) {
    const cfg = (codexModel?.config ?? {}) as Record<string, unknown>;
    entries.push({
      plugin: codexModelSource as unknown as PluginDefinition<unknown>,
      config: {
        ...(typeof cfg.authFile === 'string' ? { authFile: cfg.authFile } : {}),
        ...(typeof cfg.baseUrl === 'string' ? { baseUrl: cfg.baseUrl } : {}),
        ...codexProxyConfig(settings, cfg),
      },
    });
  }
  return combineModelSources(entries);
};

/** Codex source config when the local login/explicit codex setup registers it. */
const codexDiscoveryEntry = (dataDir: string, settings: Settings): PluginEntry | undefined => {
  const codexModel = (settings.models ?? []).find((entry) => entry.plugin === modelCodexSubscription.name);
  const explicitCodexModel = (settings.models ?? []).some(
    (entry) => entry.plugin === modelCodexSubscription.name && entry.source === undefined,
  );
  const explicitCodexProvider = (settings.providers ?? []).some(
    (entry) => entry.plugin === modelCodexSubscription.name,
  );
  let hasCodexLogin = false;
  if (settings.codexAutoDetect !== false) {
    const authFile = codexModel ? (codexModel.config as Record<string, unknown>).authFile : undefined;
    hasCodexLogin = typeof authFile === 'string' ? existsSync(authFile) : existsSync(defaultCodexAuthPath());
  }
  if (!explicitCodexModel && !explicitCodexProvider && !hasCodexLogin) return undefined;
  const cfg = (codexModel?.config ?? {}) as Record<string, unknown>;
  return {
    plugin: codexModelSource as unknown as PluginDefinition<unknown>,
    config: {
      ...(typeof cfg.authFile === 'string' ? { authFile: cfg.authFile } : {}),
      ...(typeof cfg.baseUrl === 'string' ? { baseUrl: cfg.baseUrl } : {}),
      ...codexProxyConfig(settings, cfg),
    },
  };
};

/** Built-in HTTP source entry for one provider. */
const httpProviderEntry = (dataDir: string, settings: Settings, name: string): PluginEntry | undefined => {
  const provider = (settings.providers ?? []).find((entry) => entry.name === name);
  if (provider === undefined || !provider.discover) return undefined;
  const source = provider.source ?? modelSourceHttp.name;
  if (source !== modelSourceHttp.name) return undefined;
  return { plugin: modelSourceHttp, config: { home: dataDir, providers: [modelSourceProvider(provider)] } };
};

/**
 * Build the discovery entry for exactly one provider/tab. Used by manual reload so
 * `r` refetches only the active provider instead of every endpoint. Returns
 * `undefined` for providers without a built-in per-provider source (callers then
 * fall back to a full refresh).
 */
export const discoveryProviderEntry = (dataDir: string, settings: Settings, name: string): PluginEntry | undefined =>
  name === 'codex' ? codexDiscoveryEntry(dataDir, settings) : httpProviderEntry(dataDir, settings, name);

/** Map daemon [memory] settings into the memory-local plugin's strict config. */
export const memoryProfileConfig = (dataDir: string, settings: Settings) => {
  const userMaxChars = Math.max(100, Math.floor(settings.memory.maxSectionChars / 3));
  const projectMaxChars = Math.max(100, settings.memory.maxSectionChars - userMaxChars - 1000);
  return {
    dir: join(dataDir, 'memory'),
    mode: settings.memory.mode,
    useMemories: settings.memory.useMemories,
    registerTools: settings.memory.registerTools,
    maxSectionChars: settings.memory.maxSectionChars,
    userMaxChars,
    projectMaxChars,
    summaryMaxChars: settings.memory.consolidation.summaryMaxChars,
    redactSecrets: settings.memory.extraction.redactSecrets,
    maxSessionAgeDays: settings.memory.extraction.maxSessionAgeDays,
    minSessionIdleHours: settings.memory.extraction.minSessionIdleHours,
    maxSessionsPerTick: settings.memory.extraction.maxSessionsPerTick,
    maxRecords: settings.memory.consolidation.maxRecords,
    cooldownMs: settings.memory.consolidation.cooldownMinutes * 60_000,
    extraction: {
      enabled: settings.memory.extraction.enabled,
      minConfidence: settings.memory.extraction.minConfidence,
    },
    consolidation: { enabled: settings.memory.consolidation.enabled },
    // Either background phase turns the scheduler on; its tick checks each phase switch too.
    scheduler: { enabled: settings.memory.extraction.enabled || settings.memory.consolidation.enabled },
  };
};

/** Default profile built from ~/.unAgent/settings.toml: JSONL store under the data dir, client approvals. */
export const defaultProfile = (dataDir: string, settings: Settings): PluginEntry[] => [
  { plugin: storeJsonl, config: { dir: join(dataDir, 'sessions') } },
  { plugin: pluginStoreLocal, config: { dir: join(dataDir, 'plugins') } },
  { plugin: pluginRunnerNode },
  ...discoveryPluginEntries(dataDir, settings),
  mainModel(settings),
  { plugin: approvalClient, config: settings.approval },
  { plugin: userInput },
  { plugin: validatorAjv },
  { plugin: toolsFs },
  { plugin: toolsShell },
  { plugin: toolsWeb },
  { plugin: toolsPlan },
  { plugin: commandsCore },
  // Before packages-local: a package's .mcp.json servers are handed to the hub during its apply.
  {
    plugin: mcpClient,
    // Tools are synced per session into each session's private tool layer
    // (see session-mcp.ts); the hub/connections remain daemon-shared.
    config: { home: dataDir, syncTools: false, ...(settings.mcp === undefined ? {} : { servers: settings.mcp }) },
  },
  { plugin: packagesLocal, config: { home: dataDir } },
  { plugin: loopDefault, ...(settings.maxSteps === undefined ? {} : { config: { maxSteps: settings.maxSteps } }) },
  // Compaction context: same full-history projection as context-default until /compact writes a checkpoint.
  { plugin: compaction },
  { plugin: workspaceLocal, config: { ...settings.sandbox, taskDir: join(dataDir, 'tasks'), maxBackgroundProcesses: settings.backgroundTasks.maxShellProcesses } },
  { plugin: promptDefault, config: { home: dataDir } },
  // Global tool registration is off: the plugin's session/ready hook registers
  // memory tools per session from the fresh register_tools setting (via
  // pluginSettings), so a toggle applies to new sessions without a restart.
  { plugin: memoryLocal, config: { ...memoryProfileConfig(dataDir, settings), registerTools: false } },
  { plugin: multiagentDefault },
];

const isPluginDefinition = (value: unknown): value is PluginDefinition<unknown> =>
  typeof value === 'object' && value !== null && typeof (value as PluginDefinition<unknown>).name === 'string'
  && typeof (value as PluginDefinition<unknown>).apply === 'function'
  && typeof (value as PluginDefinition<unknown>).resolveConfig === 'function';

/**
 * `use` is a built-in name, or a path (starting with "." or "/") to a module
 * whose default export is a plugin. Plugins are trusted code chosen by the
 * operator who owns the profile file; nothing here comes from a model or client.
 */
const resolvePlugin = async (profilePath: string, use: unknown, index: number): Promise<PluginDefinition<unknown>> => {
  if (typeof use !== 'string') throw new HarnessError('config_invalid', `${profilePath}: plugins[${index}].use must be a string`);
  if (!use.startsWith('.') && !use.startsWith('/')) {
    const builtin = BUILTIN_PLUGINS[use];
    if (builtin === undefined) throw new HarnessError('config_invalid', `${profilePath}: plugins[${index}].use "${use}" is not a built-in plugin`);
    return builtin;
  }
  const module = (await import(pathToFileURL(resolve(dirname(profilePath), use)).href)) as { default?: unknown };
  if (!isPluginDefinition(module.default)) {
    throw new HarnessError('config_invalid', `${profilePath}: ${use} must default-export a plugin with name, resolveConfig and apply`);
  }
  return module.default;
};

/** Profile file: `{ "plugins": [{ "use": "tools-fs" }, { "use": "./my-plugin.ts", "config": {} }] }`. */
export const loadProfileFile = async (path: string): Promise<PluginEntry[]> => {
  const parsed = JSON.parse(await readFile(path, 'utf8')) as { plugins?: { use?: unknown; config?: unknown }[] };
  if (!Array.isArray(parsed.plugins)) throw new HarnessError('config_invalid', `${path}: "plugins" must be an array`);
  const entries: PluginEntry[] = [];
  for (const [index, entry] of parsed.plugins.entries()) {
    entries.push({ plugin: await resolvePlugin(path, entry.use, index), config: entry.config });
  }
  return entries;
};
