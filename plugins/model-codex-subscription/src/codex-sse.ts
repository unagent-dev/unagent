import { asModelNetwork, isTransientCode, ModelRequestError, type JsonValue, type ModelEvent } from '@unagent/contracts';

export interface CodexToolCallState {
  /** The `call_id` sent back as `function_call_output` and used by the kernel. */
  id: string;
  /** The Responses item id (`fc_...`) used by argument-delta events. */
  itemId: string;
  name: string;
  arguments: string;
  emitted: boolean;
}

export interface CodexStreamState {
  tools: Map<string, CodexToolCallState>;
  toolOrder: string[];
  finish: 'stop' | 'tool_use' | 'length';
  usage?: { input: number; output: number; cached?: number; reasoning?: number };
  failed?: string;
  failedCode?: unknown;
}

export const createCodexStreamState = (): CodexStreamState => ({ tools: new Map(), toolOrder: [], finish: 'stop' });

const parseArgs = (raw: string): JsonValue => {
  if (raw.trim() === '') return {};
  try { return JSON.parse(raw) as JsonValue; } catch { return {}; }
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;

const callIdOf = (event: Record<string, unknown>, item?: Record<string, unknown>): string =>
  String(event.call_id ?? event.item_id ?? item?.call_id ?? item?.id ?? '');

const itemIdOf = (event: Record<string, unknown>, item?: Record<string, unknown>): string =>
  String(event.item_id ?? item?.id ?? event.call_id ?? item?.call_id ?? '');

const toolForEvent = (state: CodexStreamState, event: Record<string, unknown>, item?: Record<string, unknown>): CodexToolCallState | undefined => {
  const itemId = itemIdOf(event, item);
  const callId = callIdOf(event, item);
  return state.tools.get(itemId) ?? state.tools.get(callId)
    ?? [...state.tools.values()].find((call) => call.itemId === itemId || call.id === callId);
};

const noteFailure = (event: Record<string, unknown>, state: CodexStreamState): ModelEvent[] => {
  const response = asRecord(event.response);
  const error = asRecord(response?.error) ?? asRecord(event.error);
  state.failed = typeof error?.message === 'string' ? error.message : 'Codex subscription stream failed';
  state.failedCode = error?.code;
  return [];
};

const noteText = (event: Record<string, unknown>): ModelEvent[] =>
  typeof event.delta === 'string' ? [{ type: 'text.delta', text: event.delta }] : [];

const noteReasoning = (event: Record<string, unknown>): ModelEvent[] =>
  typeof event.delta === 'string' ? [{ type: 'reasoning.delta', text: event.delta }] : [];

const trackAddedCall = (event: Record<string, unknown>, state: CodexStreamState): ModelEvent[] => {
  const item = asRecord(event.item);
  if (item?.type !== 'function_call') return [];
  const itemId = itemIdOf(event, item);
  const callId = String(item.call_id ?? item.id ?? itemId);
  if (itemId && !state.tools.has(itemId)) {
    state.tools.set(itemId, { id: callId, itemId, name: String(item.name ?? ''), arguments: '', emitted: false });
    state.toolOrder.push(itemId);
  }
  return [];
};

const appendArguments = (event: Record<string, unknown>, state: CodexStreamState): ModelEvent[] => {
  const call = toolForEvent(state, event);
  if (call && typeof event.delta === 'string') call.arguments += event.delta;
  return [];
};

const finishCallItem = (event: Record<string, unknown>, state: CodexStreamState): ModelEvent[] => {
  const item = asRecord(event.item);
  if (item?.type !== 'function_call') return [];
  const itemId = itemIdOf(event, item);
  const id = String(item.call_id ?? item.id ?? itemId);
  const name = String(item.name ?? '');
  const args = typeof item.arguments === 'string' ? item.arguments : '';
  let call = toolForEvent(state, event, item);
  if (!call) {
    call = { id, itemId: itemId || id, name, arguments: '', emitted: false };
    state.tools.set(itemId || id, call);
    state.toolOrder.push(itemId || id);
  }
  call.name = name || call.name;
  if (args) call.arguments = args;
  if (call.emitted) return [];
  call.emitted = true;
  return [{ type: 'tool.call', id: call.id, name: call.name, args: parseArgs(call.arguments) }];
};

const finiteNonNegative = (value: unknown): number | undefined => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return value;
};

const noteUsage = (event: Record<string, unknown>, state: CodexStreamState): ModelEvent[] => {
  const response = asRecord(event.response);
  const usage = asRecord(response?.usage);
  if (!usage) return [];
  const inputDetails = asRecord(usage.input_tokens_details);
  const outputDetails = asRecord(usage.output_tokens_details);
  const cached = finiteNonNegative(inputDetails?.cached_tokens);
  const reasoning = finiteNonNegative(outputDetails?.reasoning_tokens);
  state.usage = {
    input: Number(usage.input_tokens ?? 0),
    output: Number(usage.output_tokens ?? 0),
    ...(cached === undefined ? {} : { cached }),
    ...(reasoning === undefined ? {} : { reasoning }),
  };
  if (response?.status === 'incomplete') state.finish = 'length';
  else if (state.toolOrder.some((id) => state.tools.get(id)?.emitted)) state.finish = 'tool_use';
  else state.finish = 'stop';
  return [];
};

/** Map one Codex Responses SSE event into zero or more neutral ModelEvents. */
export const mapCodexEvent = (raw: unknown, state: CodexStreamState): ModelEvent[] => {
  const event = asRecord(raw);
  if (!event) return [];
  const type = String(event.type ?? '');
  switch (type) {
    case 'error':
    case 'response.failed':
    case 'response.incomplete':
      return noteFailure(event, state);
    case 'response.output_text.delta':
      return noteText(event);
    case 'response.reasoning_text.delta':
    case 'response.reasoning_summary_text.delta':
      return noteReasoning(event);
    case 'response.output_item.added':
      return trackAddedCall(event, state);
    case 'response.function_call_arguments.delta':
      return appendArguments(event, state);
    case 'response.output_item.done':
      return finishCallItem(event, state);
    case 'response.completed':
      return noteUsage(event, state);
    default:
      return [];
  }
};

export const closingEvents = (state: CodexStreamState): ModelEvent[] => {
  const events: ModelEvent[] = [];
  if (state.failed) throw new ModelRequestError('model-codex-subscription: ' + state.failed, { transient: isTransientCode(state.failedCode) });
  if (state.usage) events.push({ type: 'usage', ...state.usage });
  for (const id of state.toolOrder) {
    const call = state.tools.get(id);
    if (call && !call.emitted) {
      call.emitted = true;
      events.push({ type: 'tool.call', id: call.id, name: call.name, args: parseArgs(call.arguments) });
    }
  }
  if (events.some((e) => e.type === 'tool.call')) state.finish = 'tool_use';
  events.push({ type: 'finish', reason: state.finish });
  return events;
};

/** Self-contained SSE data reader (plugins must not import another plugin). */
export async function* readSseData(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  const onAbort = (): void => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { value, done } = await asModelNetwork(reader.read());
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let nl = buffer.search(/\r?\n/);
      while (nl >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(buffer[nl] === '\r' ? nl + 2 : nl + 1);
        if (line === '') { if (data.length) { yield data.join('\n'); data = []; } }
        else if (line.startsWith('data:')) data.push(line.slice(line.startsWith('data: ') ? 6 : 5));
        nl = buffer.search(/\r?\n/);
      }
      if (done) break;
    }
    if (buffer.startsWith('data:')) data.push(buffer.slice(buffer.startsWith('data: ') ? 6 : 5));
    if (data.length) yield data.join('\n');
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
};
