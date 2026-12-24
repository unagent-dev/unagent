import { MAX_AGENT_DEPTH } from '@unagent/contracts';
import type { AgentCatalogView, AgentProfileSpec, JsonSchema, ToolDefinition } from '@unagent/contracts';
import { NAME, TEXT, object, ok, withSpawn } from './shared.ts';

const COMMON = { task: TEXT, name: NAME, tools: { type: 'array', items: { type: 'string' } }, cwd: { type: 'string' }, background: { type: 'boolean', description: 'Start the agent detached and return immediately with a taskId; its answer is delivered as a background task notification when it finishes.' } } as Record<string, JsonSchema>;

const names = (items: readonly { name: string }[]): string[] => items.map((item) => item.name);
const choice = (values: string[]): JsonSchema => (values.length === 0 ? { type: 'string' } : { type: 'string', enum: values });
const isEmpty = (catalog: AgentCatalogView): boolean => catalog.models.length + catalog.capabilities.length + catalog.presets.length === 0;

const nestingNote = 'Agents nest by default when tools are not narrowed: the child keeps this launcher. '
  + 'The kernel allows at most ' + MAX_AGENT_DEPTH + ' delegation tiers below the main session; a tier-'
  + MAX_AGENT_DEPTH + ' leaf does not receive subagent or start_agent.';

const openAgentReminder = (name: string): { open: true; cleanup: string } => ({
  open: true,
  cleanup: `Agent "${name}" remains open for agent_send. Once its answer is integrated and no follow-up is planned, call agent_close({ name: "${name}", reason: "task complete" }) now. Before your final answer, close every finished agent you started.`,
});

const startArgs = (input: unknown): { task: string; name?: string; tools?: string[]; cwd?: string } => {
  const { task, name, tools, cwd } = input as { task: string; name?: string; tools?: string[]; cwd?: string };
  return { task, ...(name === undefined ? {} : { name }), ...(tools === undefined ? {} : { tools }), ...(cwd === undefined ? {} : { cwd }) };
};

/** Claude Code parity: spawned agents are detached unless the caller explicitly waits. */
const isBackground = (input: unknown): boolean => (input as { background?: unknown } | null)?.background !== false;

/** The immediate receipt for a detached task; the completion arrives as a background task notification. */
const backgroundReceipt = (info: { id: string; name: string }): Record<string, unknown> => ({
  status: 'running', taskId: info.id, agent: info.name, name: info.name,
});

/** A copy of the caller: same model, capabilities and role; it can only use fewer tools. */
export const subagentTool: ToolDefinition = {
  name: 'subagent',
  description:
    'Hand a self-contained part of your own work to a subagent: a copy of you with the same model and tools (you may give it fewer) and a fresh context. '
    + 'Use it to work in parallel or to keep long reading out of your context. Give it everything it needs in `task`; it cannot see this conversation. '
    + 'Runs in the background by default and returns immediately with a `taskId`; keep working while it runs, and its answer is delivered as a background task notification when it finishes. Set `background: false` to wait for its answer in this tool call (use background_tasks, background_task_output and background_task_kill to inspect or stop tasks). '
    + 'A foreground agent stays open after answering so you can call agent_send. Do not leave finished agents idle: once its answer is integrated and no follow-up is needed, call agent_close immediately. Before your final answer, call agent_list and close every agent you started unless the user asked to keep it open. '
    + nestingNote,
  input: object(COMMON, ['task']),
  // Starting a copy changes nothing outside the session; each of its tool calls is approved on its own.
  annotations: { readOnly: true },
  execute: (input, ctx) =>
    withSpawn(ctx, async (spawn) => {
      if (isBackground(input)) {
        const info = await spawn.spawnBackground(startArgs(input));
        return ok(backgroundReceipt(info));
      }
      const child = await spawn.spawn(startArgs(input));
      const answer = await child.result();
      return ok({ agent: child.name, answer, ...openAgentReminder(child.name) });
    }),
};

const profileSchema = (catalog: AgentCatalogView): JsonSchema => ({
  type: 'object',
  properties: {
    preset: choice(names(catalog.presets)),
    model: choice(names(catalog.models)),
    add: { type: 'array', items: choice(names(catalog.capabilities)) },
    prompt: { type: 'string', description: 'Its role, e.g. "You review code for security issues and report findings; you do not edit files."' },
  },
  additionalProperties: false,
});

