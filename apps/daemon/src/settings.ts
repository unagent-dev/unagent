import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HarnessError, isHarnessError } from '@unagent/contracts';
import { resolveApprovalConfig, type ApprovalClientConfig } from '@unagent/plugin-approval-client';
import { TomlError, parse } from 'smol-toml';
import { applyCodexDetection, builtinCodexProvider, hasCodexLogin, type CodexDetection } from './codex-provider.ts';
import { allowAllRootWarning } from './root-warning.ts';
import { BUILTIN_PLUGINS } from './profile.ts';
import { readAgentLimits } from './agent-limits-settings.ts';
import { readBackgroundTasksSettings, applyBackgroundTaskEnvOverrides, type BackgroundTasksSettings } from './background-tasks-settings.ts';
import { readAgentExtras, rejectOldSubagents, type AgentExtras } from './agent-settings.ts';
import { readMcpServers, type McpServerEntry } from './mcp-settings.ts';
import { readMemorySettings, type MemorySettings } from './memory-settings.ts';
import type { ProviderEntry } from './provider-settings.ts';
import { DEFAULT_CONTEXT_WINDOW, PLACEHOLDER_KEY, applySelectedModelEnv, envContextWindow, envTriggerRatio, hasInlineKey, readModels, type ModelEntry } from './model-settings.ts';

/** ~/.unAgent/settings.toml after validation. Keys are snake_case in the file, camelCase here. */
export interface Settings extends CodexDetection {
  /** Every `[models.<name>]`, plus the earlier `[model]` table as "default". */
  models: ModelEntry[];
  /** `[selected_model] name`: the model the main agent runs on. */
  selectedModel: string;
  /** `[selected_model] reasoning_effort`: the effort fresh top-level sessions start with. */
  selectedEffort?: string;
  /** `[selected_model] context_window`: the override fresh top-level sessions start with. */
  selectedContextWindow?: number;
  /** `[selected_model] trigger_ratio`: auto-compaction threshold share. */
  selectedTriggerRatio?: number;
  approval: ApprovalClientConfig;
  /** `[sandbox]` OS shell isolation defaults. */
  sandbox: SandboxSettings;
  /** `[background_tasks]` concurrency limits for detached agents and shell processes. */
  backgroundTasks: BackgroundTasksSettings;
  /** `[memory]` local memory extraction/consolidation; defaults filled when absent; see memory-settings.ts. */
  memory: MemorySettings;
  /** `[capabilities]` and `[presets]` a collaborating agent may be composed from; see agent-settings.ts. */
  agents?: AgentExtras;
  /** `[agent] max_steps`: model requests per turn for every agent; absent means no limit. */
  maxSteps?: number;
  /** `[agent] max_script_calls`: calls one run_script may make; absent means no limit. */
  maxScriptCalls?: number;
  /** `[agent] script_hint_after`: direct read-only calls in a turn before a result suggests run_script; 0 turns it off. */
  scriptHintAfter?: number;
  /** `[agent] default_presentation`: presentation fresh sessions start with; absent means native. */
  defaultPresentation?: 'native' | 'code' | 'auto';
  /** `[agent] disabled_tools`: tools left out of the model's schemas and of execution. */
  disabledTools?: string[];
  /** `[agent] defer_tools`: false turns deferred tool loading off; absent means on. */
  deferTools?: boolean;
  /** `[agent] always_loaded_tools`: tool names kept in every request on top of the core set while tools are deferred. */ alwaysLoadedTools?: string[];
  /** `[agent] auto_compact`: context limit every session auto-compacts at (set with `/autocompact`); absent means the model's window. */ autoCompactTokens?: number;
  /** `[steer]`: mid-turn steer presentation options. */
  steer?: { envelope?: boolean };
  /** `[mcp.servers.<name>]`: the MCP servers the daemon connects to; see mcp-settings.ts. */
  mcp?: McpServerEntry[];
  /** `[providers.<name>]`: endpoints `/model` discovers models from; see provider-settings.ts. */
  providers?: ProviderEntry[];
}

export interface ModelSettings {
  baseUrl: string;
  model: string;
  /** Inline key. Prefer `apiKeyEnv` if the file may be shared or synced. */
  apiKey?: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  /** Requests above this many (estimated) prompt tokens fail instead of being sent. */
  contextWindow: number;
  /** "enabled" | "disabled"; omitted leaves the provider default. */
  thinking?: 'enabled' | 'disabled';
  /** e.g. "low" | "high" | "max" for DeepSeek; omitted leaves the provider default. */
  reasoningEffort?: string;
  /** Server web search where the provider has one (DeepSeek's api.deepseek.com); off unless set. */
  webSearch?: boolean;
}

export { DEFAULT_CONTEXT_WINDOW };

