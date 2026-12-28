import type { CallId, InputId, JsonSchema, JsonValue, RequestId, SessionId, TurnId } from './ids.ts';
import type { ApprovalGuard, ApprovalPolicyConfig, SessionApprovalPolicy } from './approval.ts';
import type { AssistantMessage, ToolResult, TurnOutcome } from './messages.ts';
import type { ModelUsageTiming, TokenUsage } from './model.ts';
import type { MountSlot } from './mount.ts';
import type { AgentKind, AgentProfileSpec, BackgroundTaskEvent, BackgroundTaskNotification, MessageKind, TaskStatus } from './multiagent.ts';
import type { UserInputAnswer, UserInputOption } from './user-input.ts';
import type { ImageAttachment } from './attachments.ts';
import type { ToolDeferralConfig } from './tool.ts';

export const SESSION_FORMAT_VERSION = 7;

/** `parent`: a task from the agent that started this one. `peer`: a team message from another agent. */
export type InputSource = 'local' | 'remote' | 'test' | 'parent' | 'peer';
/** How the turn that takes an input should work; absent is the normal way. */
export type InputMode = 'workflow';
/**
 * How a running input should be delivered.
 * - `queue`: wait for the current turn to finish, then start a new turn (the historical behavior).
 * - `steer`: a user correction claimed at a safe step boundary.
 * - `notification`: a runtime report using the same boundary, never a user correction.
 */
export type InputIntent = 'queue' | 'steer' | 'notification';
export type ApprovalDecision = 'allow' | 'deny' | 'expired';
export type ApprovalScope = 'once' | 'session';
export type Risk = 'low' | 'high';

/** Every model-visible fact has an event here ("model-visible means logged"). */
/** Sticky tool presentation. `auto` routes each turn between native direct tools and the run_script SDK. */
export type ToolPresentation = 'native' | 'code' | 'auto';

/** Numeric runtime limits captured when a session is created and replayed on resume. */
export interface SessionRuntimeConfig {
  approvalTimeoutMs: number;
  spillChars: number;
  maxContextTokens: number;
  maxScriptCalls: number | null;
  scriptHintEvery: number;
  /**
   * Per-turn model-request cap fixed for this session; null means unlimited.
   * Absent in logs written before per-session step limits existed, in which
   * case the loop plugin's own configuration applies.
   */
  maxSteps?: number | null;
  /**
   * Whether projected mid-turn `turn/steered` messages get the anchoring
   * envelope prefix (D2). Absent in older logs; defaults to enabled.
   */
  steerEnvelope?: boolean;
  /**
   * Full approval baseline (mode and lists) seeded from settings when the
   * session was created, used to shadow the process-level approver. Absent in
   * logs written before per-session approval baselines existed; the approver
   * service's own configuration then applies. User changes are logged
   * separately as approval/policy-changed and take precedence on replay.
   */
  approvalBaseline?: ApprovalPolicyConfig | null;
  /** Default reasoning effort for fresh top-level sessions, fixed at creation. */
  initialEffort?: string;
  /**
   * Tool presentation a fresh session starts with, seeded from
   * `[agent] default_presentation`; absent means native. A logged
   * `presentation/changed` (the `/code` command) always wins on replay.
   */
  defaultPresentation?: ToolPresentation;
  /** `[agent] disabled_tools` when the session was created: tools it neither sees nor runs. */
  disabledTools?: readonly string[];
  /**
   * Deferred tool loading when the session was created (`[agent] defer_tools`);
   * null or absent sends every tool schema with each request. The tools loaded
   * since are the logged `tool/loaded` events.
   */
  toolDeferral?: ToolDeferralConfig | null;
  /**
   * Operator cap on the context limit (`[agent] auto_compact`, set with
   * `/autocompact`): the limit in effect is the model's context window or this
   * value, whichever is smaller. Absent when unset. Unlike the rest of the
   * snapshot it is a global setting: the current operator value wins on resume.
   */
  autoCompactTokens?: number;
  /**
   * Session-scoped settings slices for prompt/section plugins keyed by plugin
   * name (for example `memory-local`). Generic and JSON-safe; plugins validate
   * their own slice.
   */
  pluginSettings?: Record<string, unknown>;
}

