import {
  WORKSPACE_CONTRACTS,
  type AgentCatalogView,
  type CallId,
  type JsonValue,
  type ModelChoice,
  type ModelDirectory,
  type SessionHostOptions,
  type SessionId,
  type SpawnHandle,
  type ToolDefinition,
  type ToolRegistry,
  type Workspace,
} from '@unagent/contracts';
import { requireContract } from '../host/contracts.ts';
import { runWaterfall } from '../host/hooks.ts';
import { loadPlugins } from '../host/plugin-host.ts';
import type { PluginEventRegistry } from '../host/profile-check.ts';
import type { Scope } from '../host/scope.ts';
import type { EventLog } from '../log/event-log.ts';
import type { MountRegistry } from '../mounts/registry.ts';
import { startToolDeferral } from '../tools/deferral.ts';
import { denyFilteredToolRegistry, filteredToolRegistry, layeredToolRegistry } from '../tools/registry.ts';
import type { SessionGrantBroker } from '../tools/session-grants.ts';
import type { Composition, PreparedCatalog } from './catalog.ts';
import type { AutoCompactControl } from './context-limit.ts';
import type { SessionModelResolution } from './directory.ts';
import { disabledToolsFor, withHostApproval, withHostPluginSettings, withRole, withSystemPrompt, workspaceOpenOptions } from './prompt.ts';
import { Session, type SessionConfig } from './session.ts';
import { buildSessionInit, type Lineage } from './session-init.ts';
import { layeredCommandRegistry } from '../commands/registry.ts';

/**
 * What starting a session needs for as long as the kernel runs. None of it
 * belongs to one session: the profile every session forks, the shared plugin
 * event registry, and the hooks the composition root supplies per session.
 */
export interface SessionStarterOptions {
  /** The profile scope: the root of every session's own scope. */
  profile: Scope;
  events: PluginEventRegistry;
  /** Tool names only the root team may call. */
  teamTools: ReadonlySet<string>;
  /** The subagent catalog of a session whose composition root supplies none. */
  catalog: PreparedCatalog;
  mounts: { registry: MountRegistry; tools: ReadonlySet<string> };
  /** Every model a session may switch to; absent when the profile only ever runs one. */
  models?: ModelDirectory;
  /** Name of the profile's model, so `/model` can mark it before the session switches. */
  defaultModel?: string;
  now?: () => number;
  /** Persisted `[selected_model].reasoning_effort`, adopted by top-level sessions before their own switch. */
  initialEffort?: string;
  /** Told after a session's model/effort/window switches, so the daemon can persist it. */
  onModelChange?: (choice: ModelChoice, effort: string | null | undefined, contextWindow: number) => void;
  /** Persists a panel-selected compaction trigger ratio. */
  onCompactionRatioChange?: (ratio: number) => void;
  /** The kernel-wide `/autocompact` cap; every session reads it instead of keeping a copy. */
  autoCompact: AutoCompactControl;
  /** Where a session's shared team grants are kept. */
  grants: SessionGrantBroker;
  /** The handle one delegation call of a session runs through. */
  spawnHandle: (session: Session, callId: CallId, signal: AbortSignal, args: JsonValue) => SpawnHandle;
  /** Shadows process-level services per session from its resolved config and ephemeral host options. */
  provideSessionServices?: (scope: Scope, config: SessionConfig, host?: SessionHostOptions, context?: { log: EventLog }) => void | Promise<void>;
  /** Builds a fresh per-session model directory from the resolved config. */
  resolveSessionModels?: (args: { scope: Scope; config: SessionConfig; isNew: boolean }) => SessionModelResolution | undefined | Promise<SessionModelResolution | undefined>;
  /** Resolves a fresh subagent catalog for a session. */
  resolveSessionCatalog?: (args: { scope: Scope; config: SessionConfig }) => PreparedCatalog | undefined | Promise<PreparedCatalog | undefined>;
  /** Builds catalog-dependent tool definitions for a session's catalog view. */
  catalogToolsForView?: (view: AgentCatalogView) => ToolDefinition[];
}

export interface StartSessionArgs {
  id: SessionId;
  log: EventLog;
  cwd: string;
  lineage: Lineage;
  config: SessionConfig;
  host?: SessionHostOptions;
}

/** A started session plus what the manager records about where it came from. */
export interface StartedSession {
  session: Session;
  composition: Composition | null;
  /** Tools the session runs without; the agents it starts inherit the list. */
  disabledTools: readonly string[];
}

/**
 * Builds one session: forks its scope from the profile, composes the tools,
 * plugins and services it runs with, opens its workspace and constructs the
 * `Session` actor. It keeps no record of what it started; that is the session
 * manager's part.
 */
export class SessionStarter {
  private readonly options: SessionStarterOptions;

  constructor(options: SessionStarterOptions) {
    this.options = options;
  }

