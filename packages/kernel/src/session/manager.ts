import { HarnessError, MIN_AUTO_COMPACT_TOKENS, SESSION_FORMAT_VERSION, type CallId, type SessionHostOptions, type SessionId, type SessionRuntimeConfig } from '@unagent/contracts';
import { checkLoggedPluginEvents, runPluginRecovery } from '../host/plugin-events.ts';
import type { PluginEventRegistry } from '../host/profile-check.ts';
import type { Scope } from '../host/scope.ts';
import { newSessionId } from '../ids.ts';
import { EventLog } from '../log/event-log.ts';
import { upgradeLog } from '../log/format.ts';
import { recoverLog, type RecoveryResult } from './recovery.ts';
import { AgentTree, type ChildPlan } from './agent-tree.ts';
import type { Composition, PreparedCatalog } from './catalog.ts';
import { AutoCompactControl } from './context-limit.ts';
import type { Session, SessionConfig } from './session.ts';
import type { Lineage } from './session-init.ts';
import { SessionStarter, type SessionStarterOptions } from './session-starter.ts';

/** A cap the kernel accepts: what the command and the settings reader also allow. */
const validAutoCompactTokens = (tokens: number): number => {
  if (!Number.isSafeInteger(tokens) || tokens < MIN_AUTO_COMPACT_TOKENS) {
    throw new HarnessError('config_invalid', `the auto-compaction limit must be a whole number of tokens of at least ${MIN_AUTO_COMPACT_TOKENS}, got ${tokens}`);
  }
  return tokens;
};

export interface CreateSessionOptions {
  cwd: string;
  profile?: string;
  host?: SessionHostOptions;
}

/** Kernel-wide defaults, or a resolver that may reload operator settings for each new session. */
export type SessionConfigResolver = SessionConfig | (() => SessionConfig | Promise<SessionConfig>);

/**
 * What the session manager needs for as long as the kernel runs: the
 * dependencies of starting a session, plus how a new session's config is
 * resolved and the two inputs of the agent tree it does not start sessions for.
 */
export interface SessionManagerOptions extends Omit<SessionStarterOptions, 'autoCompact' | 'grants' | 'spawnHandle'> {
  config: SessionConfigResolver;
  /** Told first when `/autocompact` sets or clears the cap; the daemon writes it back to settings.toml. */
  onAutoCompactChange?: (tokens: number | null) => void | Promise<void>;
  /** Extra tool names from composition-root session contributions (e.g. per-session memory tools). */
  extraBaseToolNames?: () => readonly string[];
  /** Most agents one session may have running at once. */
  backgroundTaskMaxPerSession?: number;
}

/**
 * The registry of live sessions: which ones are open, how a new one or a
 * resumed one is opened and recorded, and how they are closed. Building a
 * session's scope and services is {@link SessionStarter}'s part; the tree of
 * who started whom is {@link AgentTree}'s.
 */
export class SessionManager {
  private readonly profile: Scope;
  private readonly events: PluginEventRegistry;
  private readonly catalog: PreparedCatalog;
  private readonly config: SessionConfigResolver;
  private readonly now: () => number;
  private readonly starter: SessionStarter;
  /** The `/autocompact` cap set in this process; it replaces the resolver's value for every session, resumed or new. */
  private readonly autoCompact: AutoCompactControl;
  /** `/autocompact` calls in flight, applied one after another. */
  private capEdits: Promise<void> = Promise.resolve();
  /** Persists a `/autocompact` change before it is applied; absent without a settings file. */
  private readonly onAutoCompactChange: ((tokens: number | null) => void | Promise<void>) | undefined;
  /** Open subagents of live sessions. */
  readonly tree: AgentTree;
  protected readonly live = new Map<SessionId, Session>();
  /** What each live session was composed from and the tools it runs without; the agents it starts inherit both. */
  private readonly origins = new Map<SessionId, { composition: Composition | null; disabledTools: readonly string[] }>();