/** One line per entry, so the model can pick without calling agent_catalog first. */
const summary = (catalog: AgentCatalogView): string =>
  [
    ...catalog.presets.map((item) => `preset ${item.name}${item.trusted ? ' (no approval needed)' : ''}: ${item.description}`),
    ...catalog.models.map((item) => `model ${item.name} (${item.model}): ${item.description}`),
    ...catalog.capabilities.map((item) => `capability ${item.name}: ${item.description}`),
  ].join('\n');

/** A collaborator composed from the operator's catalog: another model, other capabilities, its own role. */
export const createStartAgentTool = (catalog: AgentCatalogView): ToolDefinition => ({
  name: 'start_agent',
  description:
    'Start a collaborating agent suited to a kind of work you are not the best at: pick a model and capabilities from the catalog and give it a role. '
    + 'Use a subagent instead when a copy of you would do. Unless a preset needs no approval, the user is asked first. Runs in the background by default and returns immediately with a `taskId`; set `background: false` to wait for its answer. Completion arrives as a background task notification '
    + '(inspect or stop it with background_tasks/background_task_output/background_task_kill). It remains open after answering so you can call agent_send. Close finished collaborators promptly with agent_close; before your final answer, call agent_list and close every agent you started unless the user asked to keep it open. '
    + `To work with other agents, it can use the task board and channels. ${nestingNote}\nCatalog:\n${summary(catalog)}`,
  input: object({ ...COMMON, profile: profileSchema(catalog) }, ['task', 'profile']),
  // Starting it changes nothing outside the session. The kernel raises the risk when the profile widens capabilities,
  // so that still asks; a trusted preset stays low risk and a read-only policy lets it run.
  annotations: { readOnly: true },
  execute: (input, ctx) =>
    withSpawn(ctx, async (spawn) => {
      const { profile } = input as unknown as { profile: AgentProfileSpec };
      if (isBackground(input)) {
        const info = await spawn.startBackground({ ...startArgs(input), profile });
        return ok(backgroundReceipt(info));
      }
      const child = await spawn.start({ ...startArgs(input), profile });
      const answer = await child.result();
      return ok({ agent: child.name, answer, ...openAgentReminder(child.name) });
    }),
});

export const agentSendTool: ToolDefinition = {
  name: 'agent_send',
  description: 'Give the next task to an agent you started and wait for its answer. It remembers its earlier tasks.',
  input: object({ name: TEXT, task: TEXT }, ['name', 'task']),
  annotations: { readOnly: true },
  execute: (input, ctx) =>
    withSpawn(ctx, async (spawn) => {
      const { name, task } = input as { name: string; task: string };
      const child = spawn.get(name);
      return ok({ agent: child.name, answer: await child.send(task) });
    }),
};

export const agentCloseTool: ToolDefinition = {
  name: 'agent_close',
  description: 'Close an agent you started once its work is done and no agent_send follow-up is needed. This stops any running task and every agent it started. Close finished agents promptly so they do not linger in the session team panel.',
  input: object({ name: TEXT, reason: { type: 'string' } }, ['name']),
  // Closing only ends work the model itself started; it changes nothing outside the session.
  annotations: { readOnly: true },
  execute: (input, ctx) =>
    withSpawn(ctx, async (spawn) => {
      const { name, reason } = input as { name: string; reason?: string };
      const child = spawn.get(name);
      await child.close(reason ?? 'closed by its launcher');
      return ok(`closed ${child.name}`);
    }),
};

export const agentListTool: ToolDefinition = {
  name: 'agent_list',
  description: 'List the agents you started: name, subagent or agent, what they run on, and whether each is working.',
  input: object({}),
  annotations: { readOnly: true },
  execute: (_input, ctx) => withSpawn(ctx, async (spawn) => ok(spawn.list().map(({ name, kind, label, state }) => ({ name, kind, ...(label === undefined ? {} : { runsOn: label }), state })))),
};

export const agentCatalogTool: ToolDefinition = {
  name: 'agent_catalog',
  description: 'Show the catalog start_agent composes from: models, capabilities with the tools each adds, and presets.',
  input: object({}),
  annotations: { readOnly: true },
  execute: (_input, ctx) => withSpawn(ctx, async (spawn) => ok(spawn.catalog())),
};

/** start_agent and agent_catalog only exist when the operator configured a catalog. */
export const agentTools = (catalog: AgentCatalogView): ToolDefinition[] => [
  subagentTool,
  ...(isEmpty(catalog) ? [] : [createStartAgentTool(catalog), agentCatalogTool]),
  agentSendTool,
  agentCloseTool,
  agentListTool,
];
