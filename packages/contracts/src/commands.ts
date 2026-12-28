import type { SessionApprovalPolicy } from './approval.ts';
import type { CompactProgress } from './context.ts';
import type { ModelChoice, ModelProviderStatus } from './model-directory.ts';
import type { InputMode, SessionEvent } from './events.ts';
import type { Disposer, JsonValue, SessionId } from './ids.ts';

/**
 * Something a command asks the client to do. Clients ignore action types they
 * do not know, so plugins can add new ones without breaking older clients.
 */
export type ClientAction =
  /** Close this client; the daemon and the session keep running. */
  | { type: 'exit' }
  /** Show a line of text in the client's transcript. */
  | { type: 'print'; text: string }
  /** Open (or replace) an interactive list; see MenuView. Clients without it may print the items instead. */
  | { type: 'menu'; menu: MenuView }
  /** Open a URL in the user's browser, e.g. an OAuth login; a client that cannot should print it. */
  | { type: 'open-url'; url: string };

/**
 * A list a client shows and the user navigates. Choosing an item runs its
 * `command` (a slash command line without the slash, e.g. "plugin install x@y"),
 * whose result usually opens the next menu. The client knows nothing about
 * what the items are; the command that returned the menu does.
 */
export interface MenuView {
  title: string;
  /** Substring of `title` the client emphasizes, e.g. the model that is running now. */
  highlight?: string;
  /** Switching tab runs the tab's command. */
  tabs?: { label: string; command: string; active: boolean }[];
  /** Text above the items, wrapped to the width, e.g. a package's details. */
  lines?: string[];
  items: MenuItem[];
  /** Shown when there are no items. */
  empty?: string;
  /** Run on Left or Backspace with an empty filter; Esc closes the menu. */
  back?: string;
  /**
   * When set, a client may re-run the active tab command on a timer while the
   * menu is open so background discovery can replace loading rows with results.
   * `pollMs` defaults to 1000. The daemon omits this once every provider settled.
   */
  live?: { pollMs?: number };
}

export interface MenuItem {
  label: string;
  /** Dimmed text after the label, cut at the width, e.g. a category. */
  detail?: string;
  /** Shown in full, wrapped, under the list while this item is selected, e.g. what a package does. */
  preview?: string[];
  /** Omitted for an item that only shows information. */
  command?: string;
  /** Visual tone for status rows (loading/error/ok). Defaults to normal. */
  tone?: 'default' | 'muted' | 'ok' | 'warn' | 'error';
  /** Show an animated spinner before the label (used for in-flight providers). */
  loading?: boolean;
}

/**
 * What a command may do to its session. Every change goes through the kernel,
 * which logs it as an event; the handle stops working when the command returns.
 */
