import type { AgentKind, CallId, JsonValue, ModelChoice, ModelDirectory, SessionId, SpawnHandle, Workspace } from '@unagent/contracts';
import type { Scope } from '../host/scope.ts';
import type { PluginEventRegistry } from '../host/profile-check.ts';
import type { EventLog } from '../log/event-log.ts';
import type { MountRegistry } from '../mounts/registry.ts';
import type { SessionGrantBroker } from '../tools/session-grants.ts';
import type { ToolDeferral } from '../tools/deferral.ts';
import { ModelSwitcher } from './model-switch.ts';
import type { Composition, PreparedCatalog } from './catalog.ts';
import type { SessionConfig } from './config.ts';

/**
 * What a `Session` is constructed from. The session manager's starter fills it in through
 * {@link buildSessionInit}; the part factories below turn it into the session's model switch and grants.
 */
export interface SessionInit {
  id: SessionId;
  scope: Scope;
  log: EventLog;
  cwd: string;
  workspace: Workspace;
  config: SessionConfig;
  now?: () => number;
  /** 0 for a top-level session; a subagent's child is its parent's depth + 1. */
  depth?: number;
  /** Tools this session may use; undefined means every registered tool. */
  tools?: readonly string[];
  /** Set for subagent sessions: the name the parent gave it. */
  name?: string;
  teamTools?: ReadonlySet<string>;
  /** Risk of a delegation call from its input; see PipelineOptions.spawnRisk. */
  spawnRisk?: (args: JsonValue) => 'low' | 'high';
  /** The SpawnHandle for one call of a delegation tool. */
  spawnHandle?: (callId: CallId, signal: AbortSignal, args: JsonValue) => SpawnHandle;
  /** Plugins this agent may load at runtime, and the kernel tools that load them. */
  mountable?: MountRegistry;
  mountTools?: ReadonlySet<string>;
  /** `[agent] max_script_calls`; null or absent means no limit. */
  maxScriptCalls?: number | null;
  /** The models this session may switch to; absent means it runs the profile's model only. */
  models?: ModelDirectory;
  /** The subagent catalog this session's delegation tools resolve against. */
  catalog: PreparedCatalog;
  /** Shared root-team approval grants. */
  grantBroker?: SessionGrantBroker;
  /** Root session id used to scope shared grants. */
  grantScope?: SessionId;
  /** Name of the profile's model, for `/model` to mark: what the session runs until it switches. */
  defaultModel?: string;
  /** Persisted `[selected_model].reasoning_effort`, adopted only before the session's own switch. */
  initialEffort?: string;
  /** Told after a switch is logged, so the daemon can write model/effort/window back to settings.toml. */
  onModelChange?: (choice: ModelChoice, effort: string | null | undefined, contextWindow: number) => void;
  /** Persists a panel-selected compaction trigger ratio. */
  onCompactionRatioChange?: (ratio: number) => void;
  /** Reads the kernel-wide `/autocompact` cap; absent when no cap can be set for this session. */
  autoCompactCap?: () => number | undefined;
  /** Deferred tool loading bound to this session's log and tool layer. */
  deferral?: ToolDeferral;
  /** Plugin event registry, passed to model steps for compaction salvage writes. */
  pluginEvents?: PluginEventRegistry;
}
/** What kind of session to start: a top-level one, or a subagent with what its launcher passes down. */
export interface Lineage {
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


export interface BuildSessionInitArgs {
  id: SessionId;
  scope: Scope;
  log: EventLog;
  workspace: Workspace;
  effectiveConfig: SessionConfig;
  config: SessionConfig;
  now: () => number;
  lineage: Lineage;
  teamTools: ReadonlySet<string>;
  catalog: PreparedCatalog;
  grantBroker: SessionGrantBroker;
  spawnRisk: SessionInit['spawnRisk'];
  spawnHandle: SessionInit['spawnHandle'];
  mountRegistry: MountRegistry;
  mountTools: ReadonlySet<string>;
  modelInit: { models?: ModelDirectory; defaultModel?: string };
  initialEffort?: string;
  onModelChange?: SessionInit['onModelChange'];
  onCompactionRatioChange?: SessionInit['onCompactionRatioChange'];
  autoCompactCap?: SessionInit['autoCompactCap'];
  pluginEvents: PluginEventRegistry;
  maxScriptCalls?: number | null;
  deferral?: ToolDeferral;
}

export const createModelSwitcher = (init: SessionInit) =>
  new ModelSwitcher({
    scope: init.scope,
    log: init.log,
    contextLimit: init.config.maxContextTokens,
    autoCompactCap: init.autoCompactCap ?? (() => init.config.autoCompactTokens),
    initialEffort: init.initialEffort,
    ...(init.models === undefined ? {} : { directory: init.models }),
    ...(init.defaultModel === undefined ? {} : { defaultModel: init.defaultModel }),
    ...(init.onModelChange === undefined ? {} : { onChange: init.onModelChange }),
  });

export const createSharedGrants = (init: SessionInit) => {
  if (init.grantBroker === undefined || init.grantScope === undefined) return undefined;
  const broker = init.grantBroker;
  const scope = init.grantScope;
  return { has: (key: string) => broker.has(scope, key), add: (key: string) => broker.add(scope, key) };
};

export const buildSessionInit = (args: BuildSessionInitArgs): SessionInit => ({
  id: args.id, scope: args.scope, log: args.log, cwd: args.workspace.root, workspace: args.workspace,
  config: args.effectiveConfig, now: args.now, depth: args.lineage.depth,
  ...(args.lineage.tools === undefined ? {} : { tools: args.lineage.tools }),
  ...(args.lineage.name === undefined ? {} : { name: args.lineage.name }),
  teamTools: args.teamTools, catalog: args.catalog, grantBroker: args.grantBroker,
  grantScope: args.lineage.rootId ?? args.id, spawnRisk: args.spawnRisk, spawnHandle: args.spawnHandle,
  mountable: args.mountRegistry, mountTools: args.mountTools, ...args.modelInit,
  ...(args.lineage.depth !== 0 ? {} : { initialEffort: args.config.initialEffort ?? args.initialEffort }),
  ...(args.onModelChange === undefined ? {} : { onModelChange: args.onModelChange }),
  ...(args.onCompactionRatioChange === undefined ? {} : { onCompactionRatioChange: args.onCompactionRatioChange }),
  ...(args.autoCompactCap === undefined ? {} : { autoCompactCap: args.autoCompactCap }),
  pluginEvents: args.pluginEvents, maxScriptCalls: args.maxScriptCalls,
  ...(args.deferral === undefined ? {} : { deferral: args.deferral }),
});
