import {
  EMPTY_CATALOG,
  HarnessError,
  type CatalogItem,
  type PluginEntry,
  type AgentCatalogView,
  type AgentProfileSpec,
  type SessionId,
} from '@unagent/contracts';
import { loadPlugins } from '../host/plugin-host.ts';
import type { Scope } from '../host/scope.ts';
import { createToolRegistry } from '../tools/registry.ts';

/** A model a subagent may run on: one plugin that provides `model`, configured by the operator. */
export interface CatalogModel extends CatalogItem {
  plugin: PluginEntry;
}

/** Plugins that add tools (and stage hooks) to a subagent. */
export interface CatalogCapability extends CatalogItem {
  plugins: PluginEntry[];
}

export interface CatalogPreset extends CatalogItem {
  model?: string;
  add?: string[];
  prompt?: string;
  /** Spawning exactly this preset (a role prompt may be added) needs no approval. */
  trusted?: boolean;
}

/** The operator's catalog. Only names reach the model; plugins and their config stay here. */
export interface AgentCatalog {
  models?: CatalogModel[];
  capabilities?: CatalogCapability[];
  presets?: CatalogPreset[];
}

/** A spec checked against the catalog. */
export interface Composition {
  /** As requested; logged in session/created so resume can rebuild the scope. */
  spec: AgentProfileSpec;
  model: CatalogModel | null;
  add: CatalogCapability[];
  prompt: string | null;
  /** True when the child gets a model or tools its parent does not have, and no trusted preset covers that. */
  expands: boolean;
  /** For displays, e.g. "claude-opus-5-5 +web". */
  label: string;
}

const MAX_PROMPT = 8_000;
const violation = (message: string): HarnessError => new HarnessError('contract_violation', message);
const invalid = (message: string): HarnessError => new HarnessError('config_invalid', message);

const names = (items: readonly CatalogItem[]): string => (items.length === 0 ? 'none' : items.map((item) => item.name).join(', '));

const find = <T extends CatalogItem>(items: readonly T[], name: string, kind: string): T => {
  const item = items.find((entry) => entry.name === name);
  if (item === undefined) throw violation(`no ${kind} named "${name}" in the subagent catalog; available: ${names(items)}`);
  return item;
};

const readSpec = (raw: unknown): AgentProfileSpec => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw violation('profile must be an object');
  const spec = raw as Record<string, unknown>;
  for (const key of ['preset', 'model', 'prompt'] as const) {
    if (spec[key] !== undefined && typeof spec[key] !== 'string') throw violation(`profile.${key} must be a string`);
  }
  if (spec.add !== undefined && (!Array.isArray(spec.add) || spec.add.some((name) => typeof name !== 'string'))) throw violation('profile.add must be a list of capability names');
  if (typeof spec.prompt === 'string' && spec.prompt.length > MAX_PROMPT) throw violation(`profile.prompt is longer than ${MAX_PROMPT} characters`);
  return spec as AgentProfileSpec;
};

/** True when the spec asks for no more than a trusted preset gives (a role prompt may be added). */
const coveredByTrusted = (preset: CatalogPreset | null, spec: AgentProfileSpec): boolean => {
  if (preset?.trusted !== true) return false;
  if (spec.model !== undefined && spec.model !== preset.model) return false;
  return (spec.add ?? []).every((name) => preset.add?.includes(name) === true);
};

/**
 * The catalog after its plugins were loaded once: configs are valid, model
 * names and capability tools are known. Resolves what the model asked for.
 */
export class PreparedCatalog {
  readonly view: AgentCatalogView;
  private readonly catalog: Required<AgentCatalog>;

  constructor(catalog: Required<AgentCatalog>, view: AgentCatalogView) {
    this.catalog = catalog;
    this.view = view;
  }