export interface SessionHandle {
  readonly sessionId: SessionId;
  /** Aborted when the command's handle is revoked. */
  readonly signal: AbortSignal;
  /**
   * The session's committed log events, read through the kernel. Commands that
   * derive state to log their own event (e.g. /compact) use this instead of the
   * store, whose on-disk log may not yet contain non-durable trailing events.
   */
  events(): readonly SessionEvent[];
  /** The session's current approval override, or null when the profile policy applies unchanged. */
  approvalPolicy(): SessionApprovalPolicy | null;
  /** Sets or (with null) resets the override. Needs the session.approve grant. */
  setApprovalPolicy(policy: SessionApprovalPolicy | null): Promise<void>;
  /** The models this session may switch to, as `/model` lists them. */
  models(): readonly ModelChoice[];
  /** Re-runs model discovery before opening `/model`; failures preserve the last good list. */
  refreshModels(): Promise<void>;
  /** Rebuilds the model list from the latest cached discovery snapshot and kicks off background fetch. */
  syncModels?(): Promise<void>;
  /** Per-provider discovery status for loading/error rows in `/model`. */
  modelProviderStatuses?(): Promise<readonly ModelProviderStatus[]>;
  /** Force-refreshes one provider/tab (manual reload) and returns its settled status. */
  refreshModelProvider?(name: string): Promise<ModelProviderStatus>;
  /** The name of the model this session runs now: the one it switched to, or the profile's. */
  model(): string;
  /**
   * The session's thinking-effort override: a level, `null` after explicitly
   * resetting to the provider default, or `undefined` when it was never set.
   */
  reasoningEffort(): string | null | undefined;
  /**
   * Switches the model (and optionally its thinking effort), logging
   * `model/changed`; during a turn it waits for the next boundary so one
   * message never mixes two providers. Needs the session.command grant.
   * Throws `model_unknown` for a name it does not have.
   */
  setModel(name: string, effort?: string | null, contextWindow?: number): Promise<'now' | 'next-turn'>;
  /**
   * The operator's cap on the context limit (`/autocompact`), or null when the
   * model's own context window is the limit.
   */
  autoCompactTokens(): number | null;
  /** The context limit in effect now: the model's context window, capped by `autoCompactTokens()`. */
  contextLimit(): number;
  /**
   * Sets (or, with null, clears) the cap for every session and persists it as
   * `[agent] auto_compact`. Needs the session.command grant. A session already
   * past the new limit is compacted: an idle one right away, a running one
   * before its next model request. Resolves to whether the cap was persisted
   * (it applies to this process only when the host has no settings file), the
   * limit in effect afterwards, and whether this session's context is already
   * past it. Throws `config_invalid` for anything but null or a whole number
   * of tokens of at least `MIN_AUTO_COMPACT_TOKENS`.
   */
  setAutoCompactTokens(tokens: number | null): Promise<{ persisted: boolean; limit: number; overLimit: boolean }>;
  /** Current sticky tool presentation. */
  presentation(): 'native' | 'code' | 'auto';
  /** Switches tool presentation, logging `presentation/changed` for resume. */
  setPresentation(presentation: 'native' | 'code' | 'auto'): Promise<void>;
  /** Sets the session auto-compaction trigger ratio in (0, 1]. */
  setCompactionTriggerRatio(ratio: number): Promise<void>;
  /**
   * Submits `text` as the user's input, as if typed, with an optional mode for the turn that takes it.
   * Needs the session.command grant. Used by commands such as /workflow <prompt>.
   */
  submit(text: string, mode?: InputMode): Promise<void>;
  /** Appends an event the command's plugin declared in its `events`. */
  appendEvent(name: string, payload: JsonValue): Promise<void>;
}

export interface CommandContext {
  sessionId: SessionId;
  /** Everything after the command name, trimmed; '' when none. */
  args: string;
  session: SessionHandle;
  /**
   * Ephemeral progress for long-running commands that support it (e.g.
   * `/compact`). Routed to clients as the same `session.compact` notification
   * automatic salvage uses; commands without progress simply omit it.
   */
  reportProgress?(progress: CompactProgress): void;
}

export interface CommandResult {
  actions: ClientAction[];
}

/** A slash command contributed by a plugin, typed by the user as `/name args`. */
/** What selecting a command in the client's slash-command list does. */
export type CommandSelection =
  /** Put `/name ` into the composer (rendered as a chip) so the user can add its prompt/arguments. */
  | 'insert'
  /** Run it immediately: settings and actions such as /model (opens its list), /approval, /exit. */
  | 'run';

export interface CommandDefinition {
  /** Lowercase, starts with a letter: `exit`, `model-info`. */
  name: string;
  description: string;
  aliases?: string[];
  /** Shown after the name in menus, e.g. "<model>". */
  argumentHint?: string;
  /**
   * What accepting this command from the client's slash-command list does.
   * Prompt-taking/package commands set `insert`; settings/actions leave it
   * undefined and therefore run immediately. Clients default to `run`.
   */
  selection?: CommandSelection;
  /** Name of the plugin that registered the command; set by the kernel, any value a plugin sets is replaced. */
  owner?: string;
  run(ctx: CommandContext): Promise<CommandResult>;
}

/** What clients receive when they list commands. */
export interface CommandInfo {
  name: string;
  description: string;
  aliases: string[];
  argumentHint?: string;
  /** Absent means `run`, matching older plugins/servers. */
  selection?: CommandSelection;
}

export interface CommandRegistry {
  /** Rejects invalid names and any name or alias that is already taken. */
  register(command: CommandDefinition): Disposer;
  /** Looks up by name or alias. */
  get(name: string): CommandDefinition | undefined;
  list(): CommandDefinition[];
}