export interface SessionEventMap {
  /** `parent`, `depth` and `tools` are set for subagent child sessions only. */
  'session/created': {
    profile: string;
    cwd: string;
    parent?: { sessionId: SessionId; callId: CallId };
    name?: string;
    depth?: number;
    tools?: string[];
    /** Catalog entries it runs with (inherited by a subagent); resume rebuilds its scope from them. */
    composition?: AgentProfileSpec;
    kind?: AgentKind;
    /** Runtime limits fixed for this session; absent in logs written before configuration snapshots. */
    runtimeConfig?: SessionRuntimeConfig;
  };
  /** The session was closed on purpose (a subagent closed by its parent); it accepts no more input. */
  'session/closed': { by: string; reason: string };
  'session/resumed': { interruptedCalls: CallId[]; expiredApprovals: RequestId[] };
  /** Durable background-task lifecycle; the registry rebuilds from the latest record per taskId. */
  'background/task': BackgroundTaskEvent;
  /**
   * `mode: "workflow"`: the input came from /workflow <prompt> (or a task from an agent in that mode); the turn
   * that takes it gets run_script orchestration guidance, and agents started in it work the same way.
   */
  'input/accepted': {
    inputId: InputId;
    text: string;
    mode?: InputMode;
    /** Durable client idempotency key. */
    clientMessageId?: string;
    outputSchema?: JsonSchema;
    /** Locators only; bytes live in the session blob store. */
    attachments?: readonly ImageAttachment[];
  } & (
    | { source: InputSource; intent?: Exclude<InputIntent, 'notification'>; notification?: never }
    | { source: 'peer'; intent: 'notification'; notification: BackgroundTaskNotification }
  );
  'turn/started': { turnId: TurnId; inputIds: InputId[] };
  /**
   * Steers and automated notifications claimed at a safe step boundary (after the previous model
   * message's tool results are logged, before the next request). The
   * projection renders each according to its accepted intent at this position, inside the
   * same turn. Consumed by recovery alongside `turn/started`.
   */
  'turn/steered': { turnId: TurnId; inputIds: InputId[] };
  /** A structured-output attempt failed AJV validation and the errors were fed back for another attempt. */
  'output/repair': { turnId: TurnId; attempt: number; errors: string[] };
  'step/started': { turnId: TurnId; step: number };
  'model/message': { turnId: TurnId; step: number; message: AssistantMessage; partial: boolean };
  'model/attempt': { turnId: TurnId; step: number; error: string; partialText: string };
  /** Token usage the provider reported for one model request. Not model-visible; drives cost and context displays. */
  'model/usage': { turnId: TurnId; step: number; usage: TokenUsage; /** Kernel-measured generation window; absent on logs written before timing was recorded. */ timing?: ModelUsageTiming };
  /** `parent`: the run_script call that made this call; such calls stay out of model history. */
  'tool/requested': { turnId: TurnId; callId: CallId; name: string; args: JsonValue; parent?: CallId };
  'approval/requested': { requestId: RequestId; callId: CallId; name: string; args: JsonValue; risk: Risk; /** Epoch ms when the request auto-denies; null waits until answered or the turn is interrupted (Claude Code parity). */ expiresAt: number | null; /** Safety guard forcing a prompt even under allow-all. */ guard?: ApprovalGuard };
  'approval/resolved': { requestId: RequestId; callId: CallId; decision: ApprovalDecision; scope: ApprovalScope; by: string };
  'user-input/requested': {
    requestId: RequestId;
    callId: CallId;
    question: string;
    header?: string;
    options: UserInputOption[];
    allowSupplement: boolean;
  };
  'user-input/resolved': {
    requestId: RequestId;
    callId: CallId;
    outcome: 'answered' | 'cancelled';
    answer?: UserInputAnswer;
    reason?: 'user' | 'interrupted' | 'resumed' | 'unavailable';
    by: string;
  };
  /** The session's approval override changed; `null` resets it and clears tools allowed for the session. */
  'approval/policy-changed': { policy: SessionApprovalPolicy | null; by: string };
  /**
   * The model this session runs changed, at a turn boundary. Replayed on resume, so a
   * conversation keeps its model across a daemon restart; `contextWindow` is its limit.
   */
  'model/changed': {
    model: string;
    provider: string;
    contextWindow: number;
    /** Thinking-effort override chosen with the model; absent on older logs, null resets to the provider default. */
    effort?: string | null;
    /** Thinking label to show now (the override, else the provider's configured label); absent on older logs. */
    reasoning?: string | null;
    by: string;
  };
  /** Session tool presentation changed; replayed on resume. `code` exposes run_script as the data-tool entry. */
  'presentation/changed': { presentation: ToolPresentation; by: string };
  /**
   * A tool_search call loaded deferred tools; from here on their schemas join
   * each request. Replay rebuilds the loaded set from these events.
   */
  'tool/loaded': { callId: CallId; names: string[] };
  'tool/started': { callId: CallId };
  'tool/result': { callId: CallId; result: ToolResult };
  'tool/late-result': { callId: CallId };
  'turn/completed': { turnId: TurnId; outcome: TurnOutcome };
  'log/repaired': { droppedBytes: number };
  /** Team events live in the main agent's log; `by` and `from` are agent names. A task event sets the given fields. */
  'team/task': { taskId: string; title?: string; status?: TaskStatus; owner?: string | null; note?: string; artifacts?: string[]; by: string };
  'team/channel-opened': { channel: string; topic: string; goal: string; members: string[]; by: string };
  'team/message': { channel: string; messageId: number; from: string; kind: MessageKind; text: string };
  /** Too many messages, or two agents going back and forth without a decision; only closing is allowed afterwards. */
  'team/channel-paused': { channel: string; reason: string };
  'team/channel-closed': { channel: string; by: string; resolution: string };
  /**
   * A registered plugin was loaded into this agent at runtime; `by` is "model", or "kernel:launcher" when copied
   * from the agent that started it. A model-written plugin from the store also has its `version` and `sha256`, which
   * the user approved; resume reloads exactly that file.
   */
  'mount/loaded': { name: string; slot: MountSlot; by: string; version?: number; sha256?: string };
  'mount/unloaded': { name: string; slot: MountSlot; by: string; reason: string };
  /** An event a plugin defined (see plugin-events.ts); `name` is `<plugin>/<event>`. */
  'plugin/event': { plugin: string; name: string; payload: JsonValue; modelVisible: boolean; ignorable: boolean };
}

