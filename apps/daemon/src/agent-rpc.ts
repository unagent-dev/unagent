import { asSessionId } from '@unagent/contracts';
import type { Kernel, Principal } from '@unagent/kernel';
import { RpcError, readSessionId, readString } from '@unagent/protocol';

export const agentHistory = (kernel: Kernel, principal: Principal, params: Record<string, unknown>) => {
  const root = kernel.bus.read(principal, readSessionId(params));
  const agentId = asSessionId(readString(params, 'agentId'));
  const { tree } = kernel.sessions;
  const agent = tree.isUnder(agentId, root.id) ? tree.session(agentId) : undefined;
  if (agent === undefined) throw new RpcError('invalid_params', `no open agent ${agentId} below session ${root.id}`);
  return { events: [...agent.log.events] };
};

export const agentSend = async (kernel: Kernel, principal: Principal, params: Record<string, unknown>) => {
  const rootId = readSessionId(params);
  const agentId = asSessionId(readString(params, 'agentId'));
  const text = readString(params, 'text');
  const inputId = await kernel.bus.submitToAgent(principal, rootId, agentId, text);
  return { inputId };
};
