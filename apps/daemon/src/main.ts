import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isHarnessError, type ModelChoice, type PluginEntry, type SessionHostOptions } from '@unagent/contracts';
import { MEMORY_TOOL_NAMES } from '@unagent/plugin-memory-local';
import { createKernel, type AgentCatalog, type EventLog, type ModelEntrySpec, type SessionConfig } from '@unagent/kernel';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { computeBuildId, hashText, settingsPath, socketEndpoint, unagentHome } from '@unagent/protocol';
import { BUILTIN_PLUGINS, defaultProfile, loadProfileFile, modelEntries } from './profile.ts';
import { agentCatalog } from './agent-settings.ts';
import { selectedModel } from './model-settings.ts';
import { startServer } from './server.ts';
import { startStdioServer } from './stdio-server.ts';
import { runAcpBridge, runAcpLocal } from './acp/acp-entry.ts';
import { applyEnvOverrides, loadSettings, type Settings } from './settings.ts';
import { restartRequiredSettingsHash } from './settings-policy.ts';
import { sessionConfigFromSettings } from './session-settings.ts';
import { provideApprovalSession } from './session-services.ts';
import { readNetworkSettingsFromToml } from './network-settings.ts';
import { resolveNetworkProxy } from './network-proxy.ts';
import { applyNetworkProxy } from './apply-network-proxy.ts';
import { provideAttachmentReader } from './attachment-store.ts';
import { attachSessionMcpServers, createSessionMcpHook } from './session-mcp.ts';
import { createSessionCatalogResolver } from './session-catalog.ts';
import { resolveCliVersion } from './version.ts';
import { createModelDiscovery, createSessionModelResolver } from './session-models.ts';
import { selectedModelTarget, writeAutoCompactTokens, writeSelectedModel, writeSelectedTriggerRatio } from './settings-write.ts';
import { createSetupController, type SetupInitialState } from './setup.ts';
import { setupProfile } from './setup-profile.ts';

const { values } = parseArgs({
  options: {
    'data-dir': { type: 'string' },
    socket: { type: 'string' },
    profile: { type: 'string' },
    stdio: { type: 'boolean' },
    acp: { type: 'boolean' },
    settings: { type: 'string' },
    version: { type: 'boolean' },
  },
});

if (values.version === true) {
  console.log(await resolveCliVersion());
  process.exit(0);
}

const exitWith = (message: string): never => {
  console.error(`unagent-daemon: ${message}`);
  process.exit(1);
};


const home = unagentHome();
const dataDir = resolve(values['data-dir'] ?? home);
const stdioMode = values.stdio === true;
const acpMode = values.acp === true;
const socketPath = resolve(values.socket ?? socketEndpoint(dataDir));
const settingsFile = resolve(values.settings ?? settingsPath(home));

// Proxy is process-wide and startup-only. Environment variables take precedence
// over settings.toml; invalid settings are reported by the normal settings loader.
const earlyNetworkSettings = await readNetworkSettingsFromToml(settingsFile, readFile).catch((error) => {
  console.warn(`unagent-daemon: could not read network proxy settings: ${error instanceof Error ? error.message : String(error)}`);
  return undefined;
});
try {
  applyNetworkProxy(resolveNetworkProxy(earlyNetworkSettings));
} catch (error) {
  console.warn(`unagent-daemon: ignoring invalid proxy configuration: ${error instanceof Error ? error.message : String(error)}`);
}

if (stdioMode || acpMode) {
  const safeStringify = (value: unknown): string => {
    try { return typeof value === 'string' ? value : JSON.stringify(value); } catch { return String(value); }
  };
  const writeStderr = (args: unknown[]): void => {
    process.stderr.write(`${args.map((value) => typeof value === 'string' ? value : safeStringify(value)).join(' ')}\n`);
  };
  console.log = (...args: unknown[]) => writeStderr(args);
  console.info = (...args: unknown[]) => writeStderr(args);
  console.debug = (...args: unknown[]) => writeStderr(args);
}

if (acpMode && values.socket !== undefined) await runAcpBridge(socketPath, await resolveCliVersion());

