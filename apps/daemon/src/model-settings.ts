import { HarnessError, modelKeyFor, type PluginDefinition } from '@unagent/contracts';
import { DEFAULT_MODEL_PLUGIN, readProviders, readSelectedProvider, type ProviderEntry } from './provider-settings.ts';

/** Used only when settings.toml omits context_window; the file's explicit value always wins. */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000;
export const PLACEHOLDER_KEY = 'replace-with-your-key';
const DEFAULT_PLUGIN = DEFAULT_MODEL_PLUGIN;
// Only hand-written aliases use this rule; discovery uses modelKeyFor(provider, rawId).
const NAME = /^[a-z][a-z0-9-]*$/;
/** Keys of a [models.<name>] table that are not the plugin's own config. */
const OWN_KEYS = new Set(['plugin', 'description', 'context_window', 'effort_levels']);

/** One `[models.<name>]` table: the same shape whatever plugin serves the model. */
export interface ModelEntry {
  name: string;
  /** A built-in plugin that provides `model`, e.g. "model-openai-compat" or "model-anthropic". */
  plugin: string;
  /** What it is good at; the main agent reads it when it picks a model for a collaborating agent. */
  description: string;
  /** Requests estimated above this many prompt tokens fail instead of being sent. */
  contextWindow: number;
  /** Thinking-effort levels declared for this hand-written model when discovery has none. */
  effortLevels?: string[];
  /** The plugin's own config with camelCase keys; the plugin validates it at startup. */
  config: Record<string, unknown>;
  /** Set when `[selected_model]` named a provider and a model id rather than a `[models.x]` table. */
  source?: { provider: string; model: string };
}

const fail = (file: string, message: string): never => {
  throw new HarnessError('config_invalid', `${file}: ${message}`);
};

const table = (file: string, value: unknown, path: string): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(file, `[${path}] must be a table`);
  return value as Record<string, unknown>;
};

/** snake_case keys of the file to the camelCase keys plugins read; nested tables (headers) are kept as they are. */
const camel = (key: string): string => key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());

export const readContextWindow = (file: string, value: unknown, path: string): number => {
  const window = value ?? DEFAULT_CONTEXT_WINDOW;
  if (typeof window !== 'number' || !Number.isInteger(window) || window < 1_000) fail(file, `${path}.context_window must be an integer of at least 1000`);
  return window as number;
};

/** Parses `200000`, `200k`, `200K`, `1M`, or `1m` into tokens. */
export const parseContextWindowTokens = (value: unknown, source = 'context window'): number => {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 1_000) {
      throw new HarnessError('config_invalid', `${source} must be an integer of at least 1000`);
    }
    return value;
  }
  if (typeof value !== 'string') {
    throw new HarnessError('config_invalid', `${source} must be a number, e.g. 200k or 1M`);
  }
  const match = /^\s*(\d+(?:\.\d+)?)\s*(k|m)?\s*$/i.exec(value.trim());
  if (match === null) {
    throw new HarnessError('config_invalid', `${source} must be a number, e.g. 200k or 1M`);
  }
  const amount = Number(match[1]);
  const suffix = match[2]?.toLowerCase();
  const multiplier = suffix === 'k' ? 1_000 : suffix === 'm' ? 1_000_000 : 1;
  const tokens = Math.round(amount * multiplier);
  if (!Number.isInteger(tokens) || tokens < 1_000) {
    throw new HarnessError('config_invalid', `${source} must be at least 1000 tokens`);
  }
  return tokens;
};

/** Startup env override for the selected model's window. */
export const envContextWindow = (env: NodeJS.ProcessEnv): number | undefined => {
  const raw = env.UNAGENT_CONTEXT_WINDOW ?? env.UNAGENT_MODEL_CONTEXT_WINDOW;
  return raw === undefined ? undefined : parseContextWindowTokens(raw, 'UNAGENT_CONTEXT_WINDOW');
};

/** Startup env override for the auto-compaction trigger ratio. */
export const envTriggerRatio = (env: NodeJS.ProcessEnv): number | undefined => {
  const raw = env.UNAGENT_COMPACTION_TRIGGER_RATIO ?? env.UNAGENT_TRIGGER_RATIO;
  if (raw === undefined) return undefined;
  const ratio = Number(raw);
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    throw new HarnessError('config_invalid', `UNAGENT_COMPACTION_TRIGGER_RATIO must be between 0 and 1: ${raw}`);
  }
  return ratio;
};