  constructor(options: SessionManagerOptions) {
    const { config, extraBaseToolNames, backgroundTaskMaxPerSession, onAutoCompactChange, ...starterOptions } = options;
    this.profile = options.profile;
    this.events = options.events;
    this.catalog = options.catalog;
    this.config = config;
    this.now = options.now ?? Date.now;
    this.onAutoCompactChange = onAutoCompactChange;
    this.autoCompact = new AutoCompactControl(() => this.live.values());
    this.tree = new AgentTree({
      openChild: (parent, callId, plan) => this.openChild(parent, callId, plan),
      catalog: options.catalog,
      compositionOf: (id) => this.origins.get(id)?.composition ?? null,
      disabledToolsOf: (id) => this.origins.get(id)?.disabledTools ?? [],
      now: this.now,
      backgroundTaskMaxPerSession,
      baseTools: () => {
        const names = this.profile.get('tools').list().map((tool) => tool.name);
        // MCP tools are synced into each session's private layer from the shared
        // hub; include connected server tools in the ceiling so catalog agents
        // and their allowlists can still name them.
        const hub = this.profile.tryGet('mcp');
        if (hub !== undefined) {
          for (const server of hub.servers()) {
            if (server.status !== 'connected') continue;
            for (const tool of server.tools) names.push(`${server.name}.${tool.name}`);
          }
        }
        // Composition-root session tool contributions (e.g. per-session memory).
        names.push(...extraBaseToolNames?.() ?? []);
        return names;
      },
    });
    // The tree exists first: a session it spawns runs through it, so the starter takes its two hooks directly.
    this.starter = new SessionStarter({
      ...starterOptions,
      autoCompact: this.autoCompact,
      grants: this.tree.grants,
      spawnHandle: (session, callId, signal, args) => this.tree.handle(session, callId, signal, args),
    });
  }

  async create(options: CreateSessionOptions): Promise<Session> {
    return this.open(options.cwd, options.profile ?? 'default', { depth: 0 }, undefined, options.host);
  }

  /** Creates and starts a child session for a subagent call. See .agents/domains/kernel-runtime/index.md (agent tree). */
  private async openChild(parent: Session, callId: CallId, plan: ChildPlan): Promise<Session> {
    // A child starts from the parent's live presentation (settings default or a
    // logged /code choice), not the stale creation-time snapshot. The cap is
    // written out even when cleared, so it replaces the snapshot's value.
    const inheritedConfig = {
      ...parent.runtimeConfig,
      defaultPresentation: parent.presentation(),
      autoCompactTokens: this.autoCompact.currentCap(),
    };
    const child = await this.open(plan.cwd, plan.kind, {
      parent: { sessionId: parent.id, callId }, name: plan.name, depth: plan.depth, tools: plan.tools, kind: plan.kind, background: plan.background, composition: plan.composition,
      rootId: this.tree.rootOf(parent.id),
      disabledTools: this.origins.get(parent.id)?.disabledTools ?? [],
    }, inheritedConfig);
    await child.inheritApprovalPolicy(parent.approvalPolicy());
    // A child starts with what its launcher loaded; later changes on either side stay their own.
    await child.inheritMounts(parent.mountRefs());
    return child;
  }

  /** Resolves current operator defaults and clones them so one session's object can never mutate another's. */
  private async resolveConfig(snapshot?: SessionRuntimeConfig): Promise<SessionConfig> {
    const defaults = typeof this.config === 'function' ? await this.config() : this.config;
    this.autoCompact.configure(defaults.autoCompactTokens);
    // The `/autocompact` cap is a global operator setting, not per-session state: the value in effect
    // now replaces what the snapshot recorded when the session was created, including when it is cleared.
    return { ...defaults, ...(snapshot ?? {}), autoCompactTokens: this.autoCompact.currentCap() };
  }

  private async open(cwd: string, profile: string, lineage: Lineage, inheritedConfig?: SessionConfig, host?: SessionHostOptions): Promise<Session> {
    const id = newSessionId();
    const config = inheritedConfig === undefined ? await this.resolveConfig() : { ...inheritedConfig };
    const store = this.profile.get('store');
    const handle = await store.create({ formatVersion: SESSION_FORMAT_VERSION, sessionId: id, createdAt: this.now() });
    const log = new EventLog(id, handle, [], this.now);
    const session = await this.start(id, log, cwd, lineage, config, host);
    await log.append({
      type: 'session/created', profile, cwd, runtimeConfig: { ...config },
      ...(lineage.parent === undefined ? {} : { parent: lineage.parent, name: lineage.name, depth: lineage.depth, tools: lineage.tools }),
      ...(lineage.composition == null ? {} : { composition: lineage.composition.spec }),
      ...(lineage.kind === undefined ? {} : { kind: lineage.kind }),
    });
    if (lineage.parent !== undefined && lineage.name !== undefined) {
      const label = lineage.composition?.label ?? '';
      this.tree.register(session, { sessionId: id, name: lineage.name, depth: lineage.depth, parentId: lineage.parent.sessionId, kind: lineage.kind ?? 'subagent', ...(lineage.background === true ? { background: true } : {}), ...(label === '' ? {} : { label }) });
    }
    // Apply host model/effort after session/created so the created event stays first.
    await session.applyHostControls(host);
    return session;
  }

