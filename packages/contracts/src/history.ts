import type { SessionEvent } from './events.ts';
import type { InputId } from './ids.ts';
import type { ChatMessage, ToolResult } from './messages.ts';
import type { ModelRequest } from './model.ts';

/**
 * Rough size check (4 chars per token); the guard only needs the order of
 * magnitude. Shared by the kernel guard and compaction progress reporting.
 */
export const estimateRequestTokens = (request: Pick<ModelRequest, 'system' | 'messages' | 'tools'>): number =>
  Math.ceil(JSON.stringify(request).length / 4);

/**
 * Renders one logged tool result the way model history carries it.
 */
export const renderToolResult = (result: ToolResult): string => {
  if (result.status === 'error') return `[error:${result.code}] ${result.message}`;
  const body = typeof result.output === 'string' ? result.output : JSON.stringify(result.output);
  if (result.truncated === undefined) return body;
  return `${body}\n[output truncated: ${result.truncated.totalChars} chars total, stored as ${result.truncated.locator}]`;
};

/**
 * Projection-only framing for steer messages. It is never written to the log;
 * it anchors the model to the original task so a mid-turn correction is not
 * mistaken for a new primary task (Codex issue #29582).
 */
export const STEER_ENVELOPE_PREFIX =
  '（运行中补充/修正：请在继续完成原任务的前提下采纳以下内容，不要把它当成取代原任务的新主任务。）\n';

/** Projection-only framing for structured-output validation repairs; never written to the log. */
export const OUTPUT_REPAIR_ENVELOPE_PREFIX =
  '（结构化输出校验未通过：请对照下面的错误修正，并只输出符合给定 JSON Schema 的 JSON，不要输出解释、Markdown 或代码围栏。）\n';

export interface DeriveMessagesOptions {
  /** Wrap `turn/steered` inputs with the anchoring prefix. Defaults to true. */
  steerEnvelope?: boolean;
}

/**
 * Full history from the log: every user input, assistant message (with
 * reasoning) and tool result, in log order. Context plugins reuse this and
 * project compaction events / trimming on top.
 */
export const deriveMessages = (
  events: readonly SessionEvent[],
  options: DeriveMessagesOptions = {},
): ChatMessage[] => {
  const steerEnvelope = options.steerEnvelope !== false;
  const inputs = new Map<InputId, string>();
  const messages: ChatMessage[] = [];
  // Calls a run_script made stay in the log but out of history; only the script's own result is model-visible.
  const scriptCalls = new Set(events.flatMap((event) => (event.type === 'tool/requested' && event.parent !== undefined ? [event.callId] : [])));
  const pushInputs = (ids: readonly InputId[], envelope: boolean): void => {
    for (const id of ids) {
      const text = inputs.get(id) ?? '';
      messages.push({ role: 'user', content: envelope && steerEnvelope ? `${STEER_ENVELOPE_PREFIX}${text}` : text });
    }
  };
  for (const event of events) {
    if (event.type === 'tool/result' && scriptCalls.has(event.callId)) continue;
    switch (event.type) {
      case 'input/accepted':
        inputs.set(event.inputId, event.text);
        break;
      case 'turn/started':
        pushInputs(event.inputIds, false);
        break;
      case 'turn/steered':
        pushInputs(event.inputIds, true);
        break;
      case 'output/repair':
        messages.push({
          role: 'user',
          content: `${OUTPUT_REPAIR_ENVELOPE_PREFIX}第 ${event.attempt} 次校验错误：\n${event.errors.join('\n')}`,
        });
        break;
      case 'model/message':
        messages.push({
          role: 'assistant',
          content: event.message.text,
          toolCalls: event.message.toolCalls,
          ...(event.message.reasoning === undefined ? {} : { reasoning: event.message.reasoning }),
          ...(event.message.raw === undefined ? {} : { raw: event.message.raw }),
        });
        break;
      case 'tool/result':
        messages.push({ role: 'tool', callId: event.callId, content: renderToolResult(event.result) });
        break;
      default:
        // Other events are not model-visible.
        break;
    }
  }
  return messages;
};
