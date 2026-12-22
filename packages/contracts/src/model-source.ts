import type { ModelInfo } from './model-directory.ts';
import type { PluginDefinition } from './plugin.ts';

/** One model an endpoint says it serves, ready for the directory to load. */
export interface DiscoveredModel {
  /**
   * Canonical directory key `/model` takes. Discovery uses
   * {@link modelKeyFor} so equal raw ids from different providers do not
   * collapse; hand-written `[models.<name>]` entries still use their short alias.
   */
  name: string;
  /** The endpoint it came from, e.g. "relay": every model of one endpoint shares its key. */
  provider: string;
  description: string;
  contextWindow: number;
  /** The model plugin that serves it, e.g. model-openai-compat. */
  plugin: PluginDefinition<unknown>;
  /** That plugin's config, with the endpoint's own `model` id filled in. */
  config: unknown;
  /** The rest of what the endpoint said, for `/model` to show. */
  info?: ModelInfo;
}

/**
 * One provider's discovery outcome. Sources that serve several endpoints
 * (e.g. the grouped HTTP source) return one report per provider so `/model` can
 * show per-provider loading/error and reload a single tab.
 */
export interface ModelProviderReport {
  /** Provider/tab key, matching {@link ModelChoice.provider}. */
  provider: string;
  /** Models this provider served (possibly last-good cache on failure). */
  models: DiscoveredModel[];
  /** Final failure reason after retries; absent when the live fetch succeeded. */
  error?: string;
  /** True when `models` are a stale cache fallback after a failed live fetch. */
  stale?: boolean;
  /** Attempts made for the live fetch (including the first). */
  attempts?: number;
}

/**
 * A source of models for `/model`: an ordinary architecture plugin, so it runs in
 * the daemon process with network access while the adapter code stays out of the
 * kernel. A source fails soft — an endpoint that is down returns no models and
 * never stops the daemon from starting.
 */
export interface ModelSource {
  list(): Promise<DiscoveredModel[]>;
  /**
   * Optional richer result with per-provider status/error. When absent, the
   * aggregator wraps `list()` as a single successful report.
   */
  listReports?(): Promise<ModelProviderReport[]>;
}

/** Legacy cap, used only by {@link legacyModelNameFor} when reading old session logs. */
const LEGACY_MAX_NAME = 32;
const NAME_TAIL = 3;

/** FNV-1a, 3 chars, also used for ids that normalize to nothing usable. */
const hash = (text: string): string => {
  let value = 0x811c9dc5;
  for (const char of text) {
    value ^= char.codePointAt(0) ?? 0;
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value.toString(36).padStart(NAME_TAIL, '0').slice(-NAME_TAIL);
};

const normalizeModelId = (id: string): string =>
  id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** Separates the stable provider identity from the endpoint's own raw model id. */
export const MODEL_KEY_SEPARATOR = '/';

/**
 * Builds the canonical key for a discovered model. Unlike {@link modelNameFor},
 * it preserves the endpoint's raw id (dots, case and extra slashes) and includes
 * the provider, so `codex/demo-1.2` and `gateway/demo-1.2` are distinct.
 */
export const modelKeyFor = (provider: string, id: string): string => `${provider}${MODEL_KEY_SEPARATOR}${id}`;

/** Splits a {@link modelKeyFor} key at the first separator; raw ids may contain slashes. */
export const parseModelKey = (key: string): { provider: string; id: string } | undefined => {
  const separator = key.indexOf(MODEL_KEY_SEPARATOR);
  if (separator <= 0 || separator === key.length - 1) return undefined;
  return { provider: key.slice(0, separator), id: key.slice(separator + 1) };
};

/**
 * A vendor id as a `/model` name: lowercase letters, digits and dashes. The whole
 * id is preserved; there is no length cap. The pre-0.1 rule truncated long ids
 * to a 32-char prefix plus a hash tail, which could make distinct models
 * collapse onto one name; {@link legacyModelNameFor} still reads those old names.
 */
export const modelNameFor = (id: string): string => {
  const cleaned = normalizeModelId(id);
  // Names must start with a lowercase letter (the daemon's model-name rule).
  const headed = cleaned.replace(/^[^a-z]+/, '');
  return headed === '' ? `model-${hash(id)}` : headed;
};

/**
 * The pre-0.1 naming rule: a 32-char cap with a 3-char hash tail. Kept only to
 * resolve model names persisted by older session logs during resume; new keys
 * come from {@link modelKeyFor}.
 */
export const legacyModelNameFor = (id: string): string => {
  const cleaned = normalizeModelId(id);
  if (cleaned === '') return `model-${hash(id)}`;
  if (cleaned.length <= LEGACY_MAX_NAME && /^[a-z]/.test(cleaned)) return cleaned;
  const head = cleaned.replace(/^[^a-z]+/, '').slice(0, LEGACY_MAX_NAME - NAME_TAIL - 1) || 'model';
  return `${head}-${hash(id)}`;
};
