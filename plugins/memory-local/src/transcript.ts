import { renderTaskNotification, type InputId, type SessionEvent } from '@unagent/contracts';
import { truncateChars } from './text-utils.ts';

const compactJson = (value: unknown, max = 500): string => {
  let text: string;
  try { text = JSON.stringify(value) ?? 'null'; } catch { text = String(value); }
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

export interface TranscriptOptions { maxChars: number; redact?: (text: string) => string }

const inputLines = (
  event: Extract<SessionEvent, { type: 'input/accepted' | 'turn/started' | 'turn/steered' }>,
  pending: Map<InputId, string>,
): string[] => {
  if (event.type === 'input/accepted') {
    const notice = renderTaskNotification(event);
    if (notice === null) return [`User: ${event.text}`];
    pending.set(event.inputId, notice);
    return [];
  }
  return event.inputIds.flatMap((id) => {
    const notice = pending.get(id);
    pending.delete(id);
    return notice === undefined ? [] : [notice];
  });
};

export const buildTranscript = (events: readonly SessionEvent[], options: TranscriptOptions): string => {
  const toolNames = new Map<string, string>();
  const pendingNotices = new Map<InputId, string>();
  const lines: string[] = [];
  for (const event of events) {
    switch (event.type) {
      case 'session/created':
        lines.push(`[session cwd=${event.cwd}]`);
        break;
      case 'input/accepted':
      case 'turn/started':
      case 'turn/steered':
        lines.push(...inputLines(event, pendingNotices));
        break;
      case 'model/message':
        if (!event.partial && event.message.text.trim() !== '') lines.push(`Assistant: ${event.message.text}`);
        for (const call of event.message.toolCalls) toolNames.set(call.id, call.name);
        break;
      case 'tool/requested':
        toolNames.set(event.callId, event.name);
        lines.push(`Tool requested: ${event.name} ${compactJson(event.args, 300)}`);
        break;
      case 'tool/result': {
        const name = toolNames.get(event.callId) ?? 'tool';
        if (event.result.status === 'error') lines.push(`Tool error: ${name} [${event.result.code}] ${event.result.message}`);
        else lines.push(`Tool ok: ${name} ${compactJson(event.result.output, 800)}`);
        break;
      }
      default:
        break;
    }
  }
  const text = lines.join('\n\n');
  const processed = options.redact ? options.redact(text) : text;
  return truncateChars(processed, options.maxChars);
};

export const cwdFromEvents = (events: readonly SessionEvent[]): string | undefined => {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type === 'session/created') return event.cwd;
  }
  return undefined;
};
