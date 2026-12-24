import type {
  ApprovalScope,
  JsonSchema,
  CommandInfo, CommandResult, CompactProgress, InputId, RequestId, SessionEvent, SessionHostApproval, SessionHostModel, SessionId, SessionInfo, SessionMcpServer, SessionSnapshot, SessionSummary, SessionSystemPrompt, SessionView, AgentRef, AgentStatus, ProcessTaskInfo, TurnId, UserInputDecision, AttachmentPutParams, AttachmentPutResult, SubmitAttachmentRef } from '@unagent/contracts';

export const PROTOCOL_VERSION = 1;
export const SUPPORTED_VERSIONS: readonly number[] = [1];

/** Capabilities a server may announce; clients ignore ones they do not know. */
export type Capability =
  | 'session.resume'
  | 'session.resync'
  | 'session.options'
  | 'session.hostControls'
  | 'turn.steer'
  | 'turn.outputSchema'
  | 'image-attachments'
  | 'session.steer'
  | 'approval.multi-client'
  | 'user-input'
  | 'daemon.control'
  | 'commands'
  | 'agent.send'
  | 'setup';

/**
 * How a submitted input is delivered while a turn is active.
 * - `followUp`: wait for the current turn to finish, then start the next turn (default).
 * - `steer`: fold into the active turn at the next safe step boundary.
 */
export type TurnDelivery = 'steer' | 'followUp';

/** Delivery state of a steer request at acceptance time (or on idempotent replay). */
export type SteerDisposition = 'pending' | 'queued' | 'injected';

/** What a daemon reports about itself; fields after `name` are optional so older daemons still parse. */
export interface ServerInfo {
  name: string;
  /**
   * Release version of the bundled `@unagent/cli` this daemon ships with
   * (e.g. `0.1.2`). Absent on daemons built before version-aware restart;
   * the TUI treats a missing/different version as stale and restarts once.
   * Source/dev daemons report `dev`.
   */
  version?: string;
  /** Source fingerprint (see computeBuildId); a mismatch means the daemon runs older code. */
  build?: string;
  pid?: number;
  /**
   * Settings file the daemon loaded. `hash` covers the whole file; `restartHash`
   * excludes keys that are reloaded for new sessions. It is optional for old daemons.
   * `null` means the daemon started from a profile file.
   */
  settings?: { path: string; hash: string; restartHash?: string | null } | null;
}

export interface AttachResult {
  sessionId: SessionId;
  state: SessionView;
  lastSeq: number;
  /** Either the events after `afterSeq`, or a snapshot when the client is too far behind. */
  events: SessionEvent[];
  snapshot: SessionSnapshot | null;
  /** Optional so older servers still interoperate; clients show "unknown" without it. */
  info?: SessionInfo;
  /** Open subagents below this session with their pending approvals, so a reconnecting client can answer them. */
  subagents?: AgentStatus[];
}

export type SetupProviderPreset = 'deepseek' | 'openai' | 'custom';
export type SetupCredentialMode = 'inline' | 'env';
export type SetupConfigKind = 'model' | 'provider';
export type SetupStatusReason = 'missing' | 'no_model' | 'invalid_model' | 'invalid_settings' | 'configured';

export interface SetupDraft {
  provider: SetupProviderPreset;
  /** Which TOML shape to write: a [models.x] entry or a [providers.x] endpoint. Older clients omit this and get "model". */
  kind?: SetupConfigKind;
  baseUrl: string;
  model: string;
  credentialMode: SetupCredentialMode;
  /** Inline secret. Empty means "keep the existing inline key" when one is configured. */
  apiKey: string;
  /** Environment variable name when credentialMode is "env". */
  apiKeyEnv: string;
}

export interface SetupStatusResult {
  setupRequired: boolean;
  reason: SetupStatusReason;
  settingsPath: string;
  draft: SetupDraft;
  hasInlineKey: boolean;
  hasApiKeyEnv: boolean;
  /** Non-secret, user-facing configuration error from the current settings file. */
  error?: string;
}

export interface SetupTestResult {
  ok: true;
  message: string;
  model: string;
}

export interface SetupSaveResult {
  restartRequired: true;
  setupRequired: false;
  settingsPath: string;
}

