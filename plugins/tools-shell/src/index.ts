import { configNumber, configObject, definePlugin, type BackgroundProcess, type ExecContext, type JsonValue, type ToolDefinition, type ToolResult } from '@unagent/contracts';

export interface ToolsShellConfig {
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
}

const failed = (message: string): ToolResult => ({ status: 'error', code: 'failed', message });
const MAX_WAIT_MS = 30_000;

const jobView = (job: BackgroundProcess): JsonValue => ({ id: job.id, command: job.command, running: job.running, exitCode: job.exitCode() ?? null });

const jobOf = (ctx: ExecContext, id: string): BackgroundProcess | undefined => ctx.shell.background?.().find((job) => job.id === id);

/** Waits up to `waitMs` for the job to exit, waking early on exit or interrupt. */
const settle = async (job: BackgroundProcess, waitMs: number, signal: AbortSignal): Promise<void> => {
  const until = Date.now() + waitMs;
  while (job.running && Date.now() < until && !signal.aborted) await new Promise((resolve) => setTimeout(resolve, 50));
};

export const createShellTool = (config: ToolsShellConfig): ToolDefinition => ({
  name: 'shell',
  description: [
    'Run a shell command in the workspace root (POSIX /bin/sh on macOS/Linux; Git Bash or cmd.exe on Windows x64). Returns exit code, stdout and stderr.',
    'With background: true it starts the command (a dev server, a watcher, a long build) and returns its id at once; read its output with shell_output and stop it with shell_kill. A foreground command that reaches its timeout is automatically moved to the background and returns its task id.',
  ].join(' '),
  input: {
    type: 'object',
    properties: {
      command: { type: 'string', minLength: 1 },
      timeoutMs: { type: 'integer', minimum: 1, maximum: config.maxTimeoutMs },
      background: { type: 'boolean', description: 'Start it and return at once; it runs until it exits, is killed, or the session closes.' },
    },
    required: ['command'],
    additionalProperties: false,
  },
  annotations: { destructive: true },
  async execute(input, ctx) {
    const { command, timeoutMs, background } = input as { command: string; timeoutMs?: number; background?: boolean };
    if (background === true) {
      if (ctx.shell.spawn === undefined) return failed('this workspace cannot run background commands');
      try {
        return { status: 'ok', output: jobView(ctx.shell.spawn(command, {})) };
      } catch (error) {
        return failed(error instanceof Error ? error.message : String(error));
      }
    }
    try {
      const result = await ctx.shell.exec(command, { timeoutMs: timeoutMs ?? config.defaultTimeoutMs, signal: ctx.signal });
      const output = {
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        stdout: result.stdout,
        stderr: result.stderr,
        ...(result.backgroundTask === undefined ? {} : { backgroundTask: result.backgroundTask }),
        ...(result.backgroundTask === undefined ? {} : {
          note: `Command exceeded its timeout and was moved to background as ${result.backgroundTask.id}; use shell_output or shell_kill.`,
        }),
      } as unknown as JsonValue;
      return { status: 'ok', output };
    } catch (error) {
      return { status: 'error', code: 'failed', message: error instanceof Error ? error.message : String(error) };
    }
  },
});

export const shellOutputTool: ToolDefinition = {
  name: 'shell_output',
  description: 'Read new output of a background command (only what arrived since the last read) and whether it is still running; waitMs waits up to that long for it to finish. Without id, lists the background commands.',
  input: {
    type: 'object',
    properties: { id: { type: 'string' }, waitMs: { type: 'integer', minimum: 0, maximum: MAX_WAIT_MS } },
    additionalProperties: false,
  },
  annotations: { readOnly: true },
  async execute(input, ctx): Promise<ToolResult> {
    const { id, waitMs } = input as { id?: string; waitMs?: number };
    if (id === undefined) return { status: 'ok', output: { jobs: (ctx.shell.background?.() ?? []).map(jobView) } };
    const job = jobOf(ctx, id);
    if (job === undefined) return failed(`no background command "${id}"; call shell_output without id to list them`);
    await settle(job, waitMs ?? 0, ctx.signal);
    const { output, dropped } = job.read();
    return { status: 'ok', output: { ...(jobView(job) as Record<string, JsonValue>), output, ...(dropped > 0 ? { droppedChars: dropped } : {}) } };
  },
};

export const shellKillTool: ToolDefinition = {
  name: 'shell_kill',
  description: 'Stop a background command and everything it started.',
  input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  // Stopping only ever ends a command this session started.
  annotations: { readOnly: true },
  async execute(input, ctx) {
    const job = jobOf(ctx, (input as { id: string }).id);
    if (job === undefined) return failed(`no background command "${(input as { id: string }).id}"`);
    const wasRunning = job.running;
    job.kill();
    return { status: 'ok', output: { id: job.id, killed: wasRunning } };
  },
};

export const createShellTools = (config: ToolsShellConfig): ToolDefinition[] => [createShellTool(config), shellOutputTool, shellKillTool];

export const toolsShell = definePlugin<ToolsShellConfig>({
  name: 'tools-shell',
  inject: ['tools'],
  resolveConfig(raw) {
    const config = configObject('tools-shell', raw);
    return {
      defaultTimeoutMs: configNumber('tools-shell', config, 'defaultTimeoutMs', 120_000),
      maxTimeoutMs: configNumber('tools-shell', config, 'maxTimeoutMs', 600_000),
    };
  },
  apply(ctx, config) {
    for (const tool of createShellTools(config)) ctx.effect(() => ctx.get('tools').register(tool));
  },
});
