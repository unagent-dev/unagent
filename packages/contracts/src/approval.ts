import type { ApprovalScope, Risk } from './events.ts';
import type { CallId, JsonValue, RequestId, SessionId } from './ids.ts';
import type { ToolAnnotations } from './tool.ts';

export type SessionApprovalMode = 'ask' | 'read-only' | 'allow-all';

/**
 * Full approval baseline (mode plus tool lists). A daemon re-resolves this
 * from settings for every new session and shadows the process-level approver
 * with a session approver, so edits apply to new sessions without a restart.
 */
export interface ApprovalPolicyConfig {
  mode: SessionApprovalMode;
  allowTools: string[];
  denyTools: string[];
}

/**
 * Builds session-scoped approvers that share one interactive inbox. The root
 * plugin provides the hub; a session shadows `approver` with
 * `hub.approverFor(freshConfig)` while client responses still reach the shared
 * `approvalInbox` keyed by request id.
 */
export interface ApprovalHub {
  approverFor(config: ApprovalPolicyConfig): Approver;
}

/**
 * A user's change to approval for one session (for example through
 * `/approval`). Logged as approval/policy-changed and replayed on resume.
 */
export interface SessionApprovalPolicy {
  /** Replaces the profile's mode for this session; absent keeps the profile's. */
  mode?: SessionApprovalMode;
  /** Added to the profile's lists; a tool in denyTools is always denied. */
  allowTools: string[];
  denyTools: string[];
}

export interface ApprovalRequest {
  requestId: RequestId;
  sessionId: SessionId;
  callId: CallId;
  toolName: string;
  args: JsonValue;
  annotations: ToolAnnotations;
  risk: Risk;
  /** Epoch ms for auto-expiry; null means no timeout (answer or interrupt only). */
  expiresAt: number | null;
  /** The session's override, if the user set one; the approver merges it with its own policy. */
  session?: SessionApprovalPolicy;
}

export interface ApprovalResponse {
  decision: 'allow' | 'deny';
  scope: ApprovalScope;
  /** Who decided: a client principal or a policy name. */
  by: string;
}

/**
 * Approval policy plugin. The kernel calls it for every tool call and treats a
 * missing approver, a thrown error or an expired request as deny (fail-closed).
 */
export interface Approver {
  request(request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalResponse>;
  /** Policy summary for status displays; optional so simple approvers stay one function. */
  describe?(): ApprovalPolicyInfo;
}

export interface ApprovalPolicyInfo {
  /** Policy name, e.g. "ask", "read-only", "allow-all". */
  mode: string;
  allowTools: string[];
  denyTools: string[];
}

/**
 * Interactive approvals waiting for a client. The first `respond` for a
 * request wins; later ones return false. Provided by approval plugins that
 * forward requests to clients.
 */
export interface ApprovalInbox {
  pending(sessionId: SessionId): ApprovalRequest[];
  respond(sessionId: SessionId, requestId: RequestId, response: ApprovalResponse): boolean;
}
