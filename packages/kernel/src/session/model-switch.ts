import { HarnessError, legacyModelNameFor, modelNameFor, parseModelKey, type ModelChoice, type ModelDirectory, type ModelProviderStatus, type OpenedModel, type SessionHostModel, type SessionHostOptions } from '@unagent/contracts';
import type { Scope } from '../host/scope.ts';
import type { EventLog } from '../log/event-log.ts';
import { latestModel } from './directory.ts';

export interface ModelSwitcherOptions {
  scope: Scope;
  log: EventLog;
  /** Absent when the daemon configured no models: the session then runs the profile's and cannot switch. */
  directory?: ModelDirectory;
  /** Name of the profile's model, shown by `/model` until the session switches. */
  defaultModel?: string;
  /** Persisted `[selected_model].reasoning_effort` for a fresh top-level session. */
  initialEffort?: string;
  /** The limit the session starts with, before any switch. */
  contextLimit: number;
  /** Reads the operator's `/autocompact` cap; absent when the model's window is the limit. */
  autoCompactCap?: () => number | undefined;
  /** Told after the switch is logged, so the daemon can persist model, effort and window. */
  onChange?: (choice: ModelChoice, effort: string | null | undefined, contextWindow: number) => void;
}

/** The context limit in effect: the model's window, or the operator's cap when it is smaller. */
export const effectiveContextLimit = (contextWindow: number, autoCompactTokens: number | undefined): number =>
  autoCompactTokens === undefined ? contextWindow : Math.min(contextWindow, autoCompactTokens);

/**
 * The model a session starts on, as its log left it. A logged switch
 * (including an explicit reset to null) always wins; only a fresh session
 * with no `model/changed` event adopts the directory's default and the
 * persisted selection effort.
 */
const loggedModelState = (options: ModelSwitcherOptions): { model: string | null; provider: string | null; effort: string | null | undefined } => {
  const latest = latestModel(options.log.events);
  if (latest !== null) {
    return { model: latest.model, provider: latest.provider ?? parseModelKey(latest.model)?.provider ?? null, effort: latest.effort };
  }
  const defaultProvider = options.directory?.list().find((choice) => choice.name === options.defaultModel)?.provider;
  return { model: null, provider: defaultProvider ?? null, effort: options.initialEffort };
};

/**
 * Which model one session runs: the profile's until `/model` names another, then
 * a provider of its own in the session scope. The switch is applied at a turn
 * boundary, never mid-turn, and logged as `model/changed` so it survives resume.
 */
export class ModelSwitcher {
  private readonly options: ModelSwitcherOptions;
  private value: string | null;
  private providerValue: string | null;
  /** Thinking-effort override chosen with the model; undefined when never set. */
  private effortValue: string | null | undefined;
  /** Session-scoped context-window override; undefined uses the model directory value. */
  private contextOverride: number | undefined;
  /** Removes the session's own `model` service again, revealing the profile's. */
  private disposer: (() => void) | undefined;
  private limit: number;
  /** The operator's `/autocompact` cap, read for each request so a change applies at once. */
  private readonly autoCompactCap: () => number | undefined;
  private pending: {
    opened: OpenedModel;
    by: string;
    effort: string | null | undefined;
    contextWindow: number | undefined;
  } | null = null;

  constructor(options: ModelSwitcherOptions) {
    this.options = options;
    const logged = loggedModelState(options);
    this.value = logged.model;
    this.providerValue = logged.provider;
    this.effortValue = logged.effort;
    this.limit = options.contextLimit;
    this.autoCompactCap = options.autoCompactCap ?? (() => undefined);
  }

  /** The models this session may switch to; empty when the daemon configured none. */
  list(): readonly ModelChoice[] {
    return this.options.directory?.list() ?? [];
  }

  /** Refreshes endpoint discovery before `/model` opens the list. */
  async refresh(): Promise<void> {
    await this.options.directory?.refresh?.();
  }

  /** Rebuilds choices from the cached background snapshot (no network wait). */
  async sync(): Promise<void> {
    await this.options.directory?.sync?.();
  }

