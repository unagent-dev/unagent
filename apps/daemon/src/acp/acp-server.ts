import { AgentApp, RequestError, type AgentContext, type SessionUpdate as AcpSessionUpdate } from '@agentclientprotocol/sdk';
import { isAbsolute } from 'node:path';
import type { TurnOutcome } from '@unagent/contracts';
import type { SessionUpdate as KernelSessionUpdate } from '@unagent/kernel';
import { createAcpTitleStore, type AcpTitleStore } from './acp-titles.ts';
import { AcpProjector, type ApprovalRequestedEvent } from './acp-projector.ts';
import type { AcpBackend } from './acp-backend.ts';
import {
  approvalFromAcp,
  approvalOptions,
  decisionFromOptionId,
  mcpServersFromAcp,
  normalizeTitle,
  promptFromAcpBlocks,
  readApprovalMeta,
  sessionInfoUpdate,
  toolKindForName,
  toolTitle,
} from './acp-mapper.ts';

export interface AcpAgentInfo {
  name: string;
  version?: string;
}

interface PromptWaiter {
  resolve: (outcome: TurnOutcome) => void;
}

interface TurnRecord {
  inputIds: Set<string>;
  outcome?: TurnOutcome;
}

interface AcpSessionState {
  id: string;
  cwd: string;
  projector: AcpProjector;
  unsubscribe: () => void;
  unsubscribeAgents: () => void;
  inputWaiters: Map<string, PromptWaiter>;
  turnWaiters: Map<string, PromptWaiter>;
  turns: Map<string, TurnRecord>;
}

export interface AcpAppOptions {
  agentInfo: AcpAgentInfo;
  titleStore?: AcpTitleStore;
}

const requireAbsoluteCwd = (cwd: unknown): string => {
  if (typeof cwd !== 'string' || cwd === '' || !isAbsolute(cwd)) {
    throw RequestError.invalidParams(undefined, '"cwd" must be an absolute path');
  }
  return cwd;
};

const hostFromSessionParams = (params: unknown) => {
  const raw = params as { mcpServers?: unknown; _meta?: unknown; approval?: unknown };
  return {
    mcpServers: mcpServersFromAcp(raw.mcpServers),
    ...(approvalFromAcp(raw.approval) ?? readApprovalMeta(raw._meta) ?? {}),
  };
};

