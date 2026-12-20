import { HarnessError, type ExecContext, type JsonSchema, type JsonValue, type SpawnHandle, type ToolResult } from '@unagent/contracts';

const failed = (message: string): ToolResult => ({ status: 'error', code: 'failed', message });
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Maps a SpawnHandle throw to a ToolResult; background-task ids use the dedicated `unknown_task` code. */
const spawnError = (error: unknown): ToolResult => {
  if (error instanceof HarnessError && error.code === 'background_task_not_found') {
    return { status: 'error', code: 'unknown_task', message: error.message };
  }
  return failed(errorText(error));
};

/** Runs `body` with the SpawnHandle, turning thrown errors into tool errors the model can read. */
export const withSpawn = async (ctx: ExecContext, body: (spawn: SpawnHandle) => Promise<ToolResult>): Promise<ToolResult> => {
  if (ctx.spawn === undefined) return failed('working with other agents is not available here');
  try {
    return await body(ctx.spawn);
  } catch (error) {
    return spawnError(error);
  }
};

export const ok = (output: unknown): ToolResult => ({ status: 'ok', output: JSON.parse(JSON.stringify(output)) as JsonValue });

export const NAME: JsonSchema = { type: 'string', pattern: '^[a-z][a-z0-9-]{0,31}$' };
export const TEXT: JsonSchema = { type: 'string', minLength: 1 };

export const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({
  type: 'object', properties, ...(required.length === 0 ? {} : { required }), additionalProperties: false,
});
