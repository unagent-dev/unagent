import type { PendingUserInput, SessionEvent, ToolResult, TurnOutcome } from '@unagent/contracts';
import type { SessionUpdate } from '@unagent/kernel';
import type { SessionUpdate as AcpSessionUpdate } from '@agentclientprotocol/sdk';
import {
  toolKindForName,
  toolResultContent,
  toolStatusFromResult,
  toolTitle,
  usageUpdate,
} from './acp-mapper.ts';

export interface ApprovalRequestedEvent {
  sessionId: string;
  requestId: string;
  callId: string;
  name: string;
  args: unknown;
}

export interface AcpProjectorHandlers {
  notify(update: AcpSessionUpdate): Promise<void> | void;
  requestApproval(event: ApprovalRequestedEvent): Promise<void>;
  requestUserInput(event: PendingUserInput): Promise<void>;
  onTurnStarted(turnId: string, inputIds: readonly string[]): void;
  onTurnCompleted(turnId: string, outcome: TurnOutcome): void;
}

interface ReplayState {
  latestUsage?: { input: number; output: number };
  pendingInputs: Map<string, PendingUserInput>;
}

const updateReplayState = (event: SessionEvent, state: ReplayState): void => {
  if (event.type === 'model/usage') state.latestUsage = event.usage;
  if (event.type === 'user-input/requested') state.pendingInputs.set(event.requestId, event);
  if (event.type === 'user-input/resolved') state.pendingInputs.delete(event.requestId);
};

export class AcpProjector {
  private chain: Promise<void> = Promise.resolve();
  private readonly textDelivered = new Set<string>();

  private readonly sessionId: string;
  private readonly handlers: AcpProjectorHandlers;
  private contextLimit?: number;

  constructor(sessionId: string, handlers: AcpProjectorHandlers, contextLimit?: number) {
    this.sessionId = sessionId;
    this.handlers = handlers;
    this.contextLimit = contextLimit;
  }

  enqueue(update: SessionUpdate): void {
    this.chain = this.chain
      .then(() => this.process(update))
      .catch((error: unknown) => {
        console.error('unagent-acp: event projection failed:', error instanceof Error ? error.message : String(error));
      });
  }

  enqueueAgentEvent(childSessionId: string, event: SessionEvent): void {
    this.chain = this.chain
      .then(() => this.handleEvent(event, childSessionId))
      .catch((error: unknown) => {
        console.error('unagent-acp: agent event projection failed:', error instanceof Error ? error.message : String(error));
      });
  }

  async drain(): Promise<void> {
    await this.chain;
  }

  async replay(events: readonly SessionEvent[]): Promise<void> {
    const state: ReplayState = { pendingInputs: new Map() };
    for (const event of events) {
      if (event.type === 'model/changed') this.contextLimit = event.contextWindow;
      updateReplayState(event, state);
      if (event.type === 'input/accepted' && event.intent !== 'notification') {
        await this.handlers.notify({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: event.text === '' ? '[image attachment]' : event.text },
          messageId: event.inputId,
        });
      } else if (event.type === 'model/message' && !event.partial && event.message.text !== '') {
        await this.handlers.notify({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: event.message.text },
          messageId: event.turnId + ':' + event.step + ':assistant',
        });
      } else if (event.type === 'tool/requested') {
        await this.sendToolCall(event.callId, event.name, event.args);
      } else if (event.type === 'tool/result') {
        await this.sendToolResult(event.callId, event.result);
      }
    }
    await this.drain();
    if (state.latestUsage !== undefined) {
      await this.handlers.notify(usageUpdate(state.latestUsage, this.contextLimit));
    }
    for (const request of state.pendingInputs.values()) {
      await this.handlers.requestUserInput(request);
    }
  }

  private async process(update: SessionUpdate): Promise<void> {
    if (update.kind === 'delta') {
      this.textDelivered.add(update.turnId);
      await this.handlers.notify({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: update.text },
        messageId: update.turnId + ':assistant',
      });
      return;
    }
    if (update.kind === 'reasoning') {
      await this.handlers.notify({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: update.text },
        messageId: update.turnId + ':thought',
      });
      return;
    }
    if (update.kind !== 'event') return;

    await this.handleEvent(update.event, this.sessionId);
  }

  private async handleEvent(event: SessionEvent, ownerSessionId: string): Promise<void> {
    switch (event.type) {
      case 'turn/started':
        this.handlers.onTurnStarted(event.turnId, event.inputIds);
        break;
      case 'turn/completed':
        this.handlers.onTurnCompleted(event.turnId, event.outcome);
        break;
      case 'model/changed':
        this.contextLimit = event.contextWindow;
        break;
      case 'model/usage':
        await this.handlers.notify(usageUpdate(event.usage, this.contextLimit));
        break;
      case 'model/message':
        if (!event.partial && event.message.text !== '' && !this.textDelivered.has(event.turnId)) {
          await this.handlers.notify({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: event.message.text },
            messageId: event.turnId + ':' + event.step + ':assistant',
          });
        }
        break;
      case 'tool/requested':
        await this.sendToolCall(event.callId, event.name, event.args);
        break;
      case 'tool/started':
        await this.handlers.notify({
          sessionUpdate: 'tool_call_update',
          toolCallId: event.callId,
          status: 'in_progress',
        });
        break;
      case 'tool/result':
        await this.sendToolResult(event.callId, event.result);
        break;
      case 'approval/requested':
        await this.handlers.requestApproval({
          sessionId: ownerSessionId,
          requestId: event.requestId,
          callId: event.callId,
          name: event.name,
          args: event.args,
        });
        break;
      case 'user-input/requested':
        await this.handlers.requestUserInput({ ...event });
        break;
      default:
        break;
    }
  }

  private async sendToolCall(callId: string, name: string, args: unknown): Promise<void> {
    await this.handlers.notify({
      sessionUpdate: 'tool_call',
      toolCallId: callId,
      title: toolTitle(name, args),
      name,
      kind: toolKindForName(name),
      status: 'pending',
      rawInput: args,
    });
  }

  private async sendToolResult(callId: string, result: ToolResult): Promise<void> {
    await this.handlers.notify({
      sessionUpdate: 'tool_call_update',
      toolCallId: callId,
      status: toolStatusFromResult(result),
      content: toolResultContent(result),
      rawOutput: result,
    });
  }
}