export const createAcpApp = (backend: AcpBackend, options: AcpAppOptions) => {
  const titleStore = options.titleStore ?? createAcpTitleStore();
  const sessions = new Map<string, AcpSessionState>();
  let client: AgentContext | undefined;

  const app = new AgentApp({ name: options.agentInfo.name });
  app.onConnect((connection) => {
    client = connection.client;
  });

  const notify = (state: AcpSessionState, update: AcpSessionUpdate): void => {
    void client?.notify('session/update', { sessionId: state.id, update });
  };

  const requireSession = (sessionId: unknown): AcpSessionState => {
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw RequestError.invalidParams(undefined, '"sessionId" must be a non-empty string');
    }
    const state = sessions.get(sessionId);
    if (state === undefined) throw RequestError.sessionNotFound(sessionId);
    return state;
  };

  const handleApproval = async (state: AcpSessionState, event: ApprovalRequestedEvent): Promise<void> => {
    const fallback = async (): Promise<void> => {
      try {
        await backend.approve(event.sessionId, event.requestId, 'deny', 'once');
      } catch {
        // The kernel may already have interrupted/expired this request.
      }
    };
    if (client === undefined) {
      await fallback();
      return;
    }
    try {
      const response = await client.request('session/request_permission', {
        sessionId: state.id,
        toolCall: {
          toolCallId: event.callId,
          title: toolTitle(event.name, event.args),
          name: event.name,
          kind: toolKindForName(event.name),
          status: 'pending',
          rawInput: event.args,
        },
        options: approvalOptions(),
      });
      const outcome = response.outcome;
      if (outcome.outcome === 'cancelled') {
        await backend.approve(event.sessionId, event.requestId, 'deny', 'once');
        return;
      }
      const decision = decisionFromOptionId(outcome.optionId);
      if (decision === undefined) {
        await backend.approve(event.sessionId, event.requestId, 'deny', 'once');
        return;
      }
      await backend.approve(event.sessionId, event.requestId, decision.decision, decision.scope);
    } catch {
      await fallback();
    }
  };

  const attachSession = (id: string, cwd: string, contextLimit?: number): AcpSessionState => {
    const state: AcpSessionState = {
      id,
      cwd,
      projector: undefined as unknown as AcpProjector,
      unsubscribe: () => undefined,
      unsubscribeAgents: () => undefined,
      inputWaiters: new Map(),
      turnWaiters: new Map(),
      turns: new Map(),
    };
    state.projector = new AcpProjector(id, {
      notify: (update) => notify(state, update),
      requestApproval: (event) => handleApproval(state, event),
      onTurnStarted: (turnId, inputIds) => {
        const record: TurnRecord = { inputIds: new Set(inputIds) };
        state.turns.set(turnId, record);
        for (const inputId of inputIds) {
          const waiter = state.inputWaiters.get(inputId);
          if (waiter !== undefined) {
            state.inputWaiters.delete(inputId);
            state.turnWaiters.set(turnId, waiter);
          }
        }
      },
      onTurnCompleted: (turnId, outcome) => {
        const record = state.turns.get(turnId);
        if (record !== undefined) record.outcome = outcome;
        const waiter = state.turnWaiters.get(turnId);
        if (waiter !== undefined) {
          state.turnWaiters.delete(turnId);
          waiter.resolve(outcome);
        }
      },
    }, contextLimit);
    state.unsubscribe = backend.subscribe(id, (update: KernelSessionUpdate) => state.projector.enqueue(update));
    state.unsubscribeAgents = backend.subscribeAgentEvents(id, ({ childId, event }) => {
      state.projector.enqueueAgentEvent(childId, event);
    });
    sessions.set(id, state);
    return state;
  };

  const findTurnIdByInput = (state: AcpSessionState, inputId: string): string | undefined => {
    for (const [turnId, record] of state.turns) {
      if (record.inputIds.has(inputId)) return turnId;
    }
    return undefined;
  };

  app.onRequest('initialize', async (context) => {
    // Some clients (notably T3 Code) send the ACP v2 version number during
    // negotiation while retaining the v1 initialize request fields. Accept
    // that hybrid handshake and answer with the stable v1 response shape; the
    // client then detects agentInfo and uses v1 session methods.
    if (context.params.protocolVersion !== 1 && context.params.protocolVersion !== 2) {
      throw RequestError.unsupportedProtocolVersion(context.params.protocolVersion, [1, 2]);
    }
    return {
      protocolVersion: 1,
      agentInfo: { name: options.agentInfo.name, version: options.agentInfo.version ?? 'dev' },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true },
        mcpCapabilities: { http: true },
        sessionCapabilities: {
          list: {},
          title: {},
        },
      },
    };
  });

  app.onRequest('session/new', async (context) => {
    const cwd = requireAbsoluteCwd(context.params.cwd);
    const info = await backend.createSession(cwd, hostFromSessionParams(context.params as unknown));
    attachSession(info.sessionId, cwd, info.contextLimit);
    return { sessionId: info.sessionId };
  });

  app.onRequest('session/load', async (context) => {
    const cwd = requireAbsoluteCwd(context.params.cwd);
    if (!Array.isArray(context.params.mcpServers)) {
      throw RequestError.invalidParams(undefined, '"mcpServers" must be an array');
    }
    const summary = (await backend.listSessions()).find((item) => item.id === context.params.sessionId);
    if (summary === undefined) throw RequestError.sessionNotFound(context.params.sessionId);
    if (summary.cwd !== cwd) {
      throw RequestError.invalidParams(undefined, '"cwd" does not match the stored session directory');
    }
    const info = await backend.resumeSession(
      context.params.sessionId,
      cwd,
      hostFromSessionParams(context.params as unknown),
    );
    const state = attachSession(info.sessionId, cwd, info.contextLimit);
    await state.projector.replay(info.events);
    return { _meta: { sessionId: info.sessionId } };
  });

  app.onRequest('session/list', async (context) => {
    const cwd = context.params.cwd === undefined || context.params.cwd === null ? undefined : context.params.cwd;
    const summaries = await backend.listSessions(cwd);
    const titles = await titleStore.getMany(summaries.map((summary) => summary.id));
    const sessions = summaries
      .filter((summary) => typeof summary.cwd === 'string' && isAbsolute(summary.cwd))
      .map((summary) => ({
        sessionId: summary.id,
        cwd: summary.cwd as string,
        title: titles.get(summary.id) ?? summary.preview ?? null,
        updatedAt: new Date(summary.updatedAt).toISOString(),
      }));
    return { sessions };
  });

  app.onRequest('session/set_title', async (context) => {
    const sessionId = context.params.sessionId;
    const state = requireSession(sessionId);
    const title = normalizeTitle(context.params.title);
    if (!(await backend.sessionExists(sessionId))) throw RequestError.sessionNotFound(sessionId);
    await titleStore.set(sessionId, title);
    void client?.notify('session/update', {
      sessionId: state.id,
      update: sessionInfoUpdate(state.id, title),
    });
    return { title };
  });

  app.onRequest('session/delete', async () => {
    throw RequestError.methodNotFound('session/delete is not supported: unAgent has no safe session-store deletion API');
  });

  app.onRequest('session/prompt', async (context) => {
    const state = requireSession(context.params.sessionId);
    const input = promptFromAcpBlocks(context.params.prompt);
    const outcome = await new Promise<TurnOutcome>((resolve) => {
      const waiter: PromptWaiter = { resolve };
      void backend.submit(state.id, input.text, input.images).then((inputId) => {
        const turnId = findTurnIdByInput(state, inputId);
        if (turnId === undefined) {
          state.inputWaiters.set(inputId, waiter);
          return;
        }
        const record = state.turns.get(turnId);
        if (record?.outcome !== undefined) resolve(record.outcome);
        else state.turnWaiters.set(turnId, waiter);
      }).catch((error: unknown) => {
        resolve({
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });
    if (outcome.status === 'interrupted') return { stopReason: 'cancelled' };
    if (outcome.status === 'failed') {
      throw RequestError.internalError(undefined, outcome.error);
    }
    return { stopReason: 'end_turn' };
  });

  app.onNotification('session/cancel', async (context) => {
    const sessionId = context.params.sessionId;
    const state = sessions.get(sessionId);
    if (state === undefined) return;
    try {
      await backend.interrupt(state.id);
    } catch (error) {
      console.error('unagent-acp: interrupt failed:', error instanceof Error ? error.message : String(error));
    }
  });

  return app;
};

