import type { CallId, SessionEvent, ToolDefinition, ToolDeferralConfig, ToolRegistry, ToolResult } from '@unagent/contracts';
import type { EventLog } from '../log/event-log.ts';
import type { Scope } from '../host/scope.ts';
import { rankTools } from './tool-search-rank.ts';

/** Loads deferred tool definitions on demand; the kernel registers it in every session with deferral on. */
export const TOOL_SEARCH = 'tool_search';
export const TOOL_SEARCH_DEFAULT_LIMIT = 8;
export const TOOL_SEARCH_MAX_LIMIT = 25;

/**
 * Tools every request carries when deferral is on: what an agent needs to look
 * at a workspace and ask, before it knows which other tools exist. `tool_search`
 * itself is always among them.
 */
export const CORE_LOADED_TOOLS: ReadonlySet<string> = new Set([
  'read_file', 'write_file', 'edit_file', 'grep', 'glob', 'shell', 'skill', 'ask_human',
]);

export const TOOL_SEARCH_DESCRIPTION = [
  'Searches the tools whose definitions are not loaded yet and loads the best matches.',
  'Most tools are deferred: the system prompt lists their names, and a deferred tool can be called only after this tool has loaded its definition.',
  'Search with words that describe the task, or with a tool name; several tools can be loaded in one call.',
  'Call it before doing by hand something a listed tool does, and again whenever no loaded tool fits the next step.',
].join(' ');

/**
 * Names of the tools whose schemas a request leaves out. Without the names the
 * model cannot know what to search for; the descriptions stay out, so the list
 * is short. Empty (added to no request) while nothing is deferred.
 */
export const renderDeferredToolsNote = (deferred: readonly ToolDefinition[]): string | undefined =>
  deferred.length === 0
    ? undefined
    : [
      '# Deferred tools',
      '',
      'The tools below are not loaded: you can see their names here, but not what they do or what they take.',
      `Before calling one, call ${TOOL_SEARCH} with words that describe what you need (a tool name works too); its definition then joins your tool list.`,
      'Search before doing by hand something a listed tool does.',
      `Deferred tools: ${deferred.map((tool) => tool.name).join(', ')}`,
    ].join('\n');

/** The first line of a description, cut to one sentence a model can skim. */
const summaryOf = (description: string): string => {
  const line = description.split('\n').find((part) => part.trim() !== '')?.trim() ?? '';
  return line.length > 160 ? `${line.slice(0, 159).trimEnd()}…` : line;
};

const error = (message: string): ToolResult => ({ status: 'error', code: 'invalid_input', message });

/**
 * Which of a session's tools are deferred and which of those are loaded.
 * Loaded tools stay loaded for the rest of the session; the log is the record,
 * so a resumed session comes back with the same set.
 */
export class ToolDeferral {
  readonly enabled: boolean;
  private readonly alwaysLoaded: ReadonlySet<string>;
  /** Loaded deferred tools, oldest first: the order their schemas join a request. */
  private loaded: readonly string[] = [];

  constructor(config?: ToolDeferralConfig | null) {
    this.enabled = config !== undefined && config !== null;
    this.alwaysLoaded = new Set([...CORE_LOADED_TOOLS, ...(config?.alwaysLoaded ?? [])]);
  }

  /** Rebuilds the loaded set from the session log, a tool once even if two searches loaded it; used when a session starts. */
  restore(events: readonly SessionEvent[]): void {
    this.loaded = [...new Set(events.flatMap((event) => (event.type === 'tool/loaded' ? event.names : [])))];
  }

  /** True when the tool's schema goes into every request and it can be called without a search. */
  isAlwaysLoaded(name: string): boolean {
    return name === TOOL_SEARCH || this.alwaysLoaded.has(name);
  }

  /** True when the model may call the tool now; every tool qualifies when deferral is off. */
  isCallable(name: string): boolean {
    return !this.enabled || this.isAlwaysLoaded(name) || this.loaded.includes(name);
  }

