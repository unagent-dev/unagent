import { HarnessError, MIN_AUTO_COMPACT_TOKENS } from '@unagent/contracts';
import { isToolName } from '@unagent/kernel';

/** `[agent]` numeric and presentation limits validated from settings.toml. */
export interface AgentLimitsSettings {
  /** `[agent] max_steps`: model requests per turn for every agent; absent means no limit. */
  maxSteps?: number;
  /** `[agent] max_script_calls`: calls one run_script may make; absent means no limit. */
  maxScriptCalls?: number;
  /** `[agent] script_hint_after`: direct read-only calls before a run_script hint; 0 turns it off. */
  scriptHintAfter?: number;
  /** `[agent] default_presentation`: presentation fresh sessions start with; absent means native. */
  defaultPresentation?: 'native' | 'code' | 'auto';
  /** `[agent] disabled_tools`: tools left out of the model's schemas and of execution. */
  disabledTools?: string[];
  /** `[agent] defer_tools`: false turns deferred tool loading off; absent means on. */
  deferTools?: boolean;
  /** `[agent] always_loaded_tools`: tool names kept in every request on top of the core set while tools are deferred. */
  alwaysLoadedTools?: string[];
  /** `[agent] auto_compact`: context limit every session auto-compacts at (set with `/autocompact`); absent means the model's window. */
  autoCompactTokens?: number;
}

const fail = (file: string, message: string): never => {
  throw new HarnessError('config_invalid', `${file}: ${message}`);
};

const readTable = (file: string, value: unknown, path: string): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(file, `[${path}] must be a table`);
  return value as Record<string, unknown>;
};

const agentTable = (file: string, raw: unknown): Record<string, unknown> | undefined => {
  if (raw === undefined) return undefined;
  return readTable(file, raw, 'agent');
};

/** One optional positive integer of `[agent]`; absent means no limit. */
const readAgentLimit = (file: string, raw: unknown, key: 'max_steps' | 'max_script_calls'): number | undefined => {
  const value = agentTable(file, raw)?.[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) fail(file, `agent.${key} must be a positive integer`);
  return value as number;
};

/** `[agent] script_hint_after`: a non-negative integer; 0 turns the run_script hint off. */
const readHintAfter = (file: string, raw: unknown): number | undefined => {
  const value = agentTable(file, raw)?.script_hint_after;
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) fail(file, 'agent.script_hint_after must be 0 or a positive integer');
  return value as number;
};

/** `[agent] default_presentation`: the tool presentation fresh sessions start with. */
const readDefaultPresentation = (file: string, raw: unknown): AgentLimitsSettings['defaultPresentation'] => {
  const value = agentTable(file, raw)?.default_presentation;
  if (value === undefined) return undefined;
  if (value !== 'native' && value !== 'code' && value !== 'auto') {
    fail(file, 'agent.default_presentation must be one of native, code, auto');
  }
  return value as 'native' | 'code' | 'auto';
};

/**
 * `[agent] disabled_tools`: exact tool names. A name no tool has is accepted,
 * because MCP and package tools are only known once a session runs.
 */
const readDisabledTools = (file: string, raw: unknown): string[] | undefined => {
  const value = agentTable(file, raw)?.disabled_tools;
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((name) => typeof name !== 'string' || !isToolName(name))) {
    fail(file, 'agent.disabled_tools must be a list of exact tool names, such as ["channel_open"]');
  }
  return [...new Set(value as string[])];
};

/** `[agent] defer_tools`: true or false; absent keeps deferred tool loading on. */
const readDeferTools = (file: string, raw: unknown): boolean | undefined => {
  const value: unknown = agentTable(file, raw)?.defer_tools;
  if (value === undefined) return undefined;
  return typeof value === 'boolean' ? value : fail(file, 'agent.defer_tools must be true or false');
};

/** `[agent] always_loaded_tools`: exact tool names, read like `disabled_tools`. */
const readAlwaysLoadedTools = (file: string, raw: unknown): string[] | undefined => {
  const value = agentTable(file, raw)?.always_loaded_tools;
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((name) => typeof name !== 'string' || !isToolName(name))) {
    fail(file, 'agent.always_loaded_tools must be a list of exact tool names, such as ["web_fetch"]');
  }
  return [...new Set(value as string[])];
};

/** `[agent] auto_compact`: a whole token count; the effective limit is the smaller of it and the model's window. */
const readAutoCompactTokens = (file: string, raw: unknown): number | undefined => {
  const value = agentTable(file, raw)?.auto_compact;
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < MIN_AUTO_COMPACT_TOKENS) {
    fail(file, `agent.auto_compact must be a whole number of tokens of at least ${MIN_AUTO_COMPACT_TOKENS}, such as 400000`);
  }
  return value as number;
};

/** Reads every `[agent]` limit; absent keys stay absent so callers can distinguish unset. */
export const readAgentLimits = (file: string, raw: unknown): AgentLimitsSettings => {
  const maxSteps = readAgentLimit(file, raw, 'max_steps');
  const maxScriptCalls = readAgentLimit(file, raw, 'max_script_calls');
  const scriptHintAfter = readHintAfter(file, raw);
  const defaultPresentation = readDefaultPresentation(file, raw);
  const disabledTools = readDisabledTools(file, raw);
  const deferTools = readDeferTools(file, raw);
  const alwaysLoadedTools = readAlwaysLoadedTools(file, raw);
  const autoCompactTokens = readAutoCompactTokens(file, raw);
  return {
    ...(maxSteps === undefined ? {} : { maxSteps }),
    ...(maxScriptCalls === undefined ? {} : { maxScriptCalls }),
    ...(scriptHintAfter === undefined ? {} : { scriptHintAfter }),
    ...(defaultPresentation === undefined ? {} : { defaultPresentation }),
    ...(disabledTools === undefined ? {} : { disabledTools }),
    ...(deferTools === undefined ? {} : { deferTools }),
    ...(alwaysLoadedTools === undefined ? {} : { alwaysLoadedTools }),
    ...(autoCompactTokens === undefined ? {} : { autoCompactTokens }),
  };
};