  async start(args: StartSessionArgs): Promise<StartedSession> {
    const hooks = this.options;
    const { profile } = this.options;
    const { id, log, lineage, config, host } = args;
    const effectiveConfig = withHostApproval(withHostPluginSettings(config, host), host);
    const scope = profile.fork(id);
    // Session-local commands layered over the shared profile/root registry, so
    // cwd-scoped contributions (project skills) never leak into other sessions.
    scope.defer(scope.provide('commands', layeredCommandRegistry(scope.get('commands'))));
    // Every session gets a private tool layer over the profile registry.
    // Session-scoped tools (e.g. per-session MCP) register here and are removed
    // with the scope; inherited profile tools remain visible but unwritable.
    const sessionTools = layeredToolRegistry(profile.get('tools'));
    const disabledTools = disabledToolsFor(config, host, lineage.disabledTools);
    let modelInit: { models?: ModelDirectory; defaultModel?: string };
    let sessionCatalog: PreparedCatalog;
    try {
      await this.compose(scope, lineage, sessionTools, disabledTools, host);
      // Let the composition root shadow process-level services with this
      // session's resolved config and ephemeral host options.
      await this.options.provideSessionServices?.(scope, effectiveConfig, host, { log });
      modelInit = await this.resolveModelInit(scope, effectiveConfig, log);
      // Fresh per-session subagent catalog (new presets/capabilities) when the
      // composition root supplies one. The catalog tools are rebuilt from this
      // view into the session layer so their schemas enumerate the fresh entries.
      sessionCatalog = (await this.options.resolveSessionCatalog?.({ scope, config: effectiveConfig })) ?? this.options.catalog;
    } catch (error) {
      // Dispose the half-built scope rather than leak the plugins and services already loaded into it.
      await scope.dispose();
      throw error;
    }
    this.registerCatalogTools(scope, sessionCatalog);
    // Deferred loading is per session: tool_search reads this session's tool layer and logs to its log.
    const deferral = startToolDeferral(effectiveConfig.toolDeferral, scope, log);
    const workspace = await this.openWorkspace(scope, args.cwd, host);
    this.contributeSessionCommands(scope, id, workspace.root, effectiveConfig);

    // `spawn` runs only after construction, so the closure never sees an unassigned binding.
    const session: Session = new Session(buildSessionInit({
      id, scope, log, workspace, effectiveConfig, config, now: this.options.now ?? Date.now, lineage,
      teamTools: this.options.teamTools, catalog: sessionCatalog, grantBroker: hooks.grants,
      spawnRisk: (args: JsonValue) => sessionCatalog.spawnRisk(args),
      spawnHandle: (callId: CallId, signal: AbortSignal, args: JsonValue) => hooks.spawnHandle(session, callId, signal, args),
      mountRegistry: this.options.mounts.registry, mountTools: this.options.mounts.tools, modelInit,
      initialEffort: this.options.initialEffort, onModelChange: this.options.onModelChange,
      onCompactionRatioChange: this.options.onCompactionRatioChange,
      autoCompactCap: () => this.options.autoCompact.currentCap(),
      pluginEvents: this.options.events, maxScriptCalls: config.maxScriptCalls, deferral,
    }));
    return { session, composition: lineage.composition ?? null, disabledTools };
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

  /** Prefers the composition root's per-session model directory over the kernel-wide startup one. */
  private async resolveModelInit(scope: Scope, config: SessionConfig, log: EventLog): Promise<{ models?: ModelDirectory; defaultModel?: string }> {
    if (this.options.resolveSessionModels === undefined) {
      return {
        ...(this.options.models === undefined ? {} : { models: this.options.models }),
        ...(this.options.defaultModel === undefined ? {} : { defaultModel: this.options.defaultModel }),
      };
    }
    const resolution = await this.options.resolveSessionModels({ scope, config, isNew: log.events.length === 0 });
    const models = resolution?.directory ?? this.options.models;
    const defaultModel = resolution?.defaultModel ?? this.options.defaultModel;
    return {
      ...(models === undefined ? {} : { models }),
      ...(defaultModel === undefined ? {} : { defaultModel }),
    };
  }

  /** The catalog tools of one session view, registered in its layer and removed with its scope. */
  private registerCatalogTools(scope: Scope, catalog: PreparedCatalog): void {
    if (this.options.catalogToolsForView === undefined) return;
    const disposers = this.options.catalogToolsForView(catalog.view).map((tool) => scope.get('tools').register(tool));
    scope.defer(() => {
      for (const dispose of disposers) dispose();
    });
  }

  private async openWorkspace(scope: Scope, cwd: string, host?: SessionHostOptions): Promise<Workspace> {
    const provider = requireContract('workspace', scope.tryGet('workspace'), WORKSPACE_CONTRACTS, ['open'], 'add workspace-local to the profile');
    return provider.open(cwd, workspaceOpenOptions(host));
  }

  /**
   * Lets profile plugins contribute session-scoped commands before the session
   * is served; a contributor failure must not prevent the session from starting.
   */
  private async contributeSessionCommands(scope: Scope, sessionId: SessionId, cwd: string, config: SessionConfig): Promise<void> {
    try {
      await runWaterfall(
        scope,
        'session/ready',
        { sessionId, cwd, commands: scope.get('commands'), tools: scope.get('tools'), pluginSettings: config.pluginSettings },
        async () => undefined,
      );
    } catch {
      // Session command contributions are best-effort; the shared commands remain.
    }
  }
}
