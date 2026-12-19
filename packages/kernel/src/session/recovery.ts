import type { CallId, InputId, RequestId, SessionEvent, TurnId } from '@unagent/contracts';
import type { EventLog } from '../log/event-log.ts';
import { findOpenCalls } from './open-calls.ts';

export interface RecoveryResult {
  /** Inputs accepted before the crash that no turn consumed; they run as the next turn. */
  requeued: InputId[];
  interruptedCalls: CallId[];
  expiredApprovals: RequestId[];
}

const findOpenTurn = (events: readonly SessionEvent[]): TurnId | undefined => {
  let open: TurnId | undefined;
  for (const event of events) {
    if (event.type === 'turn/started') open = event.turnId;
    else if (event.type === 'turn/completed' && event.turnId === open) open = undefined;
  }
  return open;
};

const findPendingApprovals = (events: readonly SessionEvent[]): Map<RequestId, CallId> => {
  const pending = new Map<RequestId, CallId>();
  for (const event of events) {
    if (event.type === 'approval/requested') pending.set(event.requestId, event.callId);
    else if (event.type === 'approval/resolved') pending.delete(event.requestId);
  }
  return pending;
};

const findPendingUserInputs = (events: readonly SessionEvent[]): Map<RequestId, CallId> => {
  const pending = new Map<RequestId, CallId>();
  for (const event of events) {
    if (event.type === 'user-input/requested') pending.set(event.requestId, event.callId);
    else if (event.type === 'user-input/resolved') pending.delete(event.requestId);
  }
  return pending;
};

const findUnconsumedInputs = (events: readonly SessionEvent[]): InputId[] => {
  const consumed = new Set<InputId>();
  for (const event of events) {
    if (event.type === 'turn/started') for (const id of event.inputIds) consumed.add(id);
    // Steer inputs injected at a step boundary are consumed too; otherwise a
    // resumed log would replay them as a duplicate next turn.
    if (event.type === 'turn/steered') for (const id of event.inputIds) consumed.add(id);
  }
  return events.flatMap((event) => (event.type === 'input/accepted' && !consumed.has(event.inputId) ? [event.inputId] : []));
};

/**
 * Closes whatever a crash left open, so the log again satisfies every
 * invariant. Appends only; never re-executes a tool call.
 */
export const recoverLog = async (log: EventLog, droppedBytes: number): Promise<RecoveryResult> => {
  if (droppedBytes > 0) await log.append({ type: 'log/repaired', droppedBytes });
  const expiredApprovals: RequestId[] = [];
  for (const [requestId, callId] of findPendingApprovals(log.events)) {
    await log.append({ type: 'approval/resolved', requestId, callId, decision: 'expired', scope: 'once', by: 'kernel:resume' });
    expiredApprovals.push(requestId);
  }
  for (const [requestId, callId] of findPendingUserInputs(log.events)) {
    await log.append({
      type: 'user-input/resolved', requestId, callId, outcome: 'cancelled', reason: 'resumed', by: 'kernel:resume',
    });
  }
  const interruptedCalls: CallId[] = [];
  const turnId = findOpenTurn(log.events);
  if (turnId !== undefined) {
    for (const open of findOpenCalls(log.events, turnId)) {
      const message = open.started ? 'daemon stopped; the call may have partially executed' : 'daemon stopped; the call was not executed';
      await log.append({ type: 'tool/result', callId: open.callId, result: { status: 'error', code: 'interrupted', message } });
      interruptedCalls.push(open.callId);
    }
    await log.append({ type: 'turn/completed', turnId, outcome: { status: 'interrupted', reason: 'crash' } });
  }
  await log.append({ type: 'session/resumed', interruptedCalls, expiredApprovals });
  return { requeued: findUnconsumedInputs(log.events), interruptedCalls, expiredApprovals };
};
