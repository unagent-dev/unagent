import type { ShellCapability, ShellResult } from '@unagent/contracts';
import { BackgroundTable, type BackgroundTableOptions } from './background.ts';
import { DEFAULT_SANDBOX, type SandboxConfig } from './sandbox.ts';

/**
 * Runs `/bin/sh -c` in the workspace root inside the OS sandbox (writes only to
 * the workspace and temp, no reads of credential directories, no network).
 * `sandbox: 'off'` runs it with the user's full access.
 */
export const localShell = (
  root: string,
  sandbox: SandboxConfig = DEFAULT_SANDBOX,
  backgroundOptions: BackgroundTableOptions = {},
): ShellCapability => {
  const background = new BackgroundTable(root, sandbox, backgroundOptions);
  return {
    spawn: (command, options) => background.start(command, options.sandbox),
    background: () => background.list(),
    tasks: () => background.tasks(),
    subscribeTasks: (listener) => background.subscribe(listener),
    peekTask: (id) => background.peekTask(id),
    readTaskOutput: (id) => background.readTaskLog(id),
    killTask: (id) => background.killTask(id),
    killAll: () => background.killAll(),
    async exec(command, { timeoutMs, signal, sandbox: wanted }): Promise<ShellResult> {
      // Foreground commands live in the same table and stream to the same log.
      // They do not consume the explicit-background cap until timeout promotes them.
      const entry = background.start(command, wanted, { counted: false });
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<ShellResult>((resolve) => {
        timeoutHandle = setTimeout(() => {
          if (!entry.running || signal.aborted) return;
          entry.counted = true;
          signal.removeEventListener('abort', onAbort);
          resolve({
            exitCode: null,
            stdout: entry.stdoutBuffer,
            stderr: entry.stderrBuffer,
            timedOut: true,
            backgroundTask: background.tasks().find((task) => task.id === `shell:${entry.id}`),
          });
        }, timeoutMs);
      });
      const completed = entry.done.then((): ShellResult => ({
        exitCode: entry.exitCode() ?? null,
        stdout: entry.stdoutBuffer,
        stderr: entry.stderrBuffer,
        timedOut: false,
      }));
      const onAbort = (): void => entry.kill();
      signal.addEventListener('abort', onAbort, { once: true });
      completed.then(() => signal.removeEventListener('abort', onAbort));
      const result = await Promise.race([completed, timeout]);
      if (!result.timedOut && timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      return result;
    },
  };
};