  /** Per-provider discovery status for loading/error rows. */
  providerStatuses(): readonly ModelProviderStatus[] {
    return this.options.directory?.providerStatuses?.() ?? [];
  }

  /** Force-refreshes one provider/tab. */
  async refreshProvider(name: string): Promise<ModelProviderStatus> {
    if (this.options.directory?.refreshProvider === undefined) {
      await this.refresh();
      return { name, state: 'ready', modelCount: this.list().filter((choice) => choice.provider === name).length };
    }
    return this.options.directory.refreshProvider(name);
  }

  /** The model this session runs now; after resume, what its log says it last switched to. */
  name(): string {
    if (this.value !== null) return this.value;
    return this.options.defaultModel ?? this.options.scope.tryGet('model')?.id ?? 'none';
  }

  /** The provider owning the current canonical model key, when known. */
  provider(): string | null {
    return this.providerValue;
  }

  /** The session's thinking-effort override; undefined means the provider's configured/default effort applies. */
  effort(): string | null | undefined {
    return this.effortValue;
  }

  /** Requests estimated above this many prompt tokens fail instead of being sent. */
  contextLimit(): number {
    return effectiveContextLimit(this.limit, this.autoCompactCap());
  }

  /** The operator's cap on the context limit, or undefined when none is set. */
  autoCompact(): number | undefined {
    return this.autoCompactCap();
  }

  /** The context window of the model this session runs now, before any cap. */
  contextWindow(): number {
    return this.limit;
  }

  /**
   * Switches the model, or holds the request until the running turn ends. The
   * provider is loaded first, so a name that does not work changes nothing.
   */
  async set(
    name: string,
    by: string,
    running: boolean,
    effort?: string | null,
    contextWindow?: number,
  ): Promise<'now' | 'next-turn'> {
    const directory = this.options.directory;
    if (directory === undefined) {
      throw new HarnessError('model_unknown', 'this daemon configured no models to switch to');
    }
    const opened = await directory.open(name);
    if (running) {
      this.pending = { opened, by, effort, contextWindow };
      return 'next-turn';
    }
    await this.commit(opened, by, effort, { contextWindow });
    return 'now';
  }

  /**
   * Restores the model from the log on resume. Fails closed: running on another
   * model would silently change what the conversation continues with.
   */
  async restore(): Promise<void> {
    const name = this.value;
    if (name === null) return;
    const directory = this.options.directory;
    if (directory === undefined) {
      throw new HarnessError('config_invalid', `this session ran on model "${name}", but this daemon has no models configured`);
    }
    const resolved = this.resolveStoredName(name);
    if (resolved === undefined) {
      throw new HarnessError('config_invalid', `this session ran on model "${name}", which is gone or ambiguous for its provider`);
    }
    let opened: OpenedModel;
    try {
      opened = await directory.open(resolved);
    } catch (error) {
      throw new HarnessError('config_invalid', `could not restore model "${resolved}": ${error instanceof Error ? error.message : String(error)}`);
    }
    this.disposer = this.options.scope.provide('model', opened.provider);
    this.value = opened.choice.name;
    this.providerValue = opened.choice.provider;
    const latest = latestModel(this.options.log.events);
    const loggedWindow = latest?.contextWindow;
    this.contextOverride = loggedWindow !== undefined && loggedWindow !== opened.choice.contextWindow
      ? loggedWindow
      : undefined;
    this.limit = this.contextOverride ?? opened.choice.contextWindow;
  }

  /** Neither an exact name nor an old normalized/hashed alias may change the logged provider. */
  private resolveStoredName(stored: string): string | undefined {
    const choices = this.list().filter((choice) => this.providerValue === null || choice.provider === this.providerValue);
    if (choices.some((choice) => choice.name === stored)) return stored;
    const matches = choices.filter(({ info }) => info?.id !== undefined
      && (modelNameFor(info.id) === stored || legacyModelNameFor(info.id) === stored));
    return matches.length === 1 ? matches[0]?.name : undefined;
  }

  /** Applies a switch requested during a turn; called at every turn boundary and when the session goes idle. */
  async applyPending(): Promise<void> {
    const pending = this.pending;
    if (pending === null) return;
    this.pending = null;
    await this.commit(pending.opened, pending.by, pending.effort, {
      contextWindow: pending.contextWindow,
    });
  }

