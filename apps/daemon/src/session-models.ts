import type { DiscoveredModel, ModelDirectory, ModelProviderStatus, ModelProviderReport } from '@unagent/contracts';
import { createModelDirectory, loadPlugins, mergeModelEntries, type Scope, type SessionModelResolution } from '@unagent/kernel';
import { applyEnvOverrides, loadSettings, type Settings } from './settings.ts';
import { discoveryPluginEntries, discoveryProviderEntry, modelEntries } from './profile.ts';
import { selectedModel } from './model-settings.ts';

interface ResolveArgs {
  scope: Scope;
  isNew: boolean;
}

/** Discovery results are reused across sessions for a short window so creating a
 * session never hammers an endpoint or waits on every provider. */
const DISCOVERY_TTL_MS = 60_000;

/**
 * Builds a fresh model source from the current `[providers]` and lists it. The
 * source plugin is stateless beyond its config/cache file, so it runs in a
 * short-lived fork that is disposed immediately. Any failure yields no
 * discovered models (the explicit entries still work).
 */
interface ProviderState {
  name: string;
  state: ModelProviderStatus['state'];
  models: DiscoveredModel[];
  error?: string;
  stale?: boolean;
  updatedAt?: number;
}

/** Loads discovery plugins and returns per-provider reports (parallel inside the sources). */
const fetchReports = async (profileScope: Scope, entries: ReturnType<typeof discoveryPluginEntries>): Promise<ModelProviderReport[]> => {
  if (entries.length === 0) return [];
  const fork = profileScope.fork('model-discovery');
  try {
    await loadPlugins(fork, entries);
    const source = fork.get('modelSource');
    if (typeof source.listReports === 'function') return await source.listReports();
    const models = await source.list();
    const byProvider = new Map<string, DiscoveredModel[]>();
    for (const model of models) {
      const list = byProvider.get(model.provider) ?? [];
      list.push(model);
      byProvider.set(model.provider, list);
    }
    return [...byProvider.entries()].map(([provider, list]) => ({ provider, models: list }));
  } finally {
    await fork.dispose();
  }
};

/** Reads and caches provider discovery for the model directory and agent catalog. */
export interface ModelDiscovery {
  readSettings(): Promise<Settings | undefined>;
  /** Lists discovered models, cached for the TTL unless `force`. */
  discover(scope: Scope, force?: boolean): Promise<DiscoveredModel[]>;
  /** Last-known per-provider statuses (including seeded `loading` rows). */
  statuses(): ModelProviderStatus[];
  /** All models currently held in per-provider state. */
  snapshotModels(): DiscoveredModel[];
  /** Seed loading rows and start a background refresh (resolves once rows are seeded). */
  ensure(scope: Scope): Promise<void>;
  /** Force-refresh one provider/tab and return its settled status. */
  refreshProvider(scope: Scope, name: string): Promise<ModelProviderStatus>;
}

