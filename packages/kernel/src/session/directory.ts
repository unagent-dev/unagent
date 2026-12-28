import { HarnessError, type DiscoveredModel, type ModelChoice, type ModelDirectory, type ModelInfo, type ModelProviderStatus, type OpenedModel, type PluginDefinition, type SessionEvent } from '@unagent/contracts';
import { loadPlugins } from '../host/plugin-host.ts';
import type { Scope } from '../host/scope.ts';

/** One model the daemon may run: what the settings file said, plus the plugin that serves it. */
export interface ModelEntrySpec {  name: string;
  /** The endpoint it belongs to; every model of one endpoint shares it, and its key. */
  provider: string;
  description: string;
  contextWindow: number;
  plugin: PluginDefinition<unknown>;
  config?: unknown;
  info?: ModelInfo;
}

/**
 * Explicit `[models.x]` entries first, then what the endpoints serve. An explicit
 * entry wins a name clash: it is the operator saying which config that name means.
 */
const endpointOf = (entry: { config?: unknown; info?: ModelInfo }): { baseUrl: string | undefined; model: string | undefined } => {
  const config = (entry.config ?? null) as { baseUrl?: unknown; model?: unknown } | null;
  return {
    baseUrl: typeof config?.baseUrl === 'string' ? config.baseUrl.replace(/\/+$/, '') : undefined,
    model: entry.info?.id ?? (typeof config?.model === 'string' ? config.model : undefined),
  };
};

/** Same endpoint and model id, so its discovered info (effort ladder, limits) really describes this entry. */
const sameEndpoint = (a: ModelEntrySpec, b: DiscoveredModel): boolean => {
  const left = endpointOf(a);
  const right = endpointOf(b);
  return left.baseUrl !== undefined && left.baseUrl === right.baseUrl && left.model !== undefined && left.model === right.model;
};

export const mergeModelEntries = (explicit: readonly ModelEntrySpec[], discovered: readonly DiscoveredModel[]): ModelEntrySpec[] => {
  const byName = new Map(discovered.map((model) => [model.name, model]));
  // An entry `[selected_model] provider + model` wrote has no window of its own — the
  // operator never typed one — so the endpoint's answer replaces the placeholder. A
  // hand-written `[models.x]` keeps its `context_window`, which may be a deliberate cap.
  // The endpoint's info (effort ladder etc.) is merged in both cases when it describes
  // the same endpoint+model id, even if the operator also wrote a table for that name.
  const out = explicit.map((entry) => {
    const named = byName.get(entry.name);
    const served = named !== undefined && sameEndpoint(entry, named)
      ? named
      : discovered.find((model) => sameEndpoint(entry, model));
    if (served === undefined) return entry;
    return {
      ...entry,
      contextWindow: entry.info?.id === undefined ? entry.contextWindow : served.contextWindow,
      info: { ...served.info, ...entry.info },
    };
  });
  const seen = new Set(explicit.map((entry) => entry.name));
  for (const model of discovered) {
    if (seen.has(model.name)) continue;
    seen.add(model.name);
    out.push({
      name: model.name, provider: model.provider, description: model.description,
      contextWindow: model.contextWindow, plugin: model.plugin, config: model.config,
      ...(model.info === undefined ? {} : { info: model.info }),
    });
  }
  return out;
};

const choiceOf = (entry: ModelEntrySpec): ModelChoice => ({
  name: entry.name,
  provider: entry.provider,
  description: entry.description,
  contextWindow: entry.contextWindow,
  ...(entry.info === undefined ? {} : { info: entry.info }),
});

/** Loads one model's plugin in a scope of its own, so its provider lives as long as the directory. */
const openEntry = async (scope: Scope, entry: ModelEntrySpec): Promise<OpenedModel> => {
  const holder = scope.fork(`model/${entry.name}`);
  try {
    await loadPlugins(holder, [{ plugin: entry.plugin, ...(entry.config === undefined ? {} : { config: entry.config }) }]);
    const provider = holder.get('model');
    if (typeof provider.stream !== 'function') {
      throw new HarnessError('contract_violation', `model "${entry.name}": ${entry.plugin.name} did not provide a model`);
    }
    return { choice: choiceOf(entry), provider };
  } catch (error) {
    await holder.dispose();
    throw error;
  }
};