  private async commit(
    opened: OpenedModel,
    by: string,
    effort: string | null | undefined,
    options: { readonly notify?: boolean; readonly contextWindow?: number } = {},
  ): Promise<void> {
    // A scope refuses a second `model` of its own, so the old shadow goes first; the
    // provider is already opened, so nothing can fail between the two calls. This is
    // what makes a second switch in the same session work.
    this.disposer?.();
    const scope = this.options.scope;
    if (this.disposer === undefined && scope.ownsService('model')) {
      // An external initial binding (the daemon model resolver) owns the current
      // `model`; replace it instead of throwing a duplicate.
      this.disposer = scope.replace('model', opened.provider);
    } else {
      this.disposer = scope.provide('model', opened.provider);
    }
    this.value = opened.choice.name;
    this.providerValue = opened.choice.provider;
    this.effortValue = effort;
    if (options.contextWindow !== undefined) {
      this.contextOverride = options.contextWindow;
    }
    this.limit = this.contextOverride ?? opened.choice.contextWindow;
    const reasoning = typeof effort === 'string' ? effort : (opened.provider.reasoning ?? null);
    await this.options.log.append({
      type: 'model/changed', model: opened.choice.name, provider: opened.choice.provider,
      contextWindow: this.limit, ...(effort === undefined ? {} : { effort }), reasoning, by,
    });
    // Host selections are ephemeral: record the event for resume but never write
    // the operator's global settings.toml via the persistent onChange hook.
    if (options.notify !== false) this.options.onChange?.(opened.choice, effort, this.limit);
  }

  /**
   * Applies ephemeral host model/effort at launch. A model already pinned in
   * the log (a prior host choice or an in-session `/model` switch) wins and is
   * restored by {@link restore}; host options are a launch default only.
   * Subagents follow their launcher and never take host options.
   */
  async applyHostOptions(host: SessionHostOptions | undefined, depth: number): Promise<void> {
    if (host === undefined || depth > 0 || this.value !== null) return;
    if (host.model !== undefined) {
      const directory = this.options.directory;
      if (directory === undefined) {
        throw new HarnessError('model_unknown', 'this daemon configured no models to switch to');
      }
      const name = this.resolveHostName(host.model);
      const opened = await directory.open(name);
      await this.commit(opened, 'host', host.reasoningEffort ?? this.effortValue, { notify: false });
    } else if (host.reasoningEffort !== undefined) {
      this.effortValue = host.reasoningEffort;
    }
  }

  /** Resolves a host model ref to a directory choice name. */
  private resolveHostName(ref: SessionHostModel): string {
    const directory = this.options.directory;
    if (directory === undefined) {
      throw new HarnessError('model_unknown', 'this daemon configured no models to switch to');
    }
    const choices = directory.list();
    if (typeof ref === 'string') {
      const exact = choices.find((choice) => choice.name === ref);
      if (exact !== undefined) return exact.name;
      const aliases = choices.filter(
        (choice) => choice.info?.id !== undefined && modelNameFor(choice.info.id) === ref,
      );
      const [singleAlias] = aliases;
      if (singleAlias !== undefined && aliases.length === 1) return singleAlias.name;
      if (aliases.length > 1) {
        throw new HarnessError(
          'model_unknown',
          `model "${ref}" is ambiguous across providers; use provider/model or a qualified key: ${aliases.map((choice) => choice.name).join(', ')}`,
        );
      }
      return ref;
    }
    const match = choices.find(
      (choice) =>
        choice.provider === ref.provider &&
        (choice.info?.id === ref.model
          || choice.name === ref.model
          || (choice.info?.id !== undefined && modelNameFor(choice.info.id) === ref.model)),
    );
    if (match === undefined) {
      const known = choices.map((choice) => `${choice.provider}/${choice.info?.id ?? choice.name}`).join(', ');
      throw new HarnessError(
        'model_unknown',
        `no configured model for provider "${ref.provider}" model "${ref.model}"${known === '' ? '' : `; available: ${known}`}`,
      );
    }
    return match.name;
  }
}
