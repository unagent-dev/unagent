import type { PromptBuilder } from '@unagent/contracts';
import { loadAgentsPrompt, type AgentsPromptOptions } from './agents-files.ts';

export {
  AGENTS_FILE,
  DEFAULT_AGENTS_MAX_CHARS,
  defaultCrossAgentHome,
  defaultUnagentHome,
  discoverAgentsFiles,
  findProjectChain,
  loadAgentsPrompt,
  type AgentsFileReport,
  type AgentsFileStatus,
  type AgentsPromptOptions,
  type AgentsPromptResult,
} from './agents-files.ts';

const ASK_HUMAN_HINT = 'When the next step depends on a user choice between clear options, call ask_human instead of only asking in prose; the client shows arrow-selectable options and a free-text supplement.';

export const BASE_PROMPT = [
  'You are a coding agent working inside the user\'s workspace.',
  'Use the provided tools to read, change and test files. Paths are relative to the workspace root.',
  'Text you output outside tool calls is rendered as Markdown in the terminal.',
  'Before each batch of tool calls, write one concise sentence in the user\'s language explaining what you are about to inspect or do. Put that explanation in the visible message text, not only in reasoning; add another short sentence before a later batch when the next step is not obvious.',
  'Use update_plan only for genuinely multi-step work (typically three or more distinct steps, several files or packages, or a clear inspect-change-verify flow). For simple questions, research, explanations, or a small one-file edit, do the work directly without creating a plan; a plan is a checklist for complex tasks, not a required opening for every request.',
  'Every tool call may be denied by the user; when that happens, choose another approach or ask.',
  ASK_HUMAN_HINT,
  'A tool result marked "interrupted" may mean the action partially ran; check state before retrying.',
  'When the user asks to initialize or maintain repository knowledge, default to a concise root AGENTS.md plus routed .agents/ docs; the /init command starts the full harness workflow.',
  'When you start subagents or collaborating agents, close each finished one with agent_close once its result is integrated; before your final answer, use agent_list and close leftovers unless the user asked to keep them.',
].join('\n');

/**
 * Base prompt with tool-specific guidance gated on the tools actually exposed to
 * the request. When `toolNames` is omitted the full historical prompt is
 * returned; when provided, guidance for a disabled/absent tool (e.g. ask_human
 * under `disabledTools`) is removed so the model is not told to call a hidden tool.
 */
export const buildBasePrompt = (toolNames?: readonly string[]): string => {
  if (toolNames === undefined) return BASE_PROMPT;
  if (toolNames.includes('ask_human')) return BASE_PROMPT;
  return BASE_PROMPT.split('\n').filter((line) => line !== ASK_HUMAN_HINT).join('\n');
};

/** Builds a prompt builder with injectable home paths, useful for tests and daemon config. */
export const createPromptBuilder = (options: AgentsPromptOptions = {}): PromptBuilder => ({
  contract: 'prompt@1',
  async build(cwd, buildOptions) {
    const base = buildBasePrompt(buildOptions?.toolNames);
    const result = await loadAgentsPrompt(cwd, options);
    if (result.section === null) return base;
    return base + '\n\n' + result.section;
  },
});

/** Default system prompt: base instructions plus the layered AGENTS.md chain, if present. */
export const defaultPromptBuilder: PromptBuilder = createPromptBuilder();
