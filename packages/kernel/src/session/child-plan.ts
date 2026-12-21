import {
  AGENT_LAUNCH_TOOL_NAMES,
  HarnessError,
  MAIN_AGENT,
  MAX_AGENT_DEPTH,
  type AgentKind,
  type SubagentSpec,
} from '@unagent/contracts';
import type { Composition } from './catalog.ts';
import type { Session } from './session.ts';

const violation = (message: string): HarnessError => new HarnessError('contract_violation', message);
const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const LAUNCH_TOOL_NAMES = new Set<string>(AGENT_LAUNCH_TOOL_NAMES);

export interface ChildPlan {
  task: string;
  name: string;
  tools: string[];
  cwd: string;
  depth: number;
  kind: AgentKind;
  /** True when launched detached as a background task. */
  background?: boolean;
  /** Catalog entries the child runs with: its launcher's for a subagent, its own for an agent; null is the default profile. */
  composition: Composition | null;
}

/**
 * Checks a start request against the launcher. `available` are the tools the
 * child may pick from: the launcher's for a subagent, the default profile's
 * plus the composition's for an agent. `taken` are names used in the team.
 */
export const planChild = async (
  parent: Session, spec: SubagentSpec, taken: ReadonlySet<string>, composition: Composition | null = null, available?: readonly string[], kind: AgentKind = 'subagent',
  reserve: (name: string) => void = () => undefined,
): Promise<ChildPlan> => {
  const depth = parent.depth + 1;
  if (depth > MAX_AGENT_DEPTH) throw violation(`agents may nest at most ${MAX_AGENT_DEPTH} levels deep`);
  if (typeof spec.task !== 'string' || spec.task.trim() === '') throw violation('an agent needs a non-empty task');
  const pool = available ?? parent.toolNames();
  const inheritedTools = withWorkflowTools(parent, childTools(spec.tools, pool, kind), pool);
  // A depth-cap leaf cannot launch another tier; omit the tools so the model,
  // direct calls and scripts all see one consistent restricted registry.
  const tools = depth === MAX_AGENT_DEPTH ? inheritedTools.filter((name) => !LAUNCH_TOOL_NAMES.has(name)) : inheritedTools;
  const name = childName(spec.name, taken);
  // Reserved before the first await, so agents started in parallel never pick the same name.
  reserve(name);
  // The parent's workspace rejects paths outside it, so a child can never leave the parent's directory.
  const cwd = await parent.resolvePath(spec.cwd ?? '.');
  return { task: spec.task, name, tools, cwd, depth, kind, composition };
};

/**
 * In workflow mode a child must be able to orchestrate too, so run_script is
 * added to the tools it was given when the launcher may hand it out. It only
 * runs the child's own tools, so this never widens what the child can do.
 */
const withWorkflowTools = (parent: Session, tools: string[], available: readonly string[]): string[] =>
  parent.workflowMode?.() === true && available.includes('run_script') && !tools.includes('run_script') ? [...tools, 'run_script'] : tools;

const childName = (requested: string | undefined, taken: ReadonlySet<string>): string => {
  let name = requested;
  if (name === undefined) for (let n = 1; name === undefined || taken.has(name); n += 1) name = `agent-${n}`;
  if (!NAME.test(name) || name === MAIN_AGENT) throw violation(`agent name "${name}" must be lowercase letters, digits and dashes, and not "${MAIN_AGENT}"`);
  if (taken.has(name)) throw violation(`the name "${name}" is already used in this team; names are never reused, pick another`);
  return name;
};

/** Requested tools, or all available ones; each must be one of `available`. */
const childTools = (requested: unknown, available: readonly string[], kind: AgentKind): string[] => {
  const tools = requested ?? available;
  if (!Array.isArray(tools) || tools.some((tool) => typeof tool !== 'string')) throw violation('agent tools must be a list of tool names');
  const extra = (tools as string[]).filter((tool) => !available.includes(tool));
  if (extra.length > 0) {
    throw violation(kind === 'subagent'
      ? `a subagent cannot use tools that neither its parent nor its profile has: ${extra.join(', ')}`
      : `this agent's profile does not give these tools: ${extra.join(', ')}`);
  }
  return [...new Set(tools as string[])];
};
