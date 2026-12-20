import { definePlugin, type AgentCatalogView, type MultiagentProvider, type ToolDefinition } from '@unagent/contracts';
import { agentTools } from './agents.ts';
import { BACKGROUND_TOOLS } from './background-tools.ts';
import { TEAM_TOOLS } from './team-tools.ts';

export { agentCatalogTool, agentCloseTool, agentListTool, agentSendTool, agentTools, createStartAgentTool, subagentTool } from './agents.ts';
export { BACKGROUND_TOOLS, backgroundTaskKillTool, backgroundTaskOutputTool, backgroundTasksTool } from './background-tools.ts';
export { TEAM_TOOLS } from './team-tools.ts';

/** Every tool this plugin gives a session for the given catalog. */
export const multiagentTools = (catalog: AgentCatalogView): ToolDefinition[] => [...agentTools(catalog), ...TEAM_TOOLS, ...BACKGROUND_TOOLS];

/** Catalog-dependent tools whose schema enumerates the concrete catalog. */
export const catalogTools = (catalog: AgentCatalogView): ToolDefinition[] => agentTools(catalog);

/** Catalog-independent team/task/channel/background tools. */
export const teamTools = (): ToolDefinition[] => [...TEAM_TOOLS, ...BACKGROUND_TOOLS];

/** Background detached tasks are part of the multiagent team surface. */
export const defaultMultiagent: MultiagentProvider = {
  contract: 'multiagent@1',
  tools: multiagentTools,
  catalogTools,
  teamTools,
};

/** Subagents, collaborating agents, a shared task board, channels and background tasks. */
export const multiagentDefault = definePlugin<undefined>({
  name: 'multiagent-default',
  provides: ['multiagent'],
  resolveConfig: () => undefined,
  apply(ctx) {
    ctx.provide('multiagent', defaultMultiagent);
  },
});