export type SessionEventType = keyof SessionEventMap;

export interface EventEnvelope {
  seq: number;
  at: number;
  sessionId: SessionId;
}

export type SessionEventOf<K extends SessionEventType> = EventEnvelope & { type: K } & SessionEventMap[K];
export type SessionEvent = { [K in SessionEventType]: SessionEventOf<K> }[SessionEventType];

/** Event body before the log assigns seq/at/sessionId. */
export type SessionEventDraft = { [K in SessionEventType]: { type: K } & SessionEventMap[K] }[SessionEventType];

/** Events that must be fsynced before the session proceeds. */
export const DURABLE_EVENTS: ReadonlySet<SessionEventType> = new Set<SessionEventType>([
  'session/created',
  'session/resumed',
  'session/closed',
  'background/task',
  'input/accepted',
  'turn/steered',
  'output/repair',
  'tool/loaded',
  'tool/started',
  'approval/resolved',
  'user-input/resolved',
  'approval/policy-changed',
  'model/changed',
  'presentation/changed',
  'turn/completed',
  'log/repaired',
  'plugin/event',
  'mount/loaded',
  'mount/unloaded',
  'team/task',
  'team/channel-opened',
  'team/message',
  'team/channel-paused',
  'team/channel-closed',
]);

/** Narrowed event for a given type, assignable back to SessionEvent. */
export type EventOf<K extends SessionEventType> = Extract<SessionEvent, { type: K }>;