  /**
   * Loads a session from the store and closes anything a crash left open
   * (recovery boundary; see .agents/domains/kernel-runtime/index.md). A session
   * already loaded in this process is returned as is.
   */
  async resume(id: SessionId, host?: SessionHostOptions): Promise<{ session: Session; recovery: RecoveryResult | null }> {
    const loaded = this.get(id);
    if (loaded !== undefined) return { session: loaded, recovery: null };
    const handle = await this.profile.get('store').open(id);
    const stored = upgradeLog(await handle.load());
    const created = stored.events.find((event) => event.type === 'session/created');
    if (created?.type !== 'session/created') throw new HarnessError('log_corrupt', `session ${id} has no session/created event`);
    checkLoggedPluginEvents(id, stored.events, this.events);
    const log = new EventLog(id, handle, stored.events, this.now);
    const config = await this.resolveConfig(created.runtimeConfig);
    // A resumed subagent is not reattached to its parent: it runs as an ordinary session with its narrowed tools.
    const session = await this.start(id, log, created.cwd, {
      depth: created.depth ?? 0,
      ...(created.tools === undefined ? {} : { tools: created.tools }),
      ...(created.name === undefined ? {} : { name: created.name }),
      ...(created.kind === undefined ? {} : { kind: created.kind }),
      composition: this.catalog.resolveLogged(id, created.composition),
    }, config, host);
    this.tree.backgroundTasks.hydrate(id, stored.events);
    const recovery = await recoverLog(log, stored.droppedBytes);
    await this.tree.reconcileInterruptedBackgroundTasks(session);
    await runPluginRecovery(log, session.scope, this.events, id);
    try {
      await session.restoreMounts();
      // Same rule for the model: a session that ran on a model the daemon no longer has fails here.
      await session.restoreModel();
      // Host model/effort is a launch default; a logged model (restoreModel) wins.
      await session.applyHostControls(host);
    } catch (error) {
      // Running it without the plugins it loaded would silently change how it behaves.
      await session.close();
      throw error;
    }
    // A resumed session may sit above a cap lowered while it was closed: compact it now rather than at its next request.
    if (session.contextLimit.cap !== undefined) void session.contextLimit.compactIfOverLimit().catch(() => undefined);
    if (recovery.requeued.length > 0) session.enqueue(recovery.requeued);
    return { session, recovery };
  }

  /** Starts a session through the starter and records where it came from. */
  private async start(id: SessionId, log: EventLog, cwd: string, lineage: Lineage, config: SessionConfig, host?: SessionHostOptions): Promise<Session> {
    const { session, composition, disabledTools } = await this.starter.start({ id, log, cwd, lineage, config, host });
    this.live.set(id, session);
    this.origins.set(id, { composition, disabledTools });
    if (lineage.parent === undefined) this.tree.register(session, null);
    return session;
  }

  /**
   * `/autocompact`: persists the cap first, so a failed write changes nothing,
   * then makes it the cap of every session and compacts the idle ones it
   * leaves over the limit. A running turn checks the limit before its next
   * model request. Resolves to whether the cap was persisted; without a
   * settings file it applies to this daemon run only. Calls are applied in
   * the order they arrive, whatever their persistence takes.
   */
  setAutoCompactTokens(tokens: number | null): Promise<{ persisted: boolean }> {
    const edit = this.capEdits.then(async () => {
      const value = tokens === null ? undefined : validAutoCompactTokens(tokens);
      await this.onAutoCompactChange?.(tokens);
      this.autoCompact.set(value);
      return { persisted: this.onAutoCompactChange !== undefined };
    });
    this.capEdits = edit.then(() => undefined, () => undefined);
    return edit;
  }

  get(id: SessionId): Session | undefined {
    const session = this.live.get(id);
    return session?.state === 'closed' ? undefined : session;
  }

  require(id: SessionId): Session {
    const session = this.get(id);
    if (session === undefined) throw new HarnessError('session_not_found', `session ${id} is not loaded`);
    return session;
  }

  counts(): { activeTurns: number; sessions: number } {
    const sessions = [...this.live.values()].filter((session) => session.state !== 'closed');
    return { activeTurns: sessions.filter((session) => session.state === 'running').length, sessions: sessions.length };
  }

  /** Closes a session and, first, every subagent below it. */
  async close(id: SessionId, by: string, reason: string): Promise<void> {
    await this.tree.close(id, by, reason);
    await this.live.get(id)?.close();
  }

  async closeAll(): Promise<void> {
    for (const session of this.live.values()) await this.tree.close(session.id, 'kernel', 'daemon stopped');
    await Promise.all([...this.live.values()].map((session) => session.close()));
    this.live.clear();
  }
}
