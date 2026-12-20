import type { AttachmentReader } from './attachments.ts';
import type { ApprovalHub, ApprovalInbox, Approver } from './approval.ts';
import type { UserInputInbox, UserInputPrompter } from './user-input.ts';
import type { CommandRegistry } from './commands.ts';
import type { ContextCompactor, ContextProvider } from './context.ts';
import type { AgentLoop } from './loop.ts';
import type { Risk, SessionEvent } from './events.ts';
import type { CallId, Disposer, JsonValue, SessionId } from './ids.ts';
import type { ToolResult } from './messages.ts';
import type { ModelProvider } from './model.ts';
import type { PluginEventSpec, PluginRecoveryHook } from './plugin-events.ts';
import type { McpHub } from './mcp.ts';
import type { ModelSource } from './model-source.ts';
import type { PluginRunner } from './plugin-runner.ts';
import type { PluginStore } from './plugin-store.ts';
import type { SessionStore } from './store.ts';
import type { MultiagentProvider } from './multiagent.ts';
import type { ExecContext, SchemaValidator, ToolAnnotations, ToolDefinition, WorkspaceProvider } from './tool.ts';

export interface ToolRegistry {
  register(tool: ToolDefinition): Disposer;
  get(name: string): ToolDefinition | undefined;
  list(): ToolDefinition[];
}

export const PROMPT_CONTRACTS = ['prompt@1'] as const;

/** Options for building the base system prompt. */
export interface PromptBuildOptions {
  /** Final tool names exposed to this request after session filtering. Used to gate tool-specific guidance. */
  readonly toolNames?: readonly string[];
}

/** Builds the system prompt for a session directory. Optional: without one the request has no system prompt. */
export interface PromptBuilder {
  readonly contract: (typeof PROMPT_CONTRACTS)[number];
  build(cwd: string, options?: PromptBuildOptions): Promise<string>;
}

/** Service keys. Plugins may add keys through declaration merging. */
export interface Services {
  agentLoop: AgentLoop;
  context: ContextProvider;
  /** Optional: summarizes history when a request estimate exceeds the guard limit. */
  contextCompactor?: ContextCompactor;
  model: ModelProvider;
  modelSource: ModelSource;
  store: SessionStore;
  /** Session-scoped image blob reader for model requests; optional in text-only/test profiles. */
  attachments?: AttachmentReader;
  multiagent: MultiagentProvider;
  approver: Approver;
  approvalInbox: ApprovalInbox;
  /** Shared factory for session-scoped approvers; optional for minimal profiles. */
  approvalHub?: ApprovalHub;
  /** Interactive ask_human backend; optional in headless/test profiles. */
  userInput?: UserInputPrompter;
  userInputInbox?: UserInputInbox;
  validator: SchemaValidator;
  workspace: WorkspaceProvider;
  tools: ToolRegistry;
  commands: CommandRegistry;
  prompt: PromptBuilder;
  /** Model-written plugins on disk; optional. */
  pluginStore: PluginStore;
  /** Runs model-written plugins in an isolated process; optional. */
  pluginRunner: PluginRunner;
  /** MCP servers shared by every session; optional. */
  mcp: McpHub;
}
export type ServiceKey = keyof Services & string;

export interface ToolExecution {
  tool: ToolDefinition;
  input: JsonValue;
  ctx: ExecContext;
}

/** Waterfall hooks: each handler must call `next` or it short-circuits the chain. */
export interface WaterfallHooks {
  'tool/execute': { input: ToolExecution; output: ToolResult };
  /**
   * Fired once per session after its workspace is opened and the session-local
   * command layer is in place. Plugins may register session-scoped commands
   * (for example project skills) into commands. The kernel awaits the chain
   * before serving the session, so the first command.list includes them.
   */
  'session/ready': { input: SessionReadyInput; output: void };
}

/** Payload of the session/ready waterfall hook. */
export interface SessionReadyInput {
  sessionId: SessionId;
  /** Real workspace root (the resolved session cwd). */
  cwd: string;
  /** Session-layered registry: shared parent commands plus this session's own. */
  commands: CommandRegistry;
  /** The session's final tool registry; plugins may register session-scoped tools here. */
  tools: ToolRegistry;
  /** Generic per-session operator settings slices keyed by plugin name. */
  pluginSettings?: Readonly<Record<string, unknown>>;
}
export type WaterfallHandler<K extends keyof WaterfallHooks> = (
  input: WaterfallHooks[K]['input'],
  next: (input: WaterfallHooks[K]['input']) => Promise<WaterfallHooks[K]['output']>,
) => Promise<WaterfallHooks[K]['output']>;