/** Applies one-off model endpoint/key/window env overrides to the selected entry. */
export const applySelectedModelEnv = (
  entry: ModelEntry,
  env: NodeJS.ProcessEnv,
  contextWindow: number | undefined,
): ModelEntry => {
  const config = { ...entry.config };
  if (env.UNAGENT_MODEL_BASE_URL) config.baseUrl = env.UNAGENT_MODEL_BASE_URL;
  if (env.UNAGENT_MODEL) config.model = env.UNAGENT_MODEL;
  if (env.UNAGENT_API_KEY_ENV) {
    config.apiKeyEnv = env.UNAGENT_API_KEY_ENV;
    delete config.apiKey;
  }
  return { ...entry, config, ...(contextWindow === undefined ? {} : { contextWindow }) };
};

const readSelectedContextWindow = (file: string, raw: unknown): number | undefined => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const value = (raw as Record<string, unknown>).context_window;
  if (value === undefined) return undefined;
  return readContextWindow(file, value, 'selected_model');
};

const readSelectedTriggerRatio = (file: string, raw: unknown): number | undefined => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const value = (raw as Record<string, unknown>).trigger_ratio;
  if (value === undefined) return undefined;
  if (typeof value !== 'number') {
    return fail(file, 'selected_model.trigger_ratio must be a number between 0 and 1');
  }
  const ratio = value;
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    return fail(file, 'selected_model.trigger_ratio must be a number between 0 and 1');
  }
  return ratio;
};

const readPlugin = (file: string, entry: Record<string, unknown>, path: string, builtins: Record<string, PluginDefinition<unknown>>): string => {
  const plugin = entry.plugin ?? DEFAULT_PLUGIN;
  if (typeof plugin !== 'string' || builtins[plugin] === undefined) fail(file, `${path}.plugin: ${JSON.stringify(plugin)} is not a built-in plugin`);
  if (builtins[plugin as string]?.provides?.includes('model') !== true) fail(file, `${path}.plugin: "${String(plugin)}" does not provide a model`);
  return plugin as string;
};

const readEntry = (file: string, name: string, raw: unknown, builtins: Record<string, PluginDefinition<unknown>>): ModelEntry => {
  const path = `models.${name}`;
  if (!NAME.test(name)) fail(file, `[${path}]: model names are lowercase letters, digits and dashes`);
  const entry = table(file, raw, path);
  const plugin = readPlugin(file, entry, path, builtins);
  if (entry.description !== undefined && typeof entry.description !== 'string') fail(file, `${path}.description must be text`);
  if (entry.api_key === PLACEHOLDER_KEY) {
    fail(file, `set ${path}.api_key to your API key (or replace that line with api_key_env = "ENV_VAR_NAME"), then run \`pnpm tui\` again`);
  }
  const config: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) if (!OWN_KEYS.has(key)) config[camel(key)] = value;
  const levels = entry.effort_levels;
  if (levels !== undefined && (!Array.isArray(levels) || levels.some((item) => typeof item !== 'string' || item === ''))) {
    fail(file, `${path}.effort_levels must be a list of non-empty strings`);
  }
  return {
    name,
    plugin,
    description: (entry.description as string | undefined) ?? '',
    contextWindow: readContextWindow(file, entry.context_window, path),
    ...(Array.isArray(levels) ? { effortLevels: levels as string[] } : {}),
    config,
  };
};

/** `[selected_model] name = "x"`, or the shorter `selected_model = "x"` at the top of the file. */
const readSelected = (file: string, raw: unknown): string | undefined => {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string' && raw !== '') return raw;
  const name = table(file, raw, 'selected_model').name;
  if (typeof name !== 'string' || name === '') fail(file, 'selected_model.name must name one of the [models.<name>] tables');
  return name as string;
};

/**
 * `[selected_model] reasoning_effort = "high"`: the effort fresh top-level sessions
 * start with. Absent (or the inline string form) leaves the endpoint/plugin default.
 * The level is not checked against the ladder here: discovery may be offline, and
 * `/model <name> <effort>` performs ladder validation for live switches.
 */
const readSelectedEffort = (file: string, raw: unknown): string | undefined => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const effort = (raw as Record<string, unknown>).reasoning_effort;
  if (effort === undefined) return undefined;
  if (typeof effort !== 'string' || effort === '') fail(file, 'selected_model.reasoning_effort must be a non-empty string');
  return effort as string;
};

/** The `[models.x]` entry a `[selected_model] provider + model` pair means: the endpoint's config, one model id. */
export const entryFromProvider = (provider: ProviderEntry, id: string): ModelEntry => ({
  name: modelKeyFor(provider.name, id),
  plugin: provider.plugin,
  description: '',
  contextWindow: provider.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
  source: { provider: provider.name, model: id },
  config: {
    baseUrl: provider.baseUrl,
    model: id,
    ...(provider.extra ?? {}),
    ...(provider.apiKey === undefined ? {} : { apiKey: provider.apiKey }),
    ...(provider.apiKeyEnv === undefined ? {} : { apiKeyEnv: provider.apiKeyEnv }),
    ...(provider.headers === undefined ? {} : { headers: provider.headers }),
  },
});

