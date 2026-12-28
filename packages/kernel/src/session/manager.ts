import { HarnessError, SESSION_FORMAT_VERSION, WORKSPACE_CONTRACTS, type AgentCatalogView, type AgentKind, type AgentProfileSpec, type CallId, type ModelChoice, type ModelDirectory, type SessionHostOptions, type SessionId, type SessionRuntimeConfig, type ToolDefinition, type ToolRegistry } from '@unagent/contracts';
import { requireContract } from '../host/contracts.ts';
import { loadPlugins } from '../host/plugin-host.ts';
import { checkLoggedPluginEvents, runPluginRecovery } from '../host/plugin-events.ts';
import type { PluginEventRegistry } from '../host/profile-check.ts';
import type { Scope } from '../host/scope.ts';
import { newSessionId } from '../ids.ts';
import { EventLog } from '../log/event-log.ts';
import { upgradeLog } from '../log/format.ts';
import { recoverLog, type RecoveryResult } from './recovery.ts';
import { Session, type SessionConfig } from './session.ts';
import { buildSessionInit } from './session-init.ts';
import { denyFilteredToolRegistry, filteredToolRegistry, layeredToolRegistry } from '../tools/registry.ts';
import { startToolDeferral } from '../tools/deferral.ts';
import { layeredCommandRegistry } from '../commands/registry.ts';
import { runWaterfall } from '../host/hooks.ts';
import type { SessionModelResolution } from './directory.ts';
import type { Composition, PreparedCatalog } from './catalog.ts';
import { disabledToolsFor, withHostApproval, withHostPluginSettings, withRole, withSystemPrompt, workspaceOpenOptions } from './prompt.ts';
import { AgentTree, type ChildPlan } from './agent-tree.ts';
import type { MountRegistry } from '../mounts/registry.ts';

export interface CreateSessionOptions {
  cwd: string;
  profile?: string;
  host?: SessionHostOptions;
}

/** Kernel-wide defaults, or a resolver that may reload operator settings for each new session. */
export type SessionConfigResolver = SessionConfig | (() => SessionConfig | Promise<SessionConfig>);

/** Child-session facts from session/created; absent for top-level sessions. */
interface Lineage {
  parent?: { sessionId: SessionId; callId: CallId };
  name?: string;
  depth: number;
  tools?: string[];
  kind?: AgentKind;
  background?: boolean;
  /** Catalog entries it runs with, resolved: its launcher's for a subagent, its own for an agent; null is the default profile. */
  composition?: Composition | null;
  /** Root session for team-scoped runtime grants. */
  rootId?: SessionId;
  /** Every tool its launcher runs without, from settings and host options. */
  disabledTools?: readonly string[];
}

export class SessionManager {
  private readonly profile: Scope;
  private readonly config: SessionConfigResolver;
  private readonly now: () => number;
  private readonly events: PluginEventRegistry;
  private readonly teamTools: ReadonlySet<string>;
  private readonly catalog: PreparedCatalog;
  private readonly mounts: { registry: MountRegistry; tools: ReadonlySet<string> };
  /** Every model a session may switch to; absent when the profile only ever runs one. */
  private readonly models: ModelDirectory | undefined;
  /** Name of the profile's model, so `/model` can mark it before the session switches. */
  private readonly defaultModel: string | undefined;
  /** Told after a session's model/effort switches, so the daemon can persist it. */
  private readonly onModelChange:
    | ((choice: ModelChoice, effort: string | null | undefined, contextWindow: number) => void)
    | undefined;
  /** Persisted [selected_model].reasoning_effort adopted by top-level sessions before their own switch. */
  private readonly initialEffort: string | undefined;
  private readonly onCompactionRatioChange?: (ratio: number) => void;
  /** Shadows process-level services per session from its resolved config and ephemeral host options. */
  private readonly provideSessionServices: ((scope: Scope, config: SessionConfig, host?: SessionHostOptions, context?: { log: EventLog }) => void | Promise<void>) | undefined;
  /** Builds a fresh per-session model directory from the resolved config. */
  private readonly resolveSessionModels: ((args: { scope: Scope; config: SessionConfig; isNew: boolean }) => SessionModelResolution | undefined | Promise<SessionModelResolution | undefined>) | undefined;
  /** Resolves a fresh subagent catalog for a session. */
  private readonly resolveSessionCatalog: ((args: { scope: Scope; config: SessionConfig }) => PreparedCatalog | undefined | Promise<PreparedCatalog | undefined>) | undefined;
  /** Builds catalog-dependent tool definitions for a session view (plugin split). */
  private readonly catalogToolsForView: ((view: AgentCatalogView) => ToolDefinition[]) | undefined;
  /** Extra tool names from composition-root session contributions (e.g. per-session memory tools). */
  private readonly extraBaseToolNames: (() => readonly string[]) | undefined;
  /** Open subagents of live sessions. */
  readonly tree: AgentTree;
  protected readonly live = new Map<SessionId, Session>();
  /** What each live session was composed from and the tools it runs without; the agents it starts inherit both. */
  private readonly origins = new Map<SessionId, { composition: Composition | null; disabledTools: readonly string[] }>();