import { DEFAULT_VALUES, SETTINGS_TEMPLATE, renderSettings, type TemplateValues } from './settings-template.ts';
import { DEFAULT_SANDBOX_SETTINGS, parseSandboxSettings, type SandboxSettings } from './sandbox-settings.ts';

export { SETTINGS_TEMPLATE, renderSettings, type TemplateValues };

const fail = (file: string, message: string): never => {
  throw new HarnessError('config_invalid', `${file}: ${message}`);
};

const readTable = (file: string, value: unknown, path: string): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(file, `[${path}] must be a table`);
  return value as Record<string, unknown>;
};

const readOptionalString = (file: string, table: Record<string, unknown>, key: string, path: string): string | undefined => {
  const value = table[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value === '') fail(file, `${path}.${key} must be a non-empty string`);
  return value as string;
};

const readKey = (file: string, model: Record<string, unknown>): Pick<ModelSettings, 'apiKey' | 'apiKeyEnv'> => {
  const apiKey = readOptionalString(file, model, 'api_key', 'model');
  const apiKeyEnv = readOptionalString(file, model, 'api_key_env', 'model');
  if (apiKey === PLACEHOLDER_KEY) {
    fail(file, 'set model.api_key to your API key (or replace that line with api_key_env = "ENV_VAR_NAME"), then run `pnpm tui` again');
  }
  if (apiKey === undefined && apiKeyEnv === undefined) fail(file, 'set model.api_key or model.api_key_env');
  return { ...(apiKey === undefined ? {} : { apiKey }), ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }) };
};

const readHeaders = (file: string, model: Record<string, unknown>): Record<string, string> | undefined => {
  if (model.headers === undefined) return undefined;
  const headers = readTable(file, model.headers, 'model.headers');
  if (Object.values(headers).some((value) => typeof value !== 'string')) fail(file, '[model.headers] values must be strings');
  return headers as Record<string, string>;
};

const readContextWindow = (file: string, model: Record<string, unknown>): number => {
  const value = model.context_window ?? DEFAULT_CONTEXT_WINDOW;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1_000) fail(file, 'model.context_window must be an integer of at least 1000');
  return value as number;
};