/** Startup defaults. New sessions additionally re-read the few operator limits that are safe to scope per session. */
let startupSessionConfig: Partial<SessionConfig> = {};
/** Subagent catalog from settings.toml; profile files do not define one. */
let subagents: AgentCatalog | undefined;
/** Models `/model` may switch to; a profile file has none, so it keeps the startup model. */
let models: ModelEntrySpec[] | undefined;
/** The model the profile starts with, marked in `/model` until the session switches. */
let selected: string | undefined;
/** `[selected_model].reasoning_effort`: the effort fresh top-level sessions start with. */
let initialEffort: string | undefined;
/** Daemon-wide detached-agent concurrency limit from settings/env. */
let backgroundTaskMaxPerSession: number | undefined;
/** Settings file this daemon runs with, reported to clients so they can spot later edits. */
let loadedSettings: { path: string; hash: string; restartHash: string | null } | null = null;
/** Writes a session's model back as `selected_model`; unset with --profile, which has no settings file. */
let onModelChange:
  | ((choice: ModelChoice, effort: string | null | undefined, contextWindow: number) => Promise<void>)
  | undefined;
let selectedTriggerRatio: number | undefined;
/** Writes the `/autocompact` limit back to settings.toml; unset with --profile, which has no settings file. */
let onAutoCompactChange: ((tokens: number | null) => Promise<void>) | undefined;

