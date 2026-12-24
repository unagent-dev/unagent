import type { SessionId } from './ids.ts';
import type { ToolDefinition } from './tool.ts';

/** Contract versions this kernel accepts, newest first. */
export const MULTIAGENT_CONTRACTS = ['multiagent@1'] as const;

/** How deep agents may nest: a top-level session is depth 0. A kernel constant, not a setting. */
export const MAX_AGENT_DEPTH = 3;
/** Agent-launching tools omitted from a session that is already at the maximum depth. */
export const AGENT_LAUNCH_TOOL_NAMES = ['subagent', 'start_agent'] as const;
/** Agents one team (a top-level session and every agent below it) may have open at once. */
export const MAX_TEAM_AGENTS = 8;
/** Background tasks one session may have running at once; finished records stay readable until the process ends. */
export const MAX_BACKGROUND_TASKS_PER_SESSION = 8;
/** Messages a channel takes before it pauses and escalates to its opener. */
export const CHANNEL_MESSAGE_LIMIT = 40;
/** A channel whose last this-many messages alternate between two agents without a decision pauses and escalates. */
export const CHANNEL_LOOP_WINDOW = 8;
/** The name a top-level session has in its team. */
export const MAIN_AGENT = 'main';

/**
 * `subagent`: a copy of the agent that starts it (same model, capabilities
 * and role, a subset of its tools). `agent`: a collaborator composed from the
 * operator's catalog, which may bring a model or tools its launcher lacks.
 */
export type AgentKind = 'subagent' | 'agent';

export interface SubagentSpec {
  /** The child's first input. */
  task: string;
  /**
   * Short name shown to the user and used by the team to address it.
   * Lowercase letters, digits and dashes; defaults to `agent-<n>`. Unique in
   * the team and never reused while the team lives.
   */
  name?: string;
  /** Tools the child may use. A subagent: a subset of its launcher's. An agent: a subset of what its profile gives. */
  tools?: string[];
  /** The launcher's directory or a directory inside it. */
  cwd?: string;
}

/** A collaborating agent: what it is composed of comes from the operator's catalog. */
export interface AgentSpec extends SubagentSpec {
  profile: AgentProfileSpec;
}

/**
 * What the model may choose for one agent. Every name refers to an entry the
 * operator configured; the model never supplies code, keys or endpoints.
 */
export interface AgentProfileSpec {
  /** A preset: a named model, capabilities and role prompt. Fields below override or extend it. */
  preset?: string;
  /** A model entry; omitted runs it on the default model. */
  model?: string;
  /** Capability entries loaded on top of the default tools. */
  add?: string[];
  /** Role instructions appended to the agent's system prompt. */
  prompt?: string;
}

export interface CatalogItem {
  name: string;
  description: string;
}

/** The operator's catalog as the model sees it: names, descriptions and what each entry brings. */
export interface AgentCatalogView {
  models: (CatalogItem & { model: string })[];
  capabilities: (CatalogItem & { tools: string[] })[];
  /** `trusted`: the operator allows starting exactly this preset without asking. */
  presets: (CatalogItem & { model: string | null; add: string[]; trusted: boolean })[];
}

export const EMPTY_CATALOG: AgentCatalogView = { models: [], capabilities: [], presets: [] };

/**
 * An agent run as a child session with its own log, history and turns. It
 * stays open after answering until its launcher closes it.
 */
export interface ChildSession {
  readonly sessionId: SessionId;
  readonly name: string;
  /** Answer to the task it was started with; rejects if that turn did not complete. */
  result(): Promise<string>;
  /** Sends the next task and resolves with its answer. Rejects while a task is still running. */
  send(task: string): Promise<string>;
  /** Interrupts any running task, closes the child and every agent it opened. */
  close(reason?: string): Promise<void>;
}

export interface ChildInfo {
  sessionId: SessionId;
  name: string;
  kind: AgentKind;
  /** Model and added capabilities, e.g. "claude-opus-5-5 +web"; absent when it runs on the default profile. */
  label?: string;
  state: 'idle' | 'running';
}

/** Lifecycle of a detached background task; `killed` is terminal and set by kill or shutdown cleanup. */
export type BackgroundTaskStatus = 'running' | 'completed' | 'failed' | 'killed';
export const BACKGROUND_TASK_STATUSES: readonly BackgroundTaskStatus[] = ['running', 'completed', 'failed', 'killed'];

/** Runtime-authored metadata. The child report itself stays in the accepted input's text. */
export interface BackgroundTaskNotification {
  taskId: string;
  agentName: string;
  status: Exclude<BackgroundTaskStatus, 'running'>;
}

/** The registry view of one background task; safe to return to the model and to persist later. */
export interface BackgroundTaskInfo {
  /** Process-local id, e.g. `bg-1`; not durable across a daemon restart. */
  id: string;
  /** The child agent's team name. */
  name: string;
  parentSessionId: SessionId;
  childSessionId: SessionId;
  status: BackgroundTaskStatus;
  startedAt: number;
  finishedAt: number | null;
  /** True once a final answer or error is stored and `backgroundTaskOutput` can read it. */
  hasResult: boolean;
}

/** Durable lifecycle record for a detached background task, written to its parent log. */
export interface BackgroundTaskEvent {
  taskId: string;
  childSessionId: SessionId;
  agentName: string;
  status: BackgroundTaskStatus;
  startedAt: number;
  finishedAt: number | null;
  result?: string;
  error?: string;
}

/** The final output of a background task; only the terminal fields are present for each status. */
export interface BackgroundTaskOutput {
  id: string;
  name: string;
  status: BackgroundTaskStatus;
  startedAt: number;
  finishedAt: number | null;
  /** The child's final answer for `completed`. */
  answer?: string;
  /** Failure or kill reason for `failed`/`killed`. */
  error?: string;
}