const readThinking = (file: string, model: Record<string, unknown>): Pick<ModelSettings, 'thinking' | 'reasoningEffort'> => {
  const thinking = model.thinking;
  if (thinking !== undefined && thinking !== 'enabled' && thinking !== 'disabled') fail(file, 'model.thinking must be "enabled" or "disabled"');
  const reasoningEffort = readOptionalString(file, model, 'reasoning_effort', 'model');
  return {
    ...(thinking === undefined ? {} : { thinking: thinking as 'enabled' | 'disabled' }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  };
};

const readWebSearch = (file: string, model: Record<string, unknown>): Pick<ModelSettings, 'webSearch'> => model.web_search === undefined ? {} : typeof model.web_search === 'boolean' ? { webSearch: model.web_search } : fail(file, 'model.web_search must be true or false');

const readModel = (file: string, raw: unknown): ModelSettings => {
  const model = readTable(file, raw, 'model');
  const baseUrl = readOptionalString(file, model, 'base_url', 'model') ?? fail(file, 'model.base_url is required');
  const name = readOptionalString(file, model, 'model', 'model') ?? fail(file, 'model.model is required');
  const headers = readHeaders(file, model);
  return {
    baseUrl,
    model: name,
    ...readKey(file, model),
    ...(headers === undefined ? {} : { headers }),
    contextWindow: readContextWindow(file, model),
    ...readThinking(file, model),
    ...readWebSearch(file, model),
  };
};

const FIELD_NAMES: Record<string, string> = {
  '"allowTools"': 'allow_tools',
  '"denyTools"': 'deny_tools',
  '"mode"': 'mode',
  '"fsScope"': 'fs_scope',
  '"sandbox"': 'sandbox',
};

/** Approval policy; validated by the approval-client plugin so the rules live in one place. */
const readApproval = (file: string, raw: unknown): Settings['approval'] => {
  const table = raw === undefined ? {} : readTable(file, raw, 'approval');
  try {
    return resolveApprovalConfig({
      mode: table.mode,
      allowTools: table.allow_tools,
      denyTools: table.deny_tools,
      allowCriticalRemoval: table.allow_critical_removal,
      sandbox: table.sandbox,
      fsScope: table.fs_scope,
    });
  } catch (error) {
    if (!isHarnessError(error)) throw error;
    const message = error.message.replace(/^approval-client: /, '').replace(/"(allowTools|denyTools|mode|sandbox|fsScope)"/, (name) => FIELD_NAMES[name] ?? name);
    return fail(file, `approval.${message}`);
  }
};

const readSandbox = (file: string, raw: unknown): SandboxSettings => {
  if (raw === undefined) return { ...DEFAULT_SANDBOX_SETTINGS };
  try {
    return parseSandboxSettings(readTable(file, raw, 'sandbox'));
  } catch (error) {
    if (isHarnessError(error)) fail(file, error.message);
    throw error;
  }
};

const parseToml = (file: string, text: string): Record<string, unknown> => {
  try {
    return parse(text);
  } catch (error) {
    if (!(error instanceof TomlError)) throw error;
    const reason = error.message.split('\n')[0]?.replace(/^Invalid TOML document: /, '') ?? 'syntax error';
    return fail(file, `invalid TOML at line ${error.line}, column ${error.column}: ${reason}`);
  }
};

/** The earlier `[model]` table, served by model-openai-compat, as the model named "default". */
const legacyEntry = (model: ModelSettings): ModelEntry => {
  const { contextWindow, ...config } = model;
  return { name: 'default', plugin: 'model-openai-compat', description: '', contextWindow, config: { ...config } };
};

const readSteerSettings = (file: string, raw: unknown): { envelope?: boolean } | undefined => {
  if (raw === undefined) return undefined;
  const table = readTable(file, raw, 'steer');
  if (table.envelope === undefined) return {};
  if (typeof table.envelope !== 'boolean') fail(file, 'steer.envelope must be a boolean');
  return { envelope: table.envelope as boolean };
};

/**
 * Parses and validates settings.toml. `env` supplies the `${VAR}` references an
 * MCP server's `env`, `headers` and `args` may contain, so a token never has to
 * be written into the file.
 */
export const parseSettings = (file: string, text: string, env: NodeJS.ProcessEnv = process.env): Settings => {
  const root = parseToml(file, text);
  const codexDetection = applyCodexDetection(file, root, env);
  rejectOldSubagents(file, root.subagents);
  const legacy = root.model === undefined ? undefined : legacyEntry(readModel(file, root.model));
  // Opt-out still lets a selection persisted by an older version resolve to the
  // built-in Codex endpoint (selection only; no login discovery).
  const virtualProviders = codexDetection.codexAutoDetect === false ? [builtinCodexProvider] : [];
  const { models, selectedModel, selectedEffort, selectedContextWindow, selectedTriggerRatio, providers } = readModels(file, root, BUILTIN_PLUGINS, legacy, virtualProviders);
  // A Codex-only proxy is injected into every Codex plugin config in memory so
  // the provider/auth/catalog fetch all use it. It is never persisted.
  const codexProxyUrl = codexDetection.codexProxyUrl;
  const resolvedModels = codexProxyUrl === undefined
    ? models
    : models.map((entry) => (entry.plugin === 'model-codex-subscription'
      ? { ...entry, config: { ...entry.config, proxyUrl: codexProxyUrl } }
      : entry));
  const agents = readAgentExtras(file, root, BUILTIN_PLUGINS);
  const agentLimits = readAgentLimits(file, root.agent);
  const steer = readSteerSettings(file, root.steer);
  const mcp = readMcpServers(file, root.mcp, env);
  const memory = readMemorySettings(file, root.memory);
  const backgroundTasks = readBackgroundTasksSettings(file, root.background_tasks);
  return {
    models: resolvedModels, selectedModel, ...(selectedEffort === undefined ? {} : { selectedEffort }),
    ...(selectedContextWindow === undefined ? {} : { selectedContextWindow }),
    ...(selectedTriggerRatio === undefined ? {} : { selectedTriggerRatio }),
    approval: readApproval(file, root.approval), sandbox: readSandbox(file, root.sandbox), backgroundTasks, memory, ...codexDetection,
    ...(agents === undefined ? {} : { agents }),
    ...agentLimits,
    ...(steer === undefined ? {} : { steer }),
    ...(mcp.length === 0 ? {} : { mcp }),
    ...(providers.length === 0 ? {} : { providers }),
  };
};

/** Environment variables override fields of the selected model, so one-off runs need no file edit. */
export const applyEnvOverrides = (settings: Settings, env: NodeJS.ProcessEnv): Settings => {
  const contextWindow = envContextWindow(env);
  const triggerRatio = envTriggerRatio(env);
  const models = settings.models.map((entry) => entry.name === settings.selectedModel
    ? applySelectedModelEnv(entry, env, contextWindow)
    : entry);
  const approval = { ...settings.approval };
  const backgroundTasks = applyBackgroundTaskEnvOverrides(settings.backgroundTasks, env);
  const criticalEnv = env.UNAGENT_ALLOW_CRITICAL_REMOVAL;
  if (criticalEnv === '1' || criticalEnv === 'true') approval.allowCriticalRemoval = true;
  else if (criticalEnv === '0' || criticalEnv === 'false') approval.allowCriticalRemoval = false;
  return {
    ...settings, models, approval, backgroundTasks,
    ...(contextWindow === undefined ? {} : { selectedContextWindow: contextWindow }),
    ...(triggerRatio === undefined ? {} : { selectedTriggerRatio: triggerRatio }),
  };
};

export type LoadResult =
  | { status: 'loaded'; settings: Settings; warnings: string[] }
  | { status: 'created'; file: string };

const readIfExists = async (file: string): Promise<string | null> => {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

const textField = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const stringList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
const objectField = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const legacyModel = (model: Record<string, unknown>): Omit<TemplateValues, 'mode' | 'allowTools' | 'denyTools'> => {
  const apiKey = textField(model.apiKey);
  const apiKeyEnv = textField(model.apiKeyEnv);
  const reasoningEffort = textField(model.reasoningEffort);
  const thinking = textField(model.thinking);
  const headers = model.headers === undefined ? undefined : (objectField(model.headers) as Record<string, string>);
  return {
    baseUrl: textField(model.baseUrl) ?? DEFAULT_VALUES.baseUrl,
    model: textField(model.model) ?? DEFAULT_VALUES.model,
    ...(apiKey === undefined && apiKeyEnv === undefined ? { apiKey: PLACEHOLDER_KEY } : {}),
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    ...(headers === undefined ? {} : { headers }),
    contextWindow: typeof model.contextWindow === 'number' ? model.contextWindow : DEFAULT_CONTEXT_WINDOW,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(thinking === undefined ? {} : { thinking }),
  };
};

/** Values of an earlier settings.json (camelCase keys); unreadable fields fall back to the defaults. */
const legacyValues = (text: string): TemplateValues | null => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const approval = objectField(objectField(raw).approval);
  const legacyMode = approval.autoAllow === 'none' ? 'ask' : textField(approval.autoAllow);
  return {
    ...legacyModel(objectField(objectField(raw).model)),
    mode: textField(approval.mode) ?? legacyMode ?? 'read-only',
    allowTools: stringList(approval.allowTools),
    denyTools: stringList(approval.denyTools),
  };
};

/** Writes settings.toml: converted from an earlier settings.json when one exists, else the template. Returns whether it converted. */
const createSettings = async (file: string): Promise<{ converted: string | null }> => {
  const legacyFile = join(dirname(file), 'settings.json');
  const legacy = await readIfExists(legacyFile);
  const values = legacy === null ? null : legacyValues(legacy);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, values === null ? SETTINGS_TEMPLATE : renderSettings(values), { mode: 0o600, flag: 'wx' });
  return { converted: values === null ? null : legacyFile };
};

