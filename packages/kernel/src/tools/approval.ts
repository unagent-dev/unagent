import type { ApprovalDecision, ApprovalScope, Approver, Risk, SessionApprovalPolicy, SessionId, ToolCall, ToolDefinition } from '@unagent/contracts';
import type { EventLog } from '../log/event-log.ts';
import { newRequestId } from '../ids.ts';

export interface ApprovalOutcome {
  decision: ApprovalDecision;
  scope: ApprovalScope;
  by: string;
}

interface ApprovalInput {
  log: EventLog;
  sessionId: SessionId;
  approver: Approver | undefined;
  call: ToolCall;
  tool: ToolDefinition;
  timeoutMs: number;
  signal: AbortSignal;
  now: () => number;
  /** Risk after the tool/before-approval gates; never lower than the tool's own. */
  risk: Risk;
  /** The user's override for this session, passed to the approver. */
  session: SessionApprovalPolicy | null;
}

/**
 * Asks the approver and logs both request and resolution. Fails closed: no
 * approver, an approver error, a timeout or an interrupted turn mean deny.
 */
export const requestApproval = async (input: ApprovalInput): Promise<ApprovalOutcome> => {
  const { log, call, tool } = input;
  const requestId = newRequestId();
  // timeoutMs <= 0 means no auto-expiry (Claude Code parity): wait for an
  // answer or turn interrupt only.
  const expiresAt = input.timeoutMs > 0 ? input.now() + input.timeoutMs : null;
  const { risk } = input;
  await log.append({ type: 'approval/requested', requestId, callId: call.id, name: tool.name, args: call.args, risk, expiresAt });
  const outcome = await decide(input, { requestId, expiresAt, risk });
  await log.append({ type: 'approval/resolved', requestId, callId: call.id, ...outcome });
  return outcome;
};

const DENY_NO_APPROVER: ApprovalOutcome = { decision: 'deny', scope: 'once', by: 'kernel:no-approver' };

const decide = async (
  input: ApprovalInput,
  request: { requestId: ReturnType<typeof newRequestId>; expiresAt: number | null; risk: 'low' | 'high' },
): Promise<ApprovalOutcome> => {
  if (input.approver === undefined) return DENY_NO_APPROVER;
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  input.signal.addEventListener('abort', abort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<ApprovalOutcome | null>((resolve) => {
    if (input.timeoutMs > 0) {
      timer = setTimeout(() => resolve({ decision: 'expired', scope: 'once', by: 'kernel:timeout' }), input.timeoutMs);
    } else {
      // Never resolves; kept in the race only to satisfy the union.
      resolve(null);
    }
  });
  const interrupted = new Promise<ApprovalOutcome>((resolve) => {
    controller.signal.addEventListener('abort', () => resolve({ decision: 'deny', scope: 'once', by: 'kernel:interrupt' }), { once: true });
  });
  const answered = input.approver
    .request({
      requestId: request.requestId,
      sessionId: input.sessionId,
      callId: input.call.id,
      toolName: input.tool.name,
      args: input.call.args,
      annotations: input.tool.annotations,
      risk: request.risk,
      expiresAt: request.expiresAt,
      ...(input.session === null ? {} : { session: input.session }),
    }, controller.signal)
    .then(
      (response): ApprovalOutcome => ({ decision: response.decision, scope: response.scope, by: response.by }),
      (): ApprovalOutcome => ({ decision: 'deny', scope: 'once', by: 'kernel:approver-error' }),
    );
  try {
    const outcome = await Promise.race([answered, expired, interrupted]);
    // With no timeout the expired promise resolves null; prefer answered/interrupted.
    if (outcome !== null) return outcome;
    return await answered;
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener('abort', abort);
    // Tell a still-pending approver (e.g. a client prompt) that the request is gone.
    controller.abort();
  }
};
