import { asCallId } from '@unagent/contracts';
import type { Kernel, Principal } from '@unagent/kernel';
import { RpcError, readSessionId, readString } from '@unagent/protocol';

export const sessionTool = (kernel: Kernel, principal: Principal, params: Record<string, unknown>) => {
  const session = kernel.bus.read(principal, readSessionId(params));
  const callId = asCallId(readString(params, 'callId'));
  const events = session.log.events;
  const requested = events.find((event) => event.type === 'tool/requested' && event.callId === callId);
  if (requested === undefined) {
    throw new RpcError('invalid_params', `no tool call ${callId} in session ${session.id}`);
  }
  const result = [...events]
    .reverse()
    .find((event) => event.type === 'tool/result' && event.callId === callId) ?? null;
  return { requested, result };
};
