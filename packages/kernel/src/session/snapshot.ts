import { addUsage, assistantNarration, emptyUsage, projectTeam, userContentToText, type ImageAttachment, type InputId, type JsonValue, type PendingTaskNotification, type PendingUserInput, type ProcessTaskInfo, type RequestId, type SessionEvent, type SessionSnapshot, type SessionView, type ToolResult, type TranscriptItem, type UsageTotals } from '@unagent/contracts';

const BRIEF = 200;

const brief = (value: JsonValue): string => {
  const text = (typeof value === 'string' ? value : JSON.stringify(value)).replace(/\s+/g, ' ').trim();
  return text.length > BRIEF ? `${text.slice(0, BRIEF - 1)}…` : text;
};

const resultSummary = (result: ToolResult): string => (result.status === 'ok' ? brief(result.output) : `${result.code}: ${brief(result.message)}`);

interface Fold {
  transcript: TranscriptItem[];
  tools: Map<string, Extract<TranscriptItem, { kind: 'tool' }>>;
  approvals: Map<RequestId, SessionSnapshot['pendingApprovals'][number]>;
  userInputs: Map<RequestId, PendingUserInput>;
  notices: Map<InputId, PendingTaskNotification>;
  tasks: Map<string, NonNullable<SessionSnapshot['backgroundTasks']>[number]>;
  usage: UsageTotals;
}

type Folder = (fold: Fold, event: SessionEvent) => void;

const deliverNotifications: Folder = (fold, event) => {
  if (event.type !== 'turn/started' && event.type !== 'turn/steered') return;
  for (const inputId of event.inputIds) {
    const notice = fold.notices.get(inputId);
    if (notice === undefined) continue;
    fold.transcript.push({ kind: 'notification', text: notice.text, notification: notice.notification });
    fold.notices.delete(inputId);
  }
};

const FOLDERS: Partial<Record<SessionEvent['type'], Folder>> = {
  'input/accepted': (fold, event) => {
    if (event.type === 'input/accepted') {
      if (event.intent === 'notification') {
        const { inputId, text, notification } = event;
        fold.notices.set(inputId, { inputId, text, notification });
        return;
      }
      const attachments = event.attachments as readonly ImageAttachment[] | undefined;
      const text =
        attachments === undefined || attachments.length === 0
          ? event.text
          : userContentToText([
              ...(event.text === '' ? [] : [{ type: 'text' as const, text: event.text }]),
              ...attachments.map((attachment) => ({ type: 'image' as const, mediaType: attachment.mediaType, locator: attachment.locator, sha256: attachment.sha256 })),
            ]);
      fold.transcript.push({ kind: 'user', text });
    }
  },
  'turn/started': deliverNotifications,
  'turn/steered': deliverNotifications,
  'background/task': (fold, event) => {
    if (event.type !== 'background/task') return;
    fold.tasks.set(event.taskId, {
      id: event.taskId,
      name: event.agentName,
      parentSessionId: event.sessionId,
      childSessionId: event.childSessionId,
      status: event.status,
      startedAt: event.startedAt,
      finishedAt: event.finishedAt,
      hasResult: event.result !== undefined || event.error !== undefined,
    });
  },
  'model/message': (fold, event) => {
    if (event.type !== 'model/message') return;
    // Tool-call-only messages often explain the next batch in reasoning; use it as the
    // transcript narration when there is no assistant body. Text still takes priority.
    const hasBody = event.message.text.trim() !== '';
    const text = assistantNarration(event.message);
    if (text.trim() !== '') {
      fold.transcript.push({ kind: 'assistant', text, partial: event.partial, source: hasBody ? 'text' : 'reasoning' });
    }
  },
  'tool/requested': (fold, event) => {
    if (event.type !== 'tool/requested') return;
    const item = { kind: 'tool', callId: event.callId, name: event.name, status: 'pending', summary: brief(event.args) } as const;
    const copy = { ...item };
    fold.tools.set(event.callId, copy);
    fold.transcript.push(copy);
  },
  'tool/result': (fold, event) => {
    if (event.type !== 'tool/result') return;
    const item = fold.tools.get(event.callId);
    if (item === undefined) return;
    item.status = event.result.status;
    item.summary = resultSummary(event.result);
  },
  'approval/requested': (fold, event) => {
    if (event.type === 'approval/requested') fold.approvals.set(event.requestId, { requestId: event.requestId, name: event.name, args: event.args });
  },
  'approval/resolved': (fold, event) => {
    if (event.type === 'approval/resolved') fold.approvals.delete(event.requestId);
  },
  'user-input/requested': (fold, event) => {
    if (event.type !== 'user-input/requested') return;
    const input: PendingUserInput = {
      requestId: event.requestId,
      callId: event.callId,
      question: event.question,
      options: event.options,
      allowSupplement: event.allowSupplement,
      ...(event.header === undefined ? {} : { header: event.header }),
    };
    fold.userInputs.set(event.requestId, input);
  },
  'user-input/resolved': (fold, event) => {
    if (event.type === 'user-input/resolved') fold.userInputs.delete(event.requestId);
  },
  'model/usage': (fold, event) => {
    if (event.type === 'model/usage') fold.usage = addUsage(fold.usage, event.usage, event.timing);
  },
  'turn/completed': (fold, event) => {
    if (event.type !== 'turn/completed' || event.outcome.status === 'completed') return;
    const detail = event.outcome.status === 'failed' ? event.outcome.error : event.outcome.reason;
    fold.transcript.push({ kind: 'turn', outcome: event.outcome.status, detail });
  },
};

/** Client view folded from the log. Same input, same output: online and replayed views match. */
export const projectSnapshot = (
  events: readonly SessionEvent[],
  state: SessionView,
  processTasks: readonly ProcessTaskInfo[] = [],
): SessionSnapshot => {
  const fold: Fold = { transcript: [], tools: new Map(), approvals: new Map(), userInputs: new Map(), notices: new Map(), tasks: new Map(), usage: emptyUsage() };
  for (const event of events) FOLDERS[event.type]?.(fold, event);
  const team = projectTeam(events);
  return {
    lastSeq: events.at(-1)?.seq ?? 0, state, transcript: fold.transcript, pendingApprovals: [...fold.approvals.values()], pendingUserInputs: [...fold.userInputs.values()], usage: fold.usage,
    ...(fold.notices.size === 0 ? {} : { pendingNotifications: [...fold.notices.values()] }),
    ...(fold.tasks.size === 0 ? {} : { backgroundTasks: [...fold.tasks.values()].sort((a, b) => a.startedAt - b.startedAt) }),
    ...(processTasks.length === 0 ? {} : { processTasks: [...processTasks] }),
    ...(team.tasks.size + team.channels.size === 0 ? {} : { team: { tasks: [...team.tasks.values()], channels: [...team.channels.values()] } }),
  };
};
