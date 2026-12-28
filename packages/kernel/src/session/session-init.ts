import type { ModelDirectory, SessionId, Workspace } from '@unagent/contracts';
import type { Scope } from '../host/scope.ts';
import type { PluginEventRegistry } from '../host/profile-check.ts';
import type { EventLog } from '../log/event-log.ts';
import type { MountRegistry } from '../mounts/registry.ts';
import type { SessionGrantBroker } from '../tools/session-grants.ts';
import type { ToolDeferral } from '../tools/deferral.ts';
import type { PreparedCatalog } from './catalog.ts';
import { ModelSwitcher } from './model-switch.ts';
import type { SessionConfig, SessionInit } from './session.ts';

interface LineageInit {
  depth: number;
  tools?: readonly string[];
  name?: string;
  rootId?: SessionId;
}

export interface BuildSessionInitArgs {
  id: SessionId;
  scope: Scope;
  log: EventLog;
  workspace: Workspace;
  effectiveConfig: SessionConfig;
  config: SessionConfig;
  now: () => number;
  lineage: LineageInit;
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
  pluginEvents: PluginEventRegistry;
  maxScriptCalls?: number | null;
  deferral?: ToolDeferral;
}

export const createModelSwitcher = (init: SessionInit) =>
  new ModelSwitcher({
    scope: init.scope,
    log: init.log,
    contextLimit: init.config.maxContextTokens,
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
  pluginEvents: args.pluginEvents, maxScriptCalls: args.maxScriptCalls,
  ...(args.deferral === undefined ? {} : { deferral: args.deferral }),
});
