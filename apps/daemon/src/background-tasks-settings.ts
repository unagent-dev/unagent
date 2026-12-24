import { HarnessError } from '@unagent/contracts';

/** Operator limits for detached agents and live shell processes. */
export interface BackgroundTasksSettings {
  /** Concurrent detached `subagent`/`start_agent` runs per parent session. */
  maxAgentTasks: number;
  /** Concurrent/kept background shell processes per workspace table. */
  maxShellProcesses: number;
}

export const DEFAULT_BACKGROUND_TASKS_SETTINGS: BackgroundTasksSettings = {
  maxAgentTasks: 16,
  maxShellProcesses: 16,
};

const fail = (file: string, message: string): never => {
  throw new HarnessError('config_invalid', `${file}: ${message}`);
};

const readPositiveInteger = (
  file: string,
  table: Record<string, unknown>,
  key: 'max_agent_tasks' | 'max_shell_processes',
): number | undefined => {
  const value = table[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 10_000) {
    fail(file, `background_tasks.${key} must be an integer from 1 to 10000`);
  }
  return value as number;
};

const readEnvPositiveInteger = (env: NodeJS.ProcessEnv, key: string): number | undefined => {
  const raw = env[key];
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 10_000) {
    throw new HarnessError('config_invalid', `${key} must be an integer from 1 to 10000`);
  }
  return value;
};

export const readBackgroundTasksSettings = (
  file: string,
  raw: unknown,
): BackgroundTasksSettings => {
  if (raw === undefined) return { ...DEFAULT_BACKGROUND_TASKS_SETTINGS };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    fail(file, '[background_tasks] must be a table');
  }
  const table = raw as Record<string, unknown>;
  return {
    maxAgentTasks: readPositiveInteger(file, table, 'max_agent_tasks') ?? DEFAULT_BACKGROUND_TASKS_SETTINGS.maxAgentTasks,
    maxShellProcesses: readPositiveInteger(file, table, 'max_shell_processes') ?? DEFAULT_BACKGROUND_TASKS_SETTINGS.maxShellProcesses,
  };
};

export const applyBackgroundTaskEnvOverrides = (
  settings: BackgroundTasksSettings,
  env: NodeJS.ProcessEnv = process.env,
): BackgroundTasksSettings => ({
  maxAgentTasks: readEnvPositiveInteger(env, 'UNAGENT_MAX_BACKGROUND_AGENT_TASKS') ?? settings.maxAgentTasks,
  maxShellProcesses: readEnvPositiveInteger(env, 'UNAGENT_MAX_BACKGROUND_SHELL_PROCESSES') ?? settings.maxShellProcesses,
});