export interface Methods {
  initialize: {
    params: { protocolVersion: number; client: { name: string }; capabilities: string[] };
    result: {
      protocolVersion: number;
      server: ServerInfo;
      capabilities: Capability[];
      /** True for a first-run daemon that only serves setup.* and daemon.shutdown. */
      setupRequired?: boolean;
    };
  };
  'setup.status': { params: Record<string, never>; result: SetupStatusResult };
  'setup.test': { params: { draft: SetupDraft }; result: SetupTestResult };
  'setup.save': { params: { draft: SetupDraft }; result: SetupSaveResult };
  'session.create': {
    params: {
      cwd: string;
      systemPrompt?: SessionSystemPrompt;
      mcpServers?: SessionMcpServer[];
      skillDirs?: string[];
      approval?: SessionHostApproval;
      disabledTools?: string[];
      model?: SessionHostModel;
      reasoningEffort?: string;
      outputSchema?: JsonSchema;
      allowedReadRoots?: string[];
    };
    result: AttachResult;
  };
  'session.attach': { params: { sessionId: SessionId; afterSeq: number }; result: AttachResult };
  'session.resume': {
    params: {
      sessionId: SessionId;
      afterSeq: number;
      systemPrompt?: SessionSystemPrompt;
      mcpServers?: SessionMcpServer[];
      skillDirs?: string[];
      approval?: SessionHostApproval;
      disabledTools?: string[];
      model?: SessionHostModel;
      reasoningEffort?: string;
      outputSchema?: JsonSchema;
      allowedReadRoots?: string[];
    };
    result: AttachResult;
  };
  'session.resync': { params: { sessionId: SessionId; afterSeq: number }; result: AttachResult };
  /** Historical sessions for `unagent resume` without an id; cwd optionally filters the list. */
  'session.list': { params: { cwd?: string }; result: { sessions: SessionSummary[] } };
  /**
   * Submits a message. `delivery: 'followUp'` (default) keeps the historical
   * queue-batching behavior: an input arriving during a turn starts the next
   * turn. `delivery: 'steer'` folds the input into the active turn at the next
   * safe step boundary and settles with the same `turn/completed`; when idle it
   * starts a turn normally. `clientMessageId` is durable idempotency.
   */
  'turn.submit': {
    params: {
      sessionId: SessionId;
      text: string;
      delivery?: TurnDelivery;
      clientMessageId?: string;
      outputSchema?: JsonSchema;
      /** Images previously uploaded with `attachment.put`, in display order. */
      attachments?: readonly SubmitAttachmentRef[];
    };
    result: {
      inputId: InputId;
      delivery?: TurnDelivery;
      disposition?: SteerDisposition;
    };
  };
  /** Uploads one image's base64 bytes to the session blob store; returns metadata/locator. */
  'attachment.put': { params: AttachmentPutParams; result: AttachmentPutResult };
  /**
   * Alias for `turn.submit` with `delivery: 'steer'`. Prefer the `delivery`
   * field on `turn.submit` (issue #4); this method remains for earlier clients.
   */
  'turn.steer': {
    params: { sessionId: SessionId; text: string; clientMessageId?: string };
    result: { inputId: InputId; disposition: SteerDisposition; turnId?: TurnId };
  };
  'turn.interrupt': { params: { sessionId: SessionId }; result: { interrupted: boolean } };
  /** Slash commands the session's plugins provide. */
  'command.list': { params: { sessionId: SessionId }; result: { commands: CommandInfo[] } };
  /** Runs a slash command; `name` has no leading slash. The client performs the returned actions. */
  'command.run': { params: { sessionId: SessionId; name: string; args: string }; result: CommandResult };
  /** Number of turns running across all sessions; attachedClients counts live session views. */
  'daemon.status': {
    params: Record<string, never>;
    result: { activeTurns: number; sessions: number; attachedClients?: number };
  };
  /** Stops the daemon if no turn is running. Without force, an attached client makes the server decline. */
  'daemon.shutdown': {
    params: { reason: string; force?: boolean };
    result: { accepted: boolean; activeTurns: number; attachedClients?: number };
  };
  /** Every logged event of an open agent below the attached session, for a client that shows that agent on its own. */
  'agent.history': { params: { sessionId: SessionId; agentId: SessionId }; result: { events: SessionEvent[] } };
  /** Lists live shell/process tasks for the root session or one descendant agent. */
  'processTask.list': { params: { sessionId: SessionId; agentId?: SessionId }; result: { tasks: ProcessTaskInfo[] } };
  /** Reads non-destructive recent output from a live shell/process task. */
  'processTask.output': { params: { sessionId: SessionId; agentId?: SessionId; id: string }; result: { output: string; logPath?: string | null } };
  /** Kills a live shell/process task owned by the root session or one descendant agent. */
  'processTask.kill': { params: { sessionId: SessionId; agentId?: SessionId; id: string }; result: { killed: boolean } };
  /** Kills a detached agent run (`bg-n`) owned by the root session. */
  'backgroundTask.kill': { params: { sessionId: SessionId; id: string; reason?: string }; result: { killed: boolean } };
  /** Sends an operator message directly to an open agent below `sessionId`; it queues/runs on that agent's inbox. */
  'agent.send': { params: { sessionId: SessionId; agentId: SessionId; text: string }; result: { inputId: InputId } };
  /** Full requested/result events for one tool call after a compact snapshot omitted its details. */
  'session.tool': {
    params: { sessionId: SessionId; callId: string };
    result: {
      requested: Extract<SessionEvent, { type: 'tool/requested' }>;
      result: Extract<SessionEvent, { type: 'tool/result' }> | null;
    };
  };
  'approval.respond': {
    params: { sessionId: SessionId; requestId: RequestId; decision: 'allow' | 'deny'; scope: ApprovalScope };
    result: { accepted: true };
  };
  'userInput.respond': {
    params: { sessionId: SessionId; requestId: RequestId; decision: UserInputDecision };
    result: { accepted: true };
  };
}
export type MethodName = keyof Methods;

export interface Notifications {
  'session.event': { sessionId: SessionId; event: SessionEvent };
  'session.delta': { sessionId: SessionId; turnId: TurnId; text: string };
  /** Thinking text streamed before or between answer text; transport-only like deltas. */
  'session.reasoning': { sessionId: SessionId; turnId: TurnId; text: string };
  /** Ephemeral compaction progress (auto salvage or /compact); not logged, absent on replay. */
  'session.compact': { sessionId: SessionId; turnId?: TurnId; progress: CompactProgress };
  /**
   * An event of a subagent below the attached session `sessionId`. Answer its
   * approvals with approval.respond and the subagent's own session id.
   */
  'agent.event': { sessionId: SessionId; subagent: AgentRef; event: SessionEvent };
  /** A subagent below the attached session was opened or closed. */
  'agent.changed': { sessionId: SessionId; change: 'opened' | 'closed'; subagent: AgentRef };
}
export type NotificationName = keyof Notifications;
