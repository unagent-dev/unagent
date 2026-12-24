import type { ModelProvider } from './model.ts';

/** One model a session may run, as `/model` lists it. */
/** What an endpoint says about a model beyond the name `/model` takes and its window. */
export interface ModelInfo {
  /** The endpoint's own id, when it differs from that name; written back when the model is chosen. */
  id?: string;
  displayName?: string;
  ownedBy?: string;
  maxOutputTokens?: number;
  inputModalities?: readonly string[];
  effortLevels?: readonly string[];
}

export interface ModelChoice {
  /**
   * The key `/model <name>` takes. Discovered models use
   * {@link modelKeyFor} (`provider/raw-id`); explicit `[models.<name>]`
   * entries keep their operator-chosen lowercase alias.
   */
  name: string;
  /** The endpoint it comes from, e.g. "deepseek"; the same for every model that endpoint serves. */
  provider: string;
  /** What it is good at, shown in the list and read by an agent that picks a model. */
  description: string;
  /** Requests estimated above this many prompt tokens fail instead of being sent. */
  contextWindow: number;
  /** Shown dim under the name; absent for a hand-written entry that says nothing extra. */
  info?: ModelInfo;
}

export interface OpenedModel {
  choice: ModelChoice;
  provider: ModelProvider;
}

/** Per-provider discovery state for the `/model` picker. */
export interface ModelProviderStatus {
  /** Provider/tab key. */
  name: string;
  /** `loading` while a fetch is in flight; `ready` once resolved; `error` after retries. */
  state: 'loading' | 'ready' | 'error';
  /** Human-readable final failure reason when `state === 'error'`. */
  error?: string;
  /** Number of models currently available for this provider (cache included). */
  modelCount: number;
  /** Models are a stale last-good cache after a failed live fetch. */
  stale?: boolean;
  /** Epoch ms of the last settled fetch. */
  updatedAt?: number;
}

/** Human-facing selection label: provider bracket plus the endpoint's raw id when known. */
export const modelChoiceLabel = (choice: ModelChoice): string =>
  `[${choice.provider}] ${choice.info?.id ?? choice.name}`;

/**
 * Every model the daemon may run, and how to get a provider for one. The kernel
 * builds it from the settings file (and, later, from what each endpoint serves);
 * plugins see it only through `SessionHandle`.
 */
export interface ModelDirectory {
  list(): ModelChoice[];
  /**
   * Re-runs endpoint discovery and atomically updates the choices. Directories
   * without a model source do nothing. A failed refresh keeps the last good
   * directory rather than clearing it.
   */
  refresh?(): Promise<void>;
  /**
   * Rebuilds the choices from the latest cached discovery snapshot without a
   * network call, so a polling `/model` can reveal models a background fetch
   * just stored. Also kicks off background discovery when nothing is fresh.
   */
  sync?(): Promise<void>;
  /** Current per-provider discovery status for loading/error UI. */
  providerStatuses?(): readonly ModelProviderStatus[];
  /** Force-refresh a single provider/tab and return its settled status. */
  refreshProvider?(name: string): Promise<ModelProviderStatus>;
  /**
   * A provider for `name`. The first call loads it, later calls reuse it; a
   * failed load is not cached, so it can be retried. Throws `model_unknown`
   * for a name the directory does not have.
   */
  open(name: string): Promise<OpenedModel>;
}