export const createModelDiscovery = (settingsFile: string, dataDir: string): ModelDiscovery => {
  let cache: { key: string; at: number; models: DiscoveredModel[] } | undefined;
  let inflight: Promise<DiscoveredModel[]> | undefined;
  const states = new Map<string, ProviderState>();

  const readSettings = async (): Promise<Settings | undefined> => {
    const loaded = await loadSettings(settingsFile);
    if (loaded.status === 'created') return undefined;
    return applyEnvOverrides(loaded.settings, process.env);
  };

  const statusOf = (state: ProviderState): ModelProviderStatus => ({
    name: state.name,
    state: state.state,
    modelCount: state.models.length,
    ...(state.error === undefined ? {} : { error: state.error }),
    ...(state.stale === undefined ? {} : { stale: state.stale }),
    ...(state.updatedAt === undefined ? {} : { updatedAt: state.updatedAt }),
  });

  const statuses = (): ModelProviderStatus[] => [...states.values()].map(statusOf);
  const snapshotModels = (): DiscoveredModel[] => [...states.values()].flatMap((state) => state.models);

  const applyReports = (reports: readonly ModelProviderReport[]): DiscoveredModel[] => {
    const now = Date.now();
    const applied: DiscoveredModel[] = [];
    for (const report of reports) {
      states.set(report.provider, {
        name: report.provider,
        state: report.error !== undefined ? 'error' : 'ready',
        models: report.models,
        ...(report.error === undefined ? {} : { error: report.error }),
        ...(report.stale === undefined ? {} : { stale: report.stale }),
        updatedAt: now,
      });
      applied.push(...report.models);
    }
    return applied;
  };

  const seedLoading = (settings: Settings): void => {
    const names = new Set<string>(settings.providers?.filter((provider) => provider.discover).map((provider) => provider.name) ?? []);
    names.add('codex');
    for (const name of names) {
      if (discoveryProviderEntry(dataDir, settings, name) === undefined) continue;
      // Only seed providers we have no state for; never regress ready/error while
      // a later poll/sync runs. Explicit reload sets `loading` itself.
      if (states.has(name)) continue;
      states.set(name, { name, state: 'loading', models: [] });
    }
  };

  const runFull = async (scope: Scope, settings: Settings): Promise<DiscoveredModel[]> => {
    const entries = discoveryPluginEntries(dataDir, settings);
    const reports = await fetchReports(scope.parent ?? scope, entries);
    const models = applyReports(reports);
    cache = { key: JSON.stringify(settings.providers ?? []), at: Date.now(), models };
    return models;
  };

  const discover = async (scope: Scope, force = false): Promise<DiscoveredModel[]> => {
    const settings = await readSettings();
    if (settings === undefined) return [];
    const key = JSON.stringify(settings.providers ?? []);
    const fresh = cache !== undefined
      && cache.key === key
      && Date.now() - cache.at < DISCOVERY_TTL_MS;
    if (!force && fresh && cache !== undefined) return cache.models;
    if (!force && inflight !== undefined) return inflight;
    seedLoading(settings);
    const job = runFull(scope, settings)
      .catch(() => cache?.models ?? snapshotModels())
      .finally(() => {
        inflight = undefined;
      });
    inflight = job;
    return job;
  };

  const ensure = async (scope: Scope): Promise<void> => {
    const settings = await readSettings();
    if (settings === undefined) return;
    seedLoading(settings);
    void discover(scope, false).catch(() => undefined);
  };

  const errorStatus = (name: string, previous: ProviderState | undefined, error: unknown): ModelProviderStatus => {
    const reason = error instanceof Error && error.message ? error.message : String(error);
    const next: ProviderState = {
      name,
      state: 'error',
      models: previous?.models ?? [],
      error: reason,
      ...(previous?.stale === undefined ? {} : { stale: previous.stale }),
      updatedAt: Date.now(),
    };
    states.set(name, next);
    return statusOf(next);
  };

  const refreshProvider = async (scope: Scope, name: string): Promise<ModelProviderStatus> => {
    const settings = await readSettings();
    if (settings === undefined) return { name, state: 'error', modelCount: 0, error: 'settings could not be read' };
    const entry = discoveryProviderEntry(dataDir, settings, name);
    if (entry === undefined) {
      await discover(scope, true);
      return statuses().find((item) => item.name === name) ?? { name, state: 'ready', modelCount: 0 };
    }
    const previous = states.get(name);
    states.set(name, { name, state: 'loading', models: previous?.models ?? [] });
    try {
      const reports = await fetchReports(scope.parent ?? scope, [entry]);
      const report = reports.find((item) => item.provider === name) ?? reports[0];
      if (report !== undefined) applyReports([report]);
      const current = states.get(name);
      return current ? statusOf(current) : { name, state: 'ready', modelCount: 0 };
    } catch (error) {
      return errorStatus(name, previous, error);
    }
  };

  return { readSettings, discover, statuses, snapshotModels, ensure, refreshProvider };
};

/**
 * Builds a fresh model directory for a session from the current settings file,
 * so newly added `[models.*]` entries, `[providers]` discovery endpoints and a
 * changed `[selected_model]` apply to new sessions without a daemon restart.
 * The directory is bound to the session scope; its provider forks are disposed
 * with the session.
 *
 * Only a genuinely new session shadows `model` with the fresh selection. Resume
 * keeps the startup/profile model (the log pins the conversation), and a
 * composition subagent that already owns `model` is left untouched.
 */
export const createSessionModelResolver = (
  settingsFile: string,
  dataDir: string,
  discovery: ModelDiscovery = createModelDiscovery(settingsFile, dataDir),
) => {
  const entriesFor = async (scope: Scope, forceDiscovery = false) => {
    const settings = await discovery.readSettings();
    if (settings === undefined) return undefined;
    const chosen = selectedModel(settings);
    const explicit = modelEntries(settings, chosen.plugin);
    const discovered = await discovery.discover(scope, forceDiscovery);
    return { settings, chosen, entries: mergeModelEntries(explicit, discovered), hasProviders: (settings.providers ?? []).some((p) => p.discover) };
  };

  // Non-network rebuild from the latest background snapshot; kicks discovery off.
  const peekEntries = async (scope: Scope) => {
    await discovery.ensure(scope);
    const settings = await discovery.readSettings();
    if (settings === undefined) return [];
    const chosen = selectedModel(settings);
    const explicit = modelEntries(settings, chosen.plugin);
    return mergeModelEntries(explicit, discovery.snapshotModels());
  };

  return async ({ scope, isNew }: ResolveArgs): Promise<SessionModelResolution | undefined> => {
    const built = await entriesFor(scope);
    if (built === undefined) return undefined;
    const { chosen, entries, hasProviders } = built;
    if (entries.length === 0 && !hasProviders) return undefined;

    const directory: ModelDirectory = createModelDirectory(
      scope,
      entries,
      hasProviders
        ? async () => {
            const next = await entriesFor(scope, true);
            return next === undefined ? entries : next.entries;
          }
        : undefined,
      {
        peek: () => peekEntries(scope),
        providerStatuses: () => discovery.statuses(),
        refreshProvider: (name) => discovery.refreshProvider(scope, name),
      },
    );

    if (isNew && !scope.ownsService('model')) {
      // Fail closed: an invalid fresh selection rejects session creation rather
      // than silently running the startup model.
      const opened = await directory.open(chosen.name);
      scope.provide('model', opened.provider);
    }

    return { directory, defaultModel: chosen.name };
  };
};
