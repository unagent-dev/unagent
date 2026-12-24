import { configObject, definePlugin, HarnessError } from '@unagent/contracts';
import { createLocalWorkspace, type LocalWorkspaceOptions } from './local.ts';
import { DEFAULT_MAX_BACKGROUND_PROCESSES } from './background.ts';
import { ProcessTaskJournal } from './task-journal.ts';
import { DEFAULT_SANDBOX, type SandboxConfig } from './sandbox.ts';

export { isInside, resolveInside } from './boundary.ts';
export { createLocalWorkspace, localWorkspaceProvider } from './local.ts';
export { localShell } from './shell.ts';
export { DEFAULT_SANDBOX, bwrapArgs, defaultAllowRead, defaultDenyRead, launchFor, seatbeltProfile, type SandboxConfig } from './sandbox.ts';

/** Operator [sandbox] defaults for the OS shell isolation layer. */
export interface WorkspaceLocalConfig {
  mode: 'auto' | 'off';
  network: boolean;
  writable: string[];
  taskDir?: string;
  maxBackgroundProcesses?: number;
}

/**
 * File access is confined to the session directory by the workspace provider;
 * the approval mode selects fullFs/sandbox-off per call. The config sets the
 * OS-sandbox implementation defaults (mode/network/extra writable dirs).
 */
export const workspaceLocal = definePlugin<WorkspaceLocalConfig>({
  name: 'workspace-local',
  provides: ['workspace'],
  resolveConfig(raw) {
    const config = configObject('workspace-local', raw);
    const mode = config.mode === undefined ? 'auto' : config.mode;
    if (mode !== 'auto' && mode !== 'off') {
      throw new HarnessError('config_invalid', 'workspace-local: "mode" must be one of auto, off');
    }
    const network = config.network === undefined ? false : config.network;
    if (typeof network !== 'boolean') {
      throw new HarnessError('config_invalid', 'workspace-local: "network" must be a boolean');
    }
    const writable = Array.isArray(config.writable)
      ? config.writable.filter((entry): entry is string => typeof entry === 'string')
      : [];
    const taskDir = typeof config.taskDir === 'string' && config.taskDir !== '' ? config.taskDir : undefined;
    const maxBackgroundProcesses = config.maxBackgroundProcesses === undefined
      ? DEFAULT_MAX_BACKGROUND_PROCESSES
      : config.maxBackgroundProcesses;
    if (typeof maxBackgroundProcesses !== 'number' || !Number.isInteger(maxBackgroundProcesses) || maxBackgroundProcesses < 1 || maxBackgroundProcesses > 10_000) {
      throw new HarnessError('config_invalid', 'workspace-local: "maxBackgroundProcesses" must be an integer from 1 to 10000');
    }
    return { mode, network, writable, ...(taskDir === undefined ? {} : { taskDir }), maxBackgroundProcesses };
  },
  apply(ctx, config) {
    const sandbox: SandboxConfig = {
      ...DEFAULT_SANDBOX,
      mode: config.mode,
      network: config.network,
      writable: config.writable,
    };
    const journal = config.taskDir === undefined ? undefined : new ProcessTaskJournal(config.taskDir);
    const options: LocalWorkspaceOptions = {
      ...(journal === undefined ? {} : { journal }),
      ...(config.taskDir === undefined ? {} : { logDir: `${config.taskDir}/logs` }),
      maxTasks: config.maxBackgroundProcesses,
    };
    ctx.provide('workspace', createLocalWorkspace(sandbox, options));
  },
});
