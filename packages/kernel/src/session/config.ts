import type { ApprovalPolicyConfig, ToolDeferralConfig } from '@unagent/contracts';

/**
 * Runtime limits resolved when a session is created and captured in its
 * `session/created.runtimeConfig`; a resume replays the snapshot instead of
 * the current operator settings.
 */
export interface SessionConfig {
  approvalTimeoutMs: number;
  spillChars: number;
  /** Requests estimated above this size fail the turn instead of being sent. The daemon injects the selected model's window. */
  maxContextTokens: number;
  /** Calls one run_script may make; null means no limit. */
  maxScriptCalls: number | null;
  /** Direct read-only calls in a turn after which a result suggests run_script; 0 turns it off. */
  scriptHintEvery: number;
  /**
   * Per-turn model-request cap resolved when the session is created. Omitted
   * when the operator setting is absent so the loop plugin's own config
   * (including profile-file config) stays authoritative; an explicit null
   * means unlimited and overrides that default.
   */
  maxSteps?: number | null;
  /**
   * Wrap mid-turn `turn/steered` messages with the anchoring envelope prefix
   * (D2). Defaults to true; false renders steer text verbatim.
   */
  steerEnvelope?: boolean;
  /**
   * Full approval baseline (mode and tool lists) resolved from fresh operator
   * settings for a new session. Null when the profile supplies no session
   * default; the process-level approver then applies. A logged user policy
   * always wins on resume.
   */
  approvalBaseline: ApprovalPolicyConfig | null;
  /** Default reasoning effort for a fresh top-level session; optional. */
  initialEffort?: string;
  /**
   * Tool presentation a fresh session starts with, from
   * `[agent] default_presentation`. Absent keeps the native default; a logged
   * `presentation/changed` event overrides it on resume.
   */
  defaultPresentation?: 'native' | 'code' | 'auto';
  /** Tools removed from the session's schemas and execution, from `[agent] disabled_tools`; subagents inherit it. */
  disabledTools?: readonly string[];
  /** Auto-compaction trigger share of maxContextTokens; defaults to the compaction plugin's 0.85. */
  compactionTriggerRatio?: number;
  /** Deferred tool loading from `[agent] defer_tools` and `[agent] always_loaded_tools`; subagents inherit it. */
  toolDeferral?: ToolDeferralConfig | null;
  /**
   * Operator cap on the context limit from `[agent] auto_compact` (set with
   * `/autocompact`); the effective limit is the smaller of it and the current
   * model's context window. Absent when unset. A global setting rather than a
   * per-session snapshot: resume and `/autocompact` apply the current value.
   */
  autoCompactTokens?: number;
  /** Session-scoped plugin settings slices keyed by plugin name. */
  pluginSettings?: Record<string, unknown>;
}

export const DEFAULT_SESSION_CONFIG: SessionConfig = {
  // 0 = wait indefinitely for a human answer or turn interrupt, matching Claude
  // Code's interactive permission prompt. Embedding hosts/settings may set a
  // positive timeout for asynchronous channels.
  approvalTimeoutMs: 0,
  spillChars: 30_000,
  maxContextTokens: 1_000_000,
  maxScriptCalls: null,
  scriptHintEvery: 8,
  approvalBaseline: null,
};