/** Persist a `/autocompact` limit before the kernel applies it: a failed write must change nothing. */
const persistAutoCompact = (file: string) =>
  async (tokens: number | null): Promise<void> => {
    await writeAutoCompactTokens(file, tokens);
    // The daemon's own write is not a change it should be restarted for. The
    // cap is saved by now, so failing to note that is logged, not reported as a failed save.
    try {
      loadedSettings = {
        path: file,
        hash: hashText(await readFile(file, 'utf8')),
        restartHash: await restartRequiredSettingsHash(file),
      };
    } catch (error) {
      console.error(`unagent-daemon: could not refresh the settings hash after saving the auto-compaction limit: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

/** Remember the model a session switched to, so the next daemon start runs it. */
const rememberModel = (file: string, settings: Settings) =>
  async (
    choice: ModelChoice,
    effort: string | null | undefined,
    contextWindow: number,
  ): Promise<void> => {
    const target = selectedModelTarget(choice, (settings.providers ?? []).map((provider) => provider.name));
    try {
      // A concrete effort pins [selected_model].reasoning_effort; null (reset to default)
      // and undefined (switch to a model with no effort choice) both clear it, matching the
      // session's reset override so a restart cannot re-pin the old model's level.
      // Only persist a context override when it differs from the model directory value.
      const contextWindowOverride = contextWindow === choice.contextWindow ? undefined : contextWindow;
      await writeSelectedModel(file, target, effort, contextWindowOverride, selectedTriggerRatio);
      // The daemon's own write is not a change it should be restarted for.
      loadedSettings = {
        path: file,
        hash: hashText(await readFile(file, 'utf8')),
        restartHash: await restartRequiredSettingsHash(file),
      };
    } catch (error) {
      console.error(`unagent-daemon: could not save model/effort selection: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

const rememberCompactionRatio = (file: string) => async (ratio: number): Promise<void> => {
  try {
    await writeSelectedTriggerRatio(file, ratio);
    selectedTriggerRatio = ratio;
    loadedSettings = {
      path: file,
      hash: hashText(await readFile(file, 'utf8')),
      restartHash: await restartRequiredSettingsHash(file),
    };
  } catch (error) {
    console.error(`unagent-daemon: could not save compaction ratio: ${error instanceof Error ? error.message : String(error)}`);
  }
};

/** Reloads settings for a newly created session without changing already-running sessions. */
const resolveSessionConfig = async (): Promise<Partial<SessionConfig>> => {
  if (values.profile !== undefined) return startupSessionConfig;
  const loaded = await loadSettings(settingsFile);
  if (loaded.status === 'created') throw new Error('unagent-daemon: created ' + loaded.file + '; configure it and create a new session');
  const settings = applyEnvOverrides(loaded.settings, process.env);
  return {
    ...startupSessionConfig,
    ...(settings.maxScriptCalls === undefined ? {} : { maxScriptCalls: settings.maxScriptCalls }),
    ...(settings.scriptHintAfter === undefined ? {} : { scriptHintEvery: settings.scriptHintAfter }),
    ...sessionConfigFromSettings(settings),
  };
};

interface DefaultPluginsPreparation {
  plugins: PluginEntry[];
  setup?: SetupInitialState;
}

const buildDefaultPlugins = async (): Promise<DefaultPluginsPreparation> => {
  const file = settingsFile;
  const loaded = await loadSettings(file);
  if (loaded.status === 'created') {
    return {
      plugins: [],
      setup: { reason: 'missing', error: 'No model is configured in ' + loaded.file },
    };
  }
  for (const warning of loaded.warnings) console.warn(`unagent-daemon: warning: ${warning}`);
  loadedSettings = {
    path: file,
    hash: hashText(await readFile(file, 'utf8')),
    restartHash: await restartRequiredSettingsHash(file),
  };
  const settings = applyEnvOverrides(loaded.settings, process.env);
  selectedTriggerRatio = settings.selectedTriggerRatio;
  const chosen = selectedModel(settings);
  startupSessionConfig = {
    maxContextTokens: chosen.contextWindow,
    ...(settings.maxScriptCalls === undefined ? {} : { maxScriptCalls: settings.maxScriptCalls }),
    ...(settings.scriptHintAfter === undefined ? {} : { scriptHintEvery: settings.scriptHintAfter }),
  };
  subagents = agentCatalog(settings, BUILTIN_PLUGINS);
  // Use the same history-compatible choices as the per-session directory.
  models = modelEntries(settings, chosen.plugin);
  selected = chosen.name;
  initialEffort = settings.selectedEffort;
  backgroundTaskMaxPerSession = settings.backgroundTasks.maxAgentTasks;
  onModelChange = rememberModel(file, settings);
  onAutoCompactChange = persistAutoCompact(file);
  return { plugins: defaultProfile(dataDir, settings) };
};

let setupMode = false;
let setupController = createSetupController(settingsFile, { reason: 'missing' });
let plugins: PluginEntry[];
if (values.profile !== undefined) {
  plugins = await loadProfileFile(values.profile).catch((error: unknown) => exitWith(error instanceof Error ? error.message : String(error)));
} else {
  let preparation: DefaultPluginsPreparation;
  try {
    preparation = await buildDefaultPlugins();
  } catch (error) {
    if (!isHarnessError(error, 'config_invalid')) {
      exitWith(error instanceof Error ? error.message : String(error));
    }
    preparation = {
      plugins: [],
      setup: { reason: 'invalid_settings', error: error instanceof Error ? error.message : String(error) },
    };
  }
  if (preparation.setup !== undefined) {
    setupMode = true;
    setupController = createSetupController(settingsFile, preparation.setup);
    plugins = [...setupProfile(dataDir)];
    console.warn(`unagent-daemon: model setup required: ${preparation.setup.error ?? 'configuration is incomplete'}`);
  } else {
    plugins = preparation.plugins;
  }
}
const modelDiscovery = setupMode || values.profile !== undefined ? undefined : createModelDiscovery(settingsFile, dataDir);
const resolveSessionModels =
  setupMode || values.profile !== undefined || modelDiscovery === undefined
    ? undefined
    : createSessionModelResolver(settingsFile, dataDir, modelDiscovery);
const provideSessionMcp = setupMode || values.profile !== undefined ? undefined : createSessionMcpHook(settingsFile);
const resolveSessionCatalog =
  setupMode || values.profile !== undefined || modelDiscovery === undefined
    ? undefined
    : createSessionCatalogResolver(settingsFile, modelDiscovery);
const extraBaseToolNames = setupMode || values.profile !== undefined ? undefined : () => [...MEMORY_TOOL_NAMES];
const provideSessionServices = async (
  scope: Parameters<typeof provideApprovalSession>[0],
  config: Parameters<typeof provideApprovalSession>[1],
  host?: SessionHostOptions,
  context?: { log: EventLog },
): Promise<void> => {
  await provideApprovalSession(scope, config);
  if (context !== undefined) provideAttachmentReader(scope, context.log);
  await provideSessionMcp?.(scope);
  if (host?.mcpServers !== undefined && host.mcpServers.length > 0) {
    await attachSessionMcpServers(scope, dataDir, host.mcpServers);
  }
};
const kernelOptions = setupMode
  ? { plugins }
  : {
      plugins,
      session: resolveSessionConfig,
      provideSessionServices,
      ...(extraBaseToolNames === undefined ? {} : { extraBaseToolNames }),
      ...(resolveSessionModels === undefined ? {} : { resolveSessionModels }),
      ...(resolveSessionCatalog === undefined ? {} : { resolveSessionCatalog }),
      ...(subagents === undefined ? {} : { subagents }),
      ...(models === undefined ? {} : { models }),
      ...(selected === undefined ? {} : { selectedModel: selected }),
      ...(initialEffort === undefined ? {} : { initialEffort }),
      ...(backgroundTaskMaxPerSession === undefined ? {} : { backgroundTaskMaxPerSession }),
      // ACP selections stay in the session log, not the operator settings file.
      ...(acpMode ? {} : { onModelChange: (choice: ModelChoice, effort: string | null | undefined, contextWindow: number) => void onModelChange?.(choice, effort, contextWindow) }),
      onCompactionRatioChange: (ratio: number) => void rememberCompactionRatio(settingsFile)(ratio),
      ...(onAutoCompactChange === undefined ? {} : { onAutoCompactChange }),
    };
const kernel = await createKernel(kernelOptions).catch(async (error: unknown) => {
  // Structurally valid settings can still fail when a model plugin resolves its
  // environment/key. Fall back to setup mode instead of terminating the daemon.
  if (!setupMode && values.profile === undefined && isHarnessError(error, 'config_invalid')) {
    setupMode = true;
    setupController = createSetupController(settingsFile, { reason: 'invalid_model', error: error.message });
    console.warn(`unagent-daemon: model setup required: ${error.message}`);
    try {
      // Do not reuse kernelOptions: its subagent/model catalog can trial-load
      // the same broken model config and fail setup kernel construction again.
      return await createKernel({ plugins: setupProfile(dataDir) });
    } catch (setupError) {
      return exitWith(setupError instanceof Error ? setupError.message : String(setupError));
    }
  }
  return exitWith(error instanceof Error ? error.message : String(error));
});
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const build = await computeBuildId(repoRoot);
const version = await resolveCliVersion();
let stopping = false;
const shutdown = async (signal: string, server?: { close(): void | Promise<void> }): Promise<void> => {
  if (stopping) return;
  stopping = true;
  console.error(`unagent-daemon: ${signal}, shutting down`);
  try {
    const workspace = kernel.root.tryGet('workspace') as { shell?: { killAll?: () => void } } | undefined;
    workspace?.shell?.killAll?.();
    await server?.close();
  } finally {
    await kernel.dispose();
    process.exit(0);
  }
};

const control = {
  info: { name: stdioMode ? 'unagent-app-server' : 'unagent-daemon', version, build, pid: process.pid, settings: loadedSettings },
  shutdown: (reason: string) => void shutdown(`client request (${reason})`),
  mode: setupMode ? ('setup' as const) : ('normal' as const),
  ...(setupMode ? { setup: setupController } : {}),
};

if (stdioMode || acpMode) {
  if (acpMode) await runAcpLocal(kernel, version, shutdown);
  startStdioServer(kernel, control, undefined, (reason) => void shutdown(reason));
  console.error(`unagent app-server stdio ready (build ${build}, pid ${process.pid})`);
  await new Promise<void>(() => undefined);
} else {
  const server = await startServer(kernel, socketPath, control).catch(async (error: unknown) => {
    await kernel.dispose();
    return exitWith(error instanceof Error ? error.message : String(error));
  });
  console.log(`${setupMode ? 'unagent-daemon setup listening' : 'unagent-daemon listening'} on ${socketPath} (build ${build}, pid ${process.pid})`);
  process.on('SIGTERM', () => void shutdown('SIGTERM', server));
  process.on('SIGINT', () => void shutdown('SIGINT', server));
}