/**
 * The model an earlier `[model]` table means. It was written before models became a
 * list, so it is the selection as well as the definition, and needs no
 * `[selected_model]`; a `[models.<name>]` table is only one of the models to choose
 * from, so the file has to say which one the main agent runs.
 */
const legacySelection = (file: string, legacy: ModelEntry | undefined): string => legacy === undefined
  ? fail(file, '[selected_model] is required: [models.<name>] tables only list the models /model may switch to; add e.g. [selected_model] name = "a"')
  : legacy.name;

/**
 * `[models.<name>]` tables and `[selected_model]`, the model the main agent
 * runs on. An earlier `[model]` table still works: it is passed in as
 * `legacy` and becomes the model named "default".
 *
 * `virtualProviders` resolves a persisted `[selected_model] provider + model`
 * pair to a built-in endpoint (e.g. the legacy `codex` selection under
 * `[codex] auto_detect = false`). It participates only in selection
 * resolution and is never returned as a configured provider, so it cannot
 * trigger discovery.
 */
export const readModels = (
  file: string,
  root: Record<string, unknown>,
  builtins: Record<string, PluginDefinition<unknown>>,
  legacy?: ModelEntry,
  virtualProviders: readonly ProviderEntry[] = [],
): {
  models: ModelEntry[];
  selectedModel: string;
  selectedEffort?: string;
  selectedContextWindow?: number;
  selectedTriggerRatio?: number;
  providers: ProviderEntry[];
} => {
  const models = Object.entries(root.models === undefined ? {} : table(file, root.models, 'models')).map(([name, raw]) => readEntry(file, name, raw, builtins));
  const providers = readProviders(file, root.providers, builtins);
  const selectedEffort = readSelectedEffort(file, root.selected_model);
  const selectedContextWindow = readSelectedContextWindow(file, root.selected_model);
  const selectedTriggerRatio = readSelectedTriggerRatio(file, root.selected_model);
  if (legacy !== undefined) {
    if (models.some((model) => model.name === legacy.name)) fail(file, `[model] and [models.${legacy.name}] both define the "${legacy.name}" model; keep one`);
    models.unshift(legacy);
  }
  // `[selected_model] provider + model` names a model the endpoint serves; its entry is the
  // endpoint's config, so the main agent can run it without a hand-written [models.x] table.
  const named = readSelectedProvider(file, root.selected_model);
  let selectedModel: string;
  if (named !== null) {
    const provider = providers.find((item) => item.name === named.provider)
      ?? virtualProviders.find((item) => item.name === named.provider);
    if (provider === undefined) {
      throw new HarnessError('config_invalid', `${file}: selected_model.provider "${named.provider}" is not a [providers.<name>] table`);
    }
    const entry = entryFromProvider(provider, named.model);
    if (!models.some((model) => model.name === entry.name)) models.push(entry);
    selectedModel = entry.name;
  } else {
    if (models.length === 0) {
      fail(file, 'no model is configured: add [providers.<name>] + [selected_model] provider/model, or a [models.<name>] table plus [selected_model]');
    }
    const selected = readSelected(file, root.selected_model) ?? legacySelection(file, legacy);
    if (!models.some((model) => model.name === selected)) {
      fail(file, `selected_model "${selected}" is not one of the configured models: ${models.map((model) => model.name).join(', ')}`);
    }
    selectedModel = selected;
  }
  const result: ReturnType<typeof readModels> = { models, providers, selectedModel };
  if (selectedEffort !== undefined) result.selectedEffort = selectedEffort;
  if (selectedContextWindow !== undefined) result.selectedContextWindow = selectedContextWindow;
  if (selectedTriggerRatio !== undefined) result.selectedTriggerRatio = selectedTriggerRatio;
  return result;
};

/** The entry the main agent runs on. */
export const selectedModel = (settings: {
  models: readonly ModelEntry[];
  selectedModel: string;
  selectedContextWindow?: number;
}): ModelEntry => {
  const entry = settings.models.find((model) => model.name === settings.selectedModel);
  if (entry === undefined) throw new HarnessError('config_invalid', `selected_model "${settings.selectedModel}" is not configured`);
  return settings.selectedContextWindow === undefined
    ? entry
    : { ...entry, contextWindow: settings.selectedContextWindow };
};

/** True when a model has its key written in the file. */
export const hasInlineKey = (models: readonly ModelEntry[]): boolean => models.some((model) => model.config.apiKey !== undefined);
