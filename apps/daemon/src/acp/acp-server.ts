import {
  AgentApp,
  RequestError,
  type AgentContext,
  type SessionConfigOption,
  type SessionUpdate as AcpSessionUpdate,
} from '@agentclientprotocol/sdk';
import { isAbsolute } from 'node:path';
import type { PendingUserInput, TurnOutcome } from '@unagent/contracts';
import type { SessionUpdate as KernelSessionUpdate } from '@unagent/kernel';
import { createAcpTitleStore, type AcpTitleStore } from './acp-titles.ts';
import {
  applyInitialConfig,
  configOptionsFromInfo,
} from './acp-config.ts';
import { registerSessionHandlers } from './acp-session-handlers.ts';
import {
  askElicitationRequest,
  decisionFromElicitation,
  elicitationSupported,
} from './acp-user-input.ts';
export { effortConfigOption, modelConfigOption } from './acp-config.ts';
import { AcpProjector, type ApprovalRequestedEvent } from './acp-projector.ts';
import type { AcpBackend } from './acp-backend.ts';
import {
  approvalOptions,
  decisionFromOptionId,
  promptFromAcpBlocks,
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

export interface AcpSessionState {
  id: string;
  cwd: string;
  currentModel?: string;
  configOptions: SessionConfigOption[];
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

export const createAcpApp = (backend: AcpBackend, options: AcpAppOptions) => {
  const titleStore = options.titleStore ?? createAcpTitleStore();
  const sessions = new Map<string, AcpSessionState>();
  let client: AgentContext | undefined;
  let clientCapabilities: unknown;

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

  const handleUserInput = async (state: AcpSessionState, event: PendingUserInput): Promise<void> => {
    const cancel = async (reason: 'user' | 'unavailable' | 'interrupted' = 'unavailable'): Promise<void> => {
      try {
        await backend.answerUserInput?.(state.id, event.requestId, { outcome: 'cancelled', reason });
      } catch {
        // The kernel may already have interrupted or recovered this request.
      }
    };
    if (client === undefined || backend.answerUserInput === undefined) {
      await cancel('unavailable');
      return;
    }

    if (elicitationSupported(clientCapabilities)) {
      try {
        const response = await client.request(
          'elicitation/create',
          askElicitationRequest(state.id, event),
        );
        await backend.answerUserInput(
          state.id,
          event.requestId,
          decisionFromElicitation(event, response as Parameters<typeof decisionFromElicitation>[1]),
        );
      } catch {
        await cancel('unavailable');
      }
      return;
    }

    // Stable v1 clients without elicitation still get a selectable permission card.
    try {
      const response = await client.request('session/request_permission', {
        sessionId: state.id,
        toolCall: {
          toolCallId: event.callId,
          title: event.header ?? event.question,
          name: 'ask_human',
          kind: 'other',
          status: 'pending',
          rawInput: event,
        },
        options: event.options.map((option, index) => ({
          optionId: `choice_${index}`,
          name: option.label,
          kind: 'allow_once' as const,
        })),
      }) as { outcome: { outcome: string; optionId: string } };
      if (response.outcome.outcome !== 'selected') {
        await cancel('user');
        return;
      }
      const index = Number(response.outcome.optionId.replace(/^choice_/, ''));
      const option = event.options[index];
      if (option === undefined) {
        await cancel('user');
        return;
      }
      await backend.answerUserInput(state.id, event.requestId, {
        outcome: 'answered',
        answer: { text: option.label, selectedIndex: index, custom: false },
      });
    } catch {
      await cancel('unavailable');
    }
  };

  const attachSession = (
    id: string,
    cwd: string,
    contextLimit?: number,
    configOptions: SessionConfigOption[] = [],
  ): AcpSessionState => {
    const previous = sessions.get(id);
    if (previous !== undefined) {
      previous.unsubscribe();
      previous.unsubscribeAgents();
    }
    const state: AcpSessionState = {
      id,
      cwd,
      configOptions,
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
      requestUserInput: (event) => handleUserInput(state, event),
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

  registerSessionHandlers(app, {
    backend,
    titleStore,
    sessions,
    getClient: () => client,
    setClientCapabilities: (capabilities) => { clientCapabilities = capabilities; },
    notify,
    attachSession,
    requireAbsoluteCwd,
    requireSession,
    agentInfo: options.agentInfo,
    configOptionsFromInfo,
    applyInitialConfig: (state, raw) => applyInitialConfig(backend, state, raw),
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

