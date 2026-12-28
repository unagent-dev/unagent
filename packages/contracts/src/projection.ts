import type { SessionApprovalPolicy } from './approval.ts';
import type { InputId, JsonValue, RequestId, SessionId } from './ids.ts';
import type { ModelUsageTiming, TokenUsage } from './model.ts';
import type { AgentProgress } from './agent-progress.ts';
import type { AgentKind, BackgroundTaskInfo, BackgroundTaskNotification, ChannelInfo, ChannelMessage, TeamTask } from './multiagent.ts';
import type { PendingUserInput } from './user-input.ts';
import type { ProcessTaskInfo } from './tool.ts';

export type SessionView = 'idle' | 'running';

export interface PendingTaskNotification {
  inputId: InputId;
  text: string;
  notification: BackgroundTaskNotification;
}

export type TranscriptItem =
  | { kind: 'user'; text: string }
  | { kind: 'notification'; text: string; notification: BackgroundTaskNotification }
  | { kind: 'assistant'; text: string; partial: boolean; source?: 'text' | 'reasoning' }
  | { kind: 'tool'; callId: string; name: string; status: 'pending' | 'ok' | 'error'; summary: string }
  | { kind: 'turn'; outcome: 'completed' | 'interrupted' | 'failed'; detail: string };

/** Compact client view projected from the log; replaces a long event replay. */
export interface SessionSnapshot {
  lastSeq: number;
  state: SessionView;
  transcript: TranscriptItem[];
  pendingApprovals: { requestId: RequestId; name: string; args: JsonValue }[];
  pendingUserInputs: PendingUserInput[];
  /** Accepted runtime reports, not transcript entries until a turn claims them. */
  pendingNotifications?: PendingTaskNotification[];
  /** Durable agent background-task records reconstructed from lifecycle events. */
  backgroundTasks?: BackgroundTaskInfo[];
  /** Live shell/process tasks from the session workspace; absent for older daemons. */
  processTasks?: ProcessTaskInfo[];
  usage: UsageTotals;
  /** Task board and channels of the team this session leads; optional so older daemons still parse. */
  team?: { tasks: TeamTask[]; channels: { info: ChannelInfo; messages: ChannelMessage[] }[] };
}

/** Running totals over every model request of a session. */
export interface UsageTotals {
  requests: number;
  input: number;
  output: number;
  reasoning: number;
  cached: number;
  /** Prompt tokens of the requests that reported a cache figure; the base of the hit rate. */
  cacheBase: number;
  /**
   * Output tokens of requests that had a positive measured generation window.
   * Paired with {@link outputGenerationMs} so legacy events without timing do
   * not put their output on the speed numerator.
   */
  timedOutput: number;
  /** Sum of the measured generation windows in milliseconds; the denominator of the throughput rate. */
  outputGenerationMs: number;
  /** Prompt size of the latest request: how full the context window is. */
  lastInput: number;
}

export const emptyUsage = (): UsageTotals => ({ requests: 0, input: 0, output: 0, reasoning: 0, cached: 0, cacheBase: 0, timedOutput: 0, outputGenerationMs: 0, lastInput: 0 });

export const addUsage = (totals: UsageTotals, usage: TokenUsage, timing?: ModelUsageTiming): UsageTotals => ({
  requests: totals.requests + 1,
  input: totals.input + usage.input,
  output: totals.output + usage.output,
  reasoning: totals.reasoning + (usage.reasoning ?? 0),
  cached: totals.cached + (usage.cached ?? 0),
  cacheBase: totals.cacheBase + (usage.cached === undefined ? 0 : usage.input),
  timedOutput: totals.timedOutput + ((timing?.generationMs ?? 0) > 0 ? usage.output : 0),
  outputGenerationMs: totals.outputGenerationMs + Math.max(0, timing?.generationMs ?? 0),
  lastInput: usage.input,
});

/** Share of prompt tokens served from cache, or null when the provider never reported caching. */
export const cacheHitRate = (totals: UsageTotals): number | null => (totals.cacheBase === 0 ? null : totals.cached / totals.cacheBase);

/**
 * Session-average output throughput in tokens per second, or null when no
 * request carried a measured generation window (older logs, or no output yet).
 * The rate weights each request by its own generation window, so it is the
 * ratio of summed output tokens to summed generation time.
 */
export const outputTokensPerSecond = (totals: UsageTotals): number | null =>
  totals.outputGenerationMs <= 0 ? null : (totals.timedOutput / totals.outputGenerationMs) * 1000;

/** Static facts about a session for status displays; sent when a client attaches. */
export interface SessionInfo {
  model: string;
  /** Provider that owns `model`; absent for older daemon projections or provider-native ids. */
  modelProvider?: string;
  /** Thinking setting label; `null` means the provider default. */
  reasoning: string | null;
  /** `null` when no approver is configured: every tool call is denied. */
  approval: { mode: string; allowTools: string[]; denyTools: string[] } | null;
  /** The user's override for this session; optional so older daemons still parse. */
  sessionApproval?: SessionApprovalPolicy | null;
  contextLimit: number;
  /** Session auto-compaction trigger ratio; optional for older daemons. */
  compactionTriggerRatio?: number;
  /** Tool presentation mode; optional so older daemons still parse. Defaults to native. */
  presentation?: 'native' | 'code' | 'auto';
}

/** Identifies a subagent in what clients show: its name, session and place in the tree. */
export interface AgentRef {
  sessionId: SessionId;
  name: string;
  depth: number;
  /** The session that opened it. */
  parentId: SessionId;
  /** Model and added capabilities when it runs with its own profile, e.g. "claude-opus-5-5 +web". */
  label?: string;
  /** Optional so older daemons still parse; absent means subagent. */
  kind?: AgentKind;
  /** True for a detached background task; optional so older daemons omit it. */
  background?: boolean;
}

/** A live subagent below an attached session, sent on attach so a client can show pending approvals. */
export interface AgentStatus {
  subagent: AgentRef;
  state: SessionView;
  pendingApprovals: SessionSnapshot['pendingApprovals'];
  pendingUserInputs: SessionSnapshot['pendingUserInputs'];
  /** What it is doing; optional so older daemons still parse. */
  progress?: AgentProgress;
}
