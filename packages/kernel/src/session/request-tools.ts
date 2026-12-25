import type { ModelRequest, ToolDefinition } from '@unagent/contracts';
import { codeProjectionEnabled, isCodeDirectTool, renderCodeModeNote } from '../scripts/code-mode.ts';

/**
 * The tools of one model request. `visible` are the tools the model may call
 * now: with deferred loading that is the always-loaded set plus what
 * `tool_search` loaded so far, every registered tool otherwise. `deferred` is
 * the rest, which the request names in a prompt note without their schemas.
 */
export interface RequestToolPlan {
  visible: ToolDefinition[];
  deferred: ToolDefinition[];
  /** Schemas sent as directly callable tools. */
  tools: ModelRequest['tools'];
  /** Provider-run tools offered with this request. */
  serverTools: string[];
  /** The run_script SDK note; present under code presentation with a visible `run_script`. */
  codeNote?: string;
}

type ToolSchema = ModelRequest['tools'][number];

const schemaOf = ({ name, description, input }: ToolDefinition): ToolSchema => ({ name, description, input });

/**
 * Picks the schemas of one request. Under code presentation the data tools
 * move into the run_script SDK; that needs the bridge (`run_script` visible),
 * so a runner-less profile or a narrowed child keeps every direct schema and
 * the model is never left with no usable data tools.
 */
export const planRequestTools = (
  allToolDefinitions: readonly ToolDefinition[],
  deferral: { split(tools: readonly ToolDefinition[]): { visible: ToolDefinition[]; deferred: ToolDefinition[] } } | undefined,
  routedCode: boolean,
  serverTools: string[],
): RequestToolPlan => {
  const { visible, deferred } = deferral === undefined ? { visible: [...allToolDefinitions], deferred: [] } : deferral.split(allToolDefinitions);
  if (!codeProjectionEnabled(routedCode, visible.map((tool) => tool.name))) {
    return { visible, deferred, serverTools, tools: visible.map(schemaOf) };
  }
  const isDirect = (tool: ToolDefinition): boolean => isCodeDirectTool(tool.name);
  return {
    visible, deferred, serverTools,
    tools: visible.filter(isDirect).map(schemaOf),
    codeNote: renderCodeModeNote(visible.filter((tool) => !isDirect(tool)).map(schemaOf)),
  };
};
