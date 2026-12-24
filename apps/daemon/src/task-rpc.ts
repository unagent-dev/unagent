import { asSessionId } from '@unagent/contracts';
import type { Kernel, Principal, Session } from '@unagent/kernel';
import { RpcError, readSessionId, readString } from '@unagent/protocol';

const resolveTarget = (kernel: Kernel, principal: Principal, params: Record<string, unknown>): Session => {
  const root = kernel.bus.read(principal, readSessionId(params));
  const agentId = params.agentId === undefined ? root.id : asSessionId(readString(params, 'agentId'));
  if (agentId === root.id) return root;
  if (!kernel.sessions.tree.isUnder(agentId, root.id)) {
    throw new RpcError('invalid_params', `no session ${agentId} below session ${root.id}`);
  }
  const target = kernel.sessions.tree.session(agentId);
  if (target === undefined) throw new RpcError('invalid_params', `no open agent ${agentId}`);
  return target;
};

export const listProcessTasks = (kernel: Kernel, principal: Principal, params: Record<string, unknown>) => {
  const target = resolveTarget(kernel, principal, params);
  return { tasks: target.processTasks() };
};

export const outputProcessTask = (kernel: Kernel, principal: Principal, params: Record<string, unknown>) => {
  const target = resolveTarget(kernel, principal, params);
  const id = readString(params, 'id');
  const output = target.readProcessTaskOutput?.(id) ?? { output: target.peekProcessTask(id), logPath: null };
  return { output: output.output, ...(output.logPath === null ? {} : { logPath: output.logPath }) };
};

export const killProcessTask = (kernel: Kernel, principal: Principal, params: Record<string, unknown>) => {
  const target = resolveTarget(kernel, principal, params);
  target.killProcessTask(readString(params, 'id'));
  return { killed: true };
};

export const killBackgroundTask = async (kernel: Kernel, principal: Principal, params: Record<string, unknown>) => {
  const root = kernel.bus.read(principal, readSessionId(params));
  const id = readString(params, 'id');
  await kernel.sessions.tree.killBackgroundTask(
    root.id,
    id,
    typeof params.reason === 'string' ? params.reason : undefined,
  );
  return { killed: true };
};