  /**
   * Rebuilds the composition a resumed session was logged with. Nothing may
   * be substituted silently: a session composed from entries that are gone
   * fails to resume instead of running on another model or capability.
   */
  resolveLogged(sessionId: SessionId, spec: AgentProfileSpec | undefined): Composition | null {
    if (spec === undefined) return null;
    try {
      return this.resolve(spec);
    } catch (error) {
      throw new HarnessError('config_invalid', `session ${sessionId} was composed from catalog entries that are gone: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  resolve(raw: unknown): Composition {
    const spec = readSpec(raw);
    const preset = spec.preset === undefined ? null : find(this.catalog.presets, spec.preset, 'preset');
    const modelName = spec.model ?? preset?.model;
    const model = modelName === undefined ? null : find(this.catalog.models, modelName, 'model');
    const addNames = [...new Set([...(preset?.add ?? []), ...(spec.add ?? [])])];
    const add = addNames.map((name) => find(this.catalog.capabilities, name, 'capability'));
    const prompt = [preset?.prompt, spec.prompt].filter((part) => part !== undefined && part.trim() !== '').join('\n\n');
    const expands = (model !== null || add.length > 0) && !coveredByTrusted(preset, spec);
    return { spec, model, add, prompt: prompt === '' ? null : prompt, expands, label: this.labelOf(model, add, preset) };
  }

  private labelOf(model: CatalogModel | null, add: readonly CatalogCapability[], preset: CatalogPreset | null): string {
    const modelLabel = model === null ? '' : (this.view.models.find((entry) => entry.name === model.name)?.model ?? model.name);
    const label = [modelLabel, ...add.map((entry) => `+${entry.name}`)].filter((part) => part !== '').join(' ');
    return label === '' ? (preset?.name ?? '') : label;
  }

  /**
   * Risk of a delegation call whose input carries `profile`: high when it
   * gives the child a model or tools beyond its parent's, or when the profile
   * does not resolve (fail closed).
   */
  spawnRisk(args: unknown): 'low' | 'high' {
    const profile = (args as { profile?: unknown } | null)?.profile;
    if (profile === undefined) return 'low';
    try {
      return this.resolve(profile).expands ? 'high' : 'low';
    } catch {
      return 'high';
    }
  }

  /** Tools a composition adds, by capability. */
  toolsOf(composition: Composition): string[] {
    return composition.add.flatMap((entry) => this.view.capabilities.find((item) => item.name === entry.name)?.tools ?? []);
  }
}

// Operator aliases stay short lowercase identifiers. Discovered models use a
// provider-qualified key (`provider/raw-id`) so equal ids from different providers coexist.
const ITEM_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const MODEL_NAME = /^(?:[a-z][a-z0-9-]*|[A-Za-z0-9][A-Za-z0-9_-]*\/\S+)$/;

const checkNames = (items: readonly CatalogItem[], kind: string, pattern: RegExp = ITEM_NAME): void => {
  const seen = new Set<string>();
  for (const item of items) {
    if (!pattern.test(item.name)) throw invalid(`subagent catalog: ${kind} name "${item.name}" must be a lowercase identifier or a provider/raw-model key`);
    if (seen.has(item.name)) throw invalid(`subagent catalog: two ${kind}s are named "${item.name}"`);
    seen.add(item.name);
  }
};

/** Loads plugins into a throwaway scope with its own tool table and reports what they provided. */
const trialLoad = async (profile: Scope, name: string, plugins: readonly PluginEntry[]): Promise<{ tools: string[]; model: string | null }> => {
  const scope = profile.fork(`catalog/${name}`);
  try {
    const tools = createToolRegistry();
    scope.provide('tools', tools);
    if (plugins.some(({ plugin }) => (plugin.events ?? []).length > 0)) throw invalid(`subagent catalog: plugins of "${name}" define session events, which a subagent profile cannot add`);
    await loadPlugins(scope, plugins);
    const model = scope.ownsService('model') ? scope.get('model') : null;
    return { tools: tools.list().map((tool) => tool.name), model: model === null ? null : (model.displayName ?? model.id) };
  } finally {
    await scope.dispose();
  }
};

/** Validates the catalog by loading each entry once, so a bad entry fails at startup, not when a model picks it. */
export const prepareCatalog = async (profile: Scope, catalog: AgentCatalog | undefined): Promise<PreparedCatalog> => {
  const full: Required<AgentCatalog> = { models: catalog?.models ?? [], capabilities: catalog?.capabilities ?? [], presets: catalog?.presets ?? [] };
  checkNames(full.models, 'model', MODEL_NAME);
  checkNames(full.capabilities, 'capability');
  checkNames(full.presets, 'preset');
  const view: AgentCatalogView = { models: await describeModels(profile, full.models), capabilities: await describeCapabilities(profile, full.capabilities), presets: [] };
  const prepared = new PreparedCatalog(full, view);
  view.presets.push(...full.presets.map((preset) => describePreset(prepared, preset)));
  return prepared;
};

const describeModels = async (profile: Scope, models: readonly CatalogModel[]): Promise<AgentCatalogView['models']> => {
  const out: AgentCatalogView['models'] = [];
  for (const entry of models) {
    if (entry.plugin.plugin.provides?.includes('model') !== true) throw invalid(`subagent catalog: model "${entry.name}" uses ${entry.plugin.plugin.name}, which does not provide a model`);
    const loaded = await trialLoad(profile, entry.name, [entry.plugin]);
    out.push({ name: entry.name, description: entry.description, model: loaded.model ?? entry.name });
  }
  return out;
};

const describeCapabilities = async (profile: Scope, capabilities: readonly CatalogCapability[]): Promise<AgentCatalogView['capabilities']> => {
  const out: AgentCatalogView['capabilities'] = [];
  for (const entry of capabilities) {
    if (entry.plugins.some(({ plugin }) => (plugin.provides ?? []).some((key) => key !== 'tools'))) {
      throw invalid(`subagent catalog: capability "${entry.name}" may only add tools and hooks, not replace services`);
    }
    out.push({ name: entry.name, description: entry.description, tools: (await trialLoad(profile, entry.name, entry.plugins)).tools });
  }
  return out;
};

/** Throws for a preset that names a model or capability the catalog lacks. */
const describePreset = (prepared: PreparedCatalog, preset: CatalogPreset): AgentCatalogView['presets'][number] => {
  try {
    prepared.resolve({ preset: preset.name });
  } catch (error) {
    throw invalid(`subagent catalog: preset "${preset.name}": ${error instanceof Error ? error.message : String(error)}`);
  }
  return { name: preset.name, description: preset.description, model: preset.model ?? null, add: preset.add ?? [], trusted: preset.trusted === true };
};

export const EMPTY_PREPARED = new PreparedCatalog({ models: [], capabilities: [], presets: [] }, EMPTY_CATALOG);