export { allowAllRootWarning } from './root-warning.ts';

/**
 * Reads settings.toml. When it does not exist, converts an earlier
 * settings.json (left in place, no longer read) or writes the template;
 * both are created with mode 0600.
 */
export const loadSettings = async (file: string): Promise<LoadResult> => {
  const warnings: string[] = [];
  let text = await readIfExists(file);
  if (text === null) {
    const { converted } = await createSettings(file);
    // A local codex login lets a brand-new install skip setup and start on a default model.
    if (converted === null) {
      if (!hasCodexLogin()) return { status: 'created', file };
      return { status: 'loaded', settings: parseSettings(file, await readFile(file, 'utf8')), warnings };
    }
    warnings.push(`converted ${converted} to ${file}; settings.json is no longer read and can be deleted`);
    text = await readFile(file, 'utf8');
  }
  const settings = parseSettings(file, text);
  if (settings.approval.mode === 'allow-all') {
    warnings.push('approval.mode is "allow-all": tool calls run without asking and file tools/shell run with full user access (no workspace or OS sandbox confinement); critical-path rm/rmdir still asks unless allow_critical_removal is true');
    const uid = process.platform === 'win32' || typeof process.getuid !== 'function' ? undefined : process.getuid();
    const rootWarning = allowAllRootWarning(uid, settings.approval.mode);
    if (rootWarning !== null) warnings.push(rootWarning);
  }
  // POSIX permission bits are meaningful and enforced here. On Windows the
  // mode bits are emulated from the read-only attribute and always look
  // permissive (0666); file access is governed by ACLs, so the chmod warning
  // would be a false positive for every file.
  if (process.platform !== 'win32') {
    const mode = (await stat(file)).mode & 0o777;
    if (hasInlineKey(settings.models) && (mode & 0o077) !== 0) {
      warnings.push(`${file} contains an API key and is readable by other users (mode ${mode.toString(8)}); run: chmod 600 ${file}`);
    }
  }
  return { status: 'loaded', settings, warnings };
};