  constructor(
    profile: Scope, config: SessionConfigResolver, events: PluginEventRegistry, teamTools: ReadonlySet<string>, catalog: PreparedCatalog,
    mounts: { registry: MountRegistry; tools: ReadonlySet<string> }, models?: ModelDirectory, defaultModel?: string, now: () => number = Date.now,
    onModelChange?: (choice: ModelChoice, effort: string | null | undefined, contextWindow: number) => void,
    initialEffort?: string,
    provideSessionServices?: (scope: Scope, config: SessionConfig, host?: SessionHostOptions, context?: { log: EventLog }) => void | Promise<void>,
    resolveSessionModels?: (args: { scope: Scope; config: SessionConfig; isNew: boolean }) => SessionModelResolution | undefined | Promise<SessionModelResolution | undefined>,
    resolveSessionCatalog?: (args: { scope: Scope; config: SessionConfig }) => PreparedCatalog | undefined | Promise<PreparedCatalog | undefined>,
    catalogToolsForView?: (view: AgentCatalogView) => ToolDefinition[],
    extraBaseToolNames?: () => readonly string[],
    backgroundTaskMaxPerSession?: number, onCompactionRatioChange?: (ratio: number) => void,
  ) {
    this.mounts = mounts;
    this.models = models;
    this.defaultModel = defaultModel;
    this.onModelChange = onModelChange;
    this.initialEffort = initialEffort; this.onCompactionRatioChange = onCompactionRatioChange; this.provideSessionServices = provideSessionServices;
    this.resolveSessionModels = resolveSessionModels;
    this.resolveSessionCatalog = resolveSessionCatalog;
    this.catalogToolsForView = catalogToolsForView;
    this.extraBaseToolNames = extraBaseToolNames;
    this.profile = profile;
    this.config = config;
    this.events = events;
    this.teamTools = teamTools;
    this.catalog = catalog;
    this.now = now;
    this.tree = new AgentTree({
      openChild: (parent, callId, plan) => this.openChild(parent, callId, plan),
      catalog,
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
        names.push(...this.extraBaseToolNames?.() ?? []);
        return names;
      },
    });
  }

  async create(options: CreateSessionOptions): Promise<Session> {
    return this.open(options.cwd, options.profile ?? 'default', { depth: 0 }, undefined, options.host);
  }

  /** Creates and starts a child session for a subagent call. See .agents/domains/kernel-runtime/index.md (agent tree). */
  private async openChild(parent: Session, callId: CallId, plan: ChildPlan): Promise<Session> {
    // A child starts from the parent's live presentation (settings default or a
    // logged /code choice), not the stale creation-time snapshot.
    const inheritedConfig = { ...parent.runtimeConfig, defaultPresentation: parent.presentation() };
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
    return { ...defaults, ...(snapshot ?? {}) };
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

  get(id: SessionId): Session | undefined {
    const session = this.live.get(id);
    return session?.state === 'closed' ? undefined : session;
  }

  require(id: SessionId): Session {
    const session = this.get(id);
    if (session === undefined) throw new HarnessError('session_not_found', `session ${id} is not loaded`);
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
      composition: this.recompose(id, created.composition),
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
    if (recovery.requeued.length > 0) session.enqueue(recovery.requeued);
    return { session, recovery };
  }

  /** Rebuilds a subagent's composition from its log; refuses when the catalog no longer has its entries, instead of silently running it on another model. */
  private recompose(id: SessionId, spec: AgentProfileSpec | undefined): Composition | null {
    if (spec === undefined) return null;
    try {
      return this.catalog.resolve(spec);
    } catch (error) {
      throw new HarnessError('config_invalid', `session ${id} was composed from catalog entries that are gone: ${error instanceof Error ? error.message : String(error)}`);
    }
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

  /**
   * Builds a subagent's own services in its scope on top of the session's
   * private tool layer: adds capability layers and/or restricts to the allowed
   * tools, then loads its model/capability plugins and role prompt. Plugins
   * loaded here are unloaded with the session.
   */
  private async compose(scope: Scope, lineage: Lineage, baseTools: ToolRegistry, disabledTools: readonly string[], host?: SessionHostOptions): Promise<void> {
    const composition = lineage.composition ?? null;
    const extra = composition === null ? [] : [...(composition.model === null ? [] : [composition.model.plugin]), ...composition.add.flatMap((entry) => entry.plugins)];
    let registry: ToolRegistry = baseTools;
    if (extra.length > 0) registry = layeredToolRegistry(registry);
    if (lineage.tools !== undefined) registry = filteredToolRegistry(registry, lineage.tools, true);
    if (disabledTools.length > 0) registry = denyFilteredToolRegistry(registry, disabledTools);
    scope.provide('tools', registry);
    if (extra.length > 0) await loadPlugins(scope, extra);
    if (composition?.prompt != null) scope.provide('prompt', withRole(scope.tryGet('prompt'), composition.prompt));
    if (host?.systemPrompt !== undefined) scope.provide('prompt', withSystemPrompt(scope.tryGet('prompt'), host.systemPrompt));
  }

  /** Resolves the model directory/default for one session, preferring a fresh per-session factory. */
  private async resolveModelInit(
    scope: Scope,
    config: SessionConfig,
    log: EventLog,
  ): Promise<{ models?: ModelDirectory; defaultModel?: string }> {
    if (this.resolveSessionModels === undefined) {
      return {
        ...(this.models === undefined ? {} : { models: this.models }),
        ...(this.defaultModel === undefined ? {} : { defaultModel: this.defaultModel }),
      };
    }
    const resolution = await this.resolveSessionModels({ scope, config, isNew: log.events.length === 0 });
    const models = resolution?.directory ?? this.models;
    const defaultModel = resolution?.defaultModel ?? this.defaultModel;
    return {
      ...(models === undefined ? {} : { models }),
      ...(defaultModel === undefined ? {} : { defaultModel }),
    };
  }

  protected async start(id: SessionId, log: EventLog, cwd: string, lineage: Lineage, config: SessionConfig, host?: SessionHostOptions): Promise<Session> {
    const effectiveConfig = withHostApproval(withHostPluginSettings(config, host), host);
    const scope = this.profile.fork(id);
    // Session-local commands layered over the shared profile/root registry, so
    // cwd-scoped contributions (project skills) never leak into other sessions.
    scope.defer(scope.provide('commands', layeredCommandRegistry(scope.get('commands'))));
    // Every session gets a private tool layer over the profile registry.
    // Session-scoped tools (e.g. per-session MCP) register here and are removed
    // with the scope; inherited profile tools remain visible but unwritable.
    const sessionTools = layeredToolRegistry(this.profile.get('tools'));
    const disabledTools = disabledToolsFor(config, host, lineage.disabledTools);
    try {
      await this.compose(scope, lineage, sessionTools, disabledTools, host);
      // Let the composition root shadow process-level services with this
      // session's resolved config and ephemeral host options.
      await this.provideSessionServices?.(scope, effectiveConfig, host, { log });
    } catch (error) {
      await scope.dispose();
      throw error;
    }
    let modelInit: { models?: ModelDirectory; defaultModel?: string };
    let sessionCatalog: PreparedCatalog;
    try {
      modelInit = await this.resolveModelInit(scope, effectiveConfig, log);
      // Fresh per-session subagent catalog (new presets/capabilities) when the
      // composition root supplies one. The catalog tools are rebuilt from this
      // view into the session layer so their schemas enumerate the fresh entries.
      sessionCatalog = (await this.resolveSessionCatalog?.({ scope, config: effectiveConfig })) ?? this.catalog;
    } catch (error) {
      await scope.dispose();
      throw error;
    }
    if (this.catalogToolsForView !== undefined) {
      const catalogTools = this.catalogToolsForView(sessionCatalog.view);
      const disposers = catalogTools.map((tool) => scope.get('tools').register(tool));
      scope.defer(() => {
        for (const dispose of disposers) dispose();
      });
    }
    // Deferred loading is per session: tool_search reads this session's tool layer and logs to its log.
    const deferral = startToolDeferral(effectiveConfig.toolDeferral, scope, log);
    const provider = requireContract('workspace', scope.tryGet('workspace'), WORKSPACE_CONTRACTS, ['open'], 'add workspace-local to the profile');
    const workspace = await provider.open(cwd, workspaceOpenOptions(host));
    // Let profile plugins contribute session-scoped commands before the session
    // is served; a contributor failure must not prevent the session from starting.
    try {
      await runWaterfall(
        scope,
        'session/ready',
        {
          sessionId: id,
          cwd: workspace.root,
          commands: scope.get('commands'),
          tools: scope.get('tools'),
          pluginSettings: effectiveConfig.pluginSettings,
        },
        async () => undefined,
      );
    } catch {
      // Session command contributions are best-effort; the shared commands remain.
    }
    // `spawn` runs only after construction, so the closure never sees an unassigned binding.
    const session: Session = new Session(buildSessionInit({
      id, scope, log, workspace, effectiveConfig, config, now: this.now, lineage,
      teamTools: this.teamTools, catalog: sessionCatalog, grantBroker: this.tree.grants,
      spawnRisk: (args) => sessionCatalog.spawnRisk(args),
      spawnHandle: (callId, signal, args) => this.tree.handle(session, callId, signal, args),
      mountRegistry: this.mounts.registry, mountTools: this.mounts.tools, modelInit,
      initialEffort: this.initialEffort, onModelChange: this.onModelChange, onCompactionRatioChange: this.onCompactionRatioChange,
      pluginEvents: this.events, maxScriptCalls: config.maxScriptCalls, deferral,
    }));
    this.live.set(id, session);
    this.origins.set(id, { composition: lineage.composition ?? null, disabledTools });
    if (lineage.parent === undefined) this.tree.register(session, null);
    return session;
  }
}
