import { type ToolDefinition } from '@unagent/contracts';
import { object, ok, TEXT, withSpawn } from './shared.ts';

/** Background tasks are process-local bookkeeping; starting one is done via subagent/start_agent `background: true`. */
export const backgroundTasksTool: ToolDefinition = {
  name: 'background_tasks',
  description:
    'List the background tasks you started with `subagent` or `start_agent` with `background: true`: their id, agent name, status '
    + '(running/completed/failed/killed), start time and whether a result is available. Completed results are also delivered to you as background task notifications; '
    + 'use background_task_output for the full answer and background_task_kill to stop a running task.',
  input: object({}),
  annotations: { readOnly: true },
  execute: (_input, ctx) =>
    withSpawn(ctx, async (spawn) =>
      ok(spawn.backgroundTasks().map((task) => ({
        id: task.id,
        name: task.name,
        status: task.status,
        startedAt: task.startedAt,
        ...(task.finishedAt === null ? {} : { finishedAt: task.finishedAt }),
        hasResult: task.hasResult,
      })))),
};

export const backgroundTaskOutputTool: ToolDefinition = {
  name: 'background_task_output',
  description:
    'Read the final answer or error of a background task by its `id` (from background_tasks or the start receipt). While the task is still running '
    + 'it returns status "running"; once finished it returns the same answer the completion notification carries.',
  input: object({ id: TEXT }, ['id']),
  annotations: { readOnly: true },
  execute: (input, ctx) =>
    withSpawn(ctx, async (spawn) => {
      const { id } = input as { id: string };
      return ok(spawn.backgroundTaskOutput(id));
    }),
};

export const backgroundTaskKillTool: ToolDefinition = {
  name: 'background_task_kill',
  description:
    'Stop a running background task by its `id`: its turn is interrupted and its agent session is closed; you get a task notification. '
    + 'Killing an already finished task just closes its leftover agent. Idempotent for an already killed task.',
  input: object({ id: TEXT, reason: { type: 'string' } }, ['id']),
  annotations: { readOnly: true },
  execute: (input, ctx) =>
    withSpawn(ctx, async (spawn) => {
      const { id, reason } = input as { id: string; reason?: string };
      const task = await spawn.killBackgroundTask(id, reason);
      return ok({ id: task.id, name: task.name, status: task.status });
    }),
};

export const BACKGROUND_TOOLS: readonly ToolDefinition[] = [
  backgroundTasksTool,
  backgroundTaskOutputTool,
  backgroundTaskKillTool,
];