  /**
   * Splits a session's tools into the ones a request carries and the deferred
   * rest. A request lists the always-loaded tools in registry order and then
   * the loaded ones in load order, so its beginning stays the same from one
   * request to the next.
   */
  split(tools: readonly ToolDefinition[]): { visible: ToolDefinition[]; deferred: ToolDefinition[] } {
    if (!this.enabled) return { visible: [...tools], deferred: [] };
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const visible = tools.filter((tool) => this.isAlwaysLoaded(tool.name));
    for (const name of new Set(this.loaded)) {
      const tool = byName.get(name);
      // A schema sent twice is refused by strict providers, so a tool joins a request once however often it was loaded.
      if (tool !== undefined && !visible.includes(tool)) visible.push(tool);
    }
    return { visible, deferred: tools.filter((tool) => !visible.includes(tool)) };
  }

  /** The message a call of a tool that is not loaded gets. */
  refusal(name: string): string {
    return `"${name}" is not loaded; call ${TOOL_SEARCH} with words that describe it to load its definition, then call it`;
  }

  /**
   * Marks tools loaded and logs the ones that were not, so the set survives a
   * restart. Calls of one message run in parallel, so a tool is counted as
   * loaded before its event is written: a second search matching it at the
   * same moment then finds it loaded and writes no second event.
   */
  async load(names: readonly string[], log: EventLog, callId: CallId): Promise<string[]> {
    const added = names.filter((name) => !this.isCallable(name));
    if (added.length === 0) return added;
    this.loaded = [...this.loaded, ...added];
    await log.append({ type: 'tool/loaded', callId: callId, names: [...added] });
    return added;
  }
}

/**
 * The deferral of one session, rebuilt from its log, with the `tool_search`
 * that loads into it registered in the session's tool layer. Undefined when
 * the session runs with every tool directly visible.
 */
export const startToolDeferral = (config: ToolDeferralConfig | null | undefined, scope: Scope, log: EventLog): ToolDeferral | undefined => {
  if (config == null) return undefined;
  const deferral = new ToolDeferral(config);
  deferral.restore(log.events);
  // A profile tool of that name stays as it is and decides for itself what loads.
  if (scope.get('tools').get(TOOL_SEARCH) === undefined) {
    scope.defer(scope.get('tools').register(toolSearchTool(deferral, () => scope.get('tools'), log)));
  }
  // As in Codex, tools are deferred only where the model can search for them: a
  // session whose tool list leaves tool_search out (a narrowed subagent, or
  // `disabled_tools`) shows every tool it has directly instead.
  return scope.get('tools').get(TOOL_SEARCH) === undefined ? undefined : deferral;
};

/** `tool_search`: loads the deferred tools that best match a query. */
export const toolSearchTool = (deferral: ToolDeferral, registry: () => ToolRegistry, log: EventLog): ToolDefinition => ({
  name: TOOL_SEARCH,
  description: TOOL_SEARCH_DESCRIPTION,
  input: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What you want to do, or the name of the tool.' },
      limit: { type: 'integer', minimum: 1, maximum: TOOL_SEARCH_MAX_LIMIT, description: `Tools to load at most; default ${TOOL_SEARCH_DEFAULT_LIMIT}.` },
    },
    required: ['query'],
    additionalProperties: false,
  },
  annotations: { readOnly: true },
  execute: async (input, ctx) => {
    const { query, limit } = input as { query: string; limit?: number };
    const words = query.trim();
    if (words === '') return error('query must not be empty');
    const { deferred } = deferral.split(registry().list());
    const matches = rankTools(deferred, words).slice(0, limit ?? TOOL_SEARCH_DEFAULT_LIMIT);
    if (matches.length === 0) {
      return { status: 'ok', output: `No deferred tool matches "${words}". Try other words, or the name of a tool from the deferred tools list.` };
    }
    const added = await deferral.load(matches.map((tool) => tool.name), log, ctx.callId);
    const status = added.length === 0
      ? 'Every matching tool is already loaded; call it directly.'
      : `Loaded ${added.length} tool${added.length === 1 ? '' : 's'}; their full definitions are in your tool list, so call them directly.`;
    return { status: 'ok', output: [status, ...matches.map((tool) => `- ${tool.name}: ${summaryOf(tool.description)}`)].join('\n') };
  },
});