/**
 * The models the daemon may run. A provider is loaded the first time a session
 * asks for it and then shared, because `ModelProvider` is stateless: every
 * request is rebuilt from the session log. `scope` owns the loaded plugins, so
 * disposing it closes them; disposing a failed load lets the next attempt retry.
 */
const indexEntries = (entries: readonly ModelEntrySpec[]): { byName: Map<string, ModelEntrySpec>; choices: ModelChoice[] } => {
  const byName = new Map<string, ModelEntrySpec>();
  for (const entry of entries) {
    if (byName.has(entry.name)) throw new HarnessError('config_invalid', `two models are named "${entry.name}"`);
    byName.set(entry.name, entry);
  }
  return { byName, choices: entries.map(choiceOf) };
};

export interface ModelDirectoryHooks {
  /** Rebuild entries from the latest cached discovery snapshot (no network). */
  peek?: () => Promise<readonly ModelEntrySpec[]>;
  providerStatuses?: () => readonly ModelProviderStatus[];
  refreshProvider?: (name: string) => Promise<ModelProviderStatus>;
}

/** A per-session model directory plus the name of the model a fresh session runs. */
export interface SessionModelResolution {
  directory: ModelDirectory;
  defaultModel?: string;
}

export const createModelDirectory = (
  scope: Scope,
  entries: readonly ModelEntrySpec[],
  reload?: () => Promise<readonly ModelEntrySpec[]>,
  hooks: ModelDirectoryHooks = {},
): ModelDirectory => {
  let index = indexEntries(entries);
  const opened = new Map<string, Promise<OpenedModel>>();
  let refreshing: Promise<void> | undefined;

  const applyEntries = async (next: readonly ModelEntrySpec[]): Promise<void> => {
    index = indexEntries(next);
  };

  const refresh = (): Promise<void> => {
    if (reload === undefined) return Promise.resolve();
    if (refreshing !== undefined) return refreshing;
    refreshing = (async () => {
      try {
        await applyEntries(await reload());
      } catch {
        // Discovery is fail-soft: keep the last good directory on a transient error.
      }
    })().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  };

  const sync = async (): Promise<void> => {
    if (hooks.peek === undefined) return;
    try {
      await applyEntries(await hooks.peek());
    } catch {
      // A snapshot rebuild failure keeps the current index.
    }
  };

  return {
    list: () => index.choices,
    refresh,
    sync,
    providerStatuses: hooks.providerStatuses,
    refreshProvider: hooks.refreshProvider === undefined
      ? undefined
      : async (name) => {
          const status = await hooks.refreshProvider!(name);
          await sync();
          return status;
        },
    open(name) {
      const entry = index.byName.get(name);
      if (entry === undefined) {
        const known = index.choices.map((choice) => choice.name).join(', ');
        throw new HarnessError('model_unknown', `there is no model named "${name}"${known === '' ? '' : `; available: ${known}`}`);
      }
      const existing = opened.get(name);
      // Reuse the provider, but describe it with the latest discovery metadata.
      if (existing !== undefined) return existing.then((opened) => ({ ...opened, choice: choiceOf(entry) }));
      const promise = openEntry(scope, entry);
      opened.set(name, promise);
      promise.catch(() => opened.delete(name));
      return promise;
    },
  };
};

/** The tool presentation the session last selected; undefined means the native default. */
export const latestPresentation = (events: readonly SessionEvent[]): 'native' | 'code' | 'auto' | undefined => {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'presentation/changed') return event.presentation;
  }
  return undefined;
};

/**
 * Presentation a session starts with: a logged `/code` choice wins on replay,
 * then the operator `default_presentation` seed, then the native default.
 */
export const initialPresentation = (
  events: readonly SessionEvent[],
  seeded?: 'native' | 'code' | 'auto',
): 'native' | 'code' | 'auto' => latestPresentation(events) ?? seeded ?? 'native';

/** The model, provider and optional effort the session last switched to, from its log; null when it never changed. */
export const latestModel = (
  events: readonly SessionEvent[],
): { model: string; provider?: string; effort?: string | null; contextWindow?: number } | null => {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'model/changed') {
      return {
        model: event.model,
        ...(event.provider === undefined ? {} : { provider: event.provider }),
        ...(event.effort === undefined ? {} : { effort: event.effort }),
        ...(event.contextWindow === undefined ? {} : { contextWindow: event.contextWindow }),
      };
    }
  }
  return null;
};