export interface BeforeApprovalInput {
  sessionId: SessionId;
  callId: CallId;
  tool: string;
  args: JsonValue;
  annotations: ToolAnnotations;
  /** Risk so far: "low" for read-only tools, "high" otherwise, or raised by an earlier gate. */
  risk: Risk;
}

/**
 * A gate may only tighten. `deny` ends the call before approval; `risk: "high"`
 * makes the approver ask about it, even for a tool allowed for the session.
 * Returning nothing lets the call continue. Any other answer is ignored, so a
 * gate cannot allow a call or skip approval.
 */
export type BeforeApprovalAnswer = { deny: string } | { risk: 'high' } | undefined;

export interface AfterExecuteInput {
  sessionId: SessionId;
  callId: CallId;
  tool: string;
  args: JsonValue;
  result: ToolResult;
}

/**
 * Hooks at fixed stages of the tool pipeline. Handlers run in registration
 * order; the kernel combines their answers so the stage order and the
 * single tool/result per call stay intact.
 */
export interface StageHooks {
  /** After input validation, before approval. */
  'tool/before-approval': { input: BeforeApprovalInput; output: BeforeApprovalAnswer };
  /** After the tool ran, before large output is spilled; may rewrite the result, e.g. redact secrets. */
  'tool/after-execute': { input: AfterExecuteInput; output: ToolResult };
}
export type StageHandler<K extends keyof StageHooks> = (input: StageHooks[K]['input']) => Promise<StageHooks[K]['output']>;

/** Emit hooks: observers only; return values are ignored and errors are isolated. */
export interface EmitHooks {
  'session/event': SessionEvent;
}

/** What a plugin sees. Every registration is an effect undone when the plugin unloads. */
export interface PluginContext {
  readonly scope: string;
  provide<K extends ServiceKey>(key: K, impl: Services[K]): void;
  get<K extends ServiceKey>(key: K): Services[K];
  tryGet<K extends ServiceKey>(key: K): Services[K] | undefined;
  effect(fn: () => Disposer): void;
  hook<K extends keyof WaterfallHooks>(name: K, handler: WaterfallHandler<K>): void;
  /** Registers a handler at a fixed tool pipeline stage; see StageHooks. */
  stage<K extends keyof StageHooks>(name: K, handler: StageHandler<K>): void;
  on<K extends keyof EmitHooks>(name: K, listener: (payload: EmitHooks[K]) => void): void;
  /**
   * Adds a section to the system prompt of every model request; `null` or '' adds nothing.
   * It runs before each request, so it can reflect state that changed at runtime (installed skills).
   */
  section(build: PromptSection): void;
}

/** One system prompt section; `cwd` is the session's workspace. */
/** Input handed to every prompt section builder per model request. */
export interface PromptSectionInput {
  cwd: string;
  /**
   * Session-scoped operator settings slices keyed by plugin/service name,
   * resolved when the session was created. Section plugins read their own
   * slice and validate it; absent for profiles that do not provide one.
   */
  session?: { settings?: Readonly<Record<string, unknown>> };
}
export type PromptSection = (input: PromptSectionInput) => Promise<string | null>;

export interface PluginDefinition<C = unknown> {
  name: string;
  /** What it is for; shown to an agent when the plugin is registered as loadable at runtime. */
  description?: string;
  /** Services that must exist before `apply` runs; drives activation order. */
  inject?: ServiceKey[];
  /** Services this plugin provides; duplicates within one scope are rejected at load time. */
  provides?: ServiceKey[];
  /**
   * For a plugin that provides `model`: thinking-effort levels it accepts when
   * the endpoint does not describe its own ladder. Strings are provider-defined.
   */
  modelEffortLevels?: readonly string[];
  /** Session events this plugin defines; checked when the profile loads. */
  events?: PluginEventSpec[];
  /** Closes in-progress state of this plugin's events after a crash. */
  recover?: PluginRecoveryHook;
  /** Validates raw config and fills defaults explicitly; throws HarnessError(config_invalid) when invalid. */
  resolveConfig(raw: unknown): C;
  apply(ctx: PluginContext, config: C): void | Promise<void>;
}

export interface PluginEntry {
  plugin: PluginDefinition<unknown>;
  config?: unknown;
}

/** Identity helper that keeps the config type attached to the plugin. */
export const definePlugin = <C>(plugin: PluginDefinition<C>): PluginDefinition<C> => plugin;