export type TaskStatus = 'open' | 'in_progress' | 'blocked' | 'done';
export const TASK_STATUSES: readonly TaskStatus[] = ['open', 'in_progress', 'blocked', 'done'];

/** One item on the team's task board. Large results live in files listed as artifacts. */
export interface TeamTask {
  id: string;
  title: string;
  status: TaskStatus;
  owner: string | null;
  note: string;
  artifacts: string[];
  updatedBy: string;
}

export interface TaskPatch {
  title?: string;
  status?: TaskStatus;
  owner?: string | null;
  note?: string;
  artifacts?: string[];
}

/** `decision` records a conclusion; `escalate` also goes to the channel's opener right away. */
export type MessageKind = 'message' | 'decision' | 'escalate';
export const MESSAGE_KINDS: readonly MessageKind[] = ['message', 'decision', 'escalate'];

export interface ChannelMessage {
  id: number;
  from: string;
  kind: MessageKind;
  text: string;
  at: number;
}

/** What the opener needs without reading the conversation. */
export interface ChannelInfo {
  name: string;
  topic: string;
  goal: string;
  opener: string;
  members: string[];
  state: 'open' | 'paused' | 'closed';
  messages: number;
  /** The latest decisions, newest last. */
  decisions: string[];
  escalations: number;
  /** Why it paused, when it did. */
  pausedReason: string | null;
  resolution: string | null;
  lastAt: number | null;
}

export interface ChannelOpenSpec {
  name: string;
  topic: string;
  goal: string;
  /** Agents that may post; each is the opener or an agent below it. */
  members: string[];
}

export interface ChannelReadOptions {
  /** Messages after this id, oldest first; omitted returns the latest ones. */
  after?: number;
  limit?: number;
  from?: string;
  kind?: MessageKind;
}

export interface TeamMember {
  name: string;
  kind: AgentKind | 'main';
  label?: string;
  /** Name of the agent that started it; null for the main agent. */
  launcher: string | null;
  state: 'idle' | 'running';
}

/**
 * The shared space of one team: a task board and channels. Everything is
 * logged in the main agent's session, so it survives a restart with it.
 */
export interface TeamHandle {
  /** The calling agent's name. */
  readonly self: string;
  members(): TeamMember[];
  tasks(filter?: { status?: TaskStatus; owner?: string }): TeamTask[];
  addTask(task: { title: string; owner?: string; note?: string }): Promise<TeamTask>;
  updateTask(id: string, patch: TaskPatch): Promise<TeamTask>;
  openChannel(spec: ChannelOpenSpec): Promise<ChannelInfo>;
  /** Delivers the message to the other members as input; an escalation also to the opener. */
  post(channel: string, text: string, kind?: MessageKind): Promise<ChannelMessage>;
  read(channel: string, options?: ChannelReadOptions): ChannelMessage[];
  /** Channels the caller opened, belongs to, or that were opened below it. */
  channels(): ChannelInfo[];
  closeChannel(channel: string, resolution: string): Promise<ChannelInfo>;
}

/**
 * Given only to the `execute` of tools a multiagent@1 plugin declares. It acts
 * on the children and the team of the calling session only.
 */
export interface SpawnHandle {
  /** Starts a subagent that inherits the caller's model, capabilities and role. */
  spawn(spec: SubagentSpec): Promise<ChildSession>;
  /**
   * Starts a collaborating agent composed from the catalog. A composition
   * that brings a model or tools the caller lacks runs only when this call
   * was approved for it: the call's input must carry the same `profile`.
   */
  start(spec: AgentSpec): Promise<ChildSession>;
  /** Open children of this session. */
  list(): ChildInfo[];
  /** An open child of this session by name or session id; throws when there is none. */
  get(nameOrId: string): ChildSession;
  catalog(): AgentCatalogView;
  /**
   * Starts a detached subagent: the first task runs in the background and the
   * call resolves with the task registry entry immediately. On completion the
   * kernel delivers the answer (or error) back to this session as a `peer`
   * input. The child is still a normal open team agent.
   */
  spawnBackground(spec: SubagentSpec): Promise<BackgroundTaskInfo>;
  /** Detached variant of {@link start}; the profile must match the approved call input. */
  startBackground(spec: AgentSpec): Promise<BackgroundTaskInfo>;
  /** Background tasks registered for this session, oldest first. */
  backgroundTasks(): BackgroundTaskInfo[];
  /** Final answer/error of one of this session's background tasks; returns `running` while active. */
  backgroundTaskOutput(id: string): BackgroundTaskOutput;
  /** Stops a running task (aborts its turn and closes its child) or cleans up a finished one; idempotent. */
  killBackgroundTask(id: string, reason?: string): Promise<BackgroundTaskInfo>;
  readonly team: TeamHandle;
}

/**
 * Declares the tools the model uses to work with other agents; the kernel
 * registers them and hands them a SpawnHandle. `catalog` lets a provider name
 * the configured entries in its tool schemas.
 */
export interface MultiagentProvider {
  readonly contract: (typeof MULTIAGENT_CONTRACTS)[number];
  tools(catalog: AgentCatalogView): ToolDefinition[];
  /**
   * Catalog-dependent tools (`start_agent`, `agent_catalog`) built for one
   * concrete view. When present the kernel can register these per session so a
   * freshly resolved catalog changes the tool schema for new sessions without
   * a restart. Absent: the kernel falls back to registering `tools(view)` at
   * profile scope.
   */
  catalogTools?(catalog: AgentCatalogView): ToolDefinition[];
  /** Catalog-independent team/task/channel tools registered once at profile scope. */
  teamTools?(): ToolDefinition[];
}
