import type { FinishReason, JsonValue, ModelEvent } from '@unagent/contracts';
import { isReasoningItem, reasoningRawEvent } from './reasoning.ts';

interface ToolCallState {
  id: string;
  itemId: string;
  name: string;
  arguments: string;
  emitted: boolean;
}

export interface ResponsesStreamState {
  model: string;
  tools: Map<string, ToolCallState>;
  toolOrder: string[];
  /** All reasoning items of the step, keyed by item id (order preserved). */
  reasoning: Map<string, Record<string, unknown>>;
  reasoningOrder: string[];
  reasoningRawEmitted: boolean;
  finish?: FinishReason;
  usage?: { input: number; output: number; cached?: number; reasoning?: number };
  usageEmitted: boolean;
  failed?: string;
  failedCode?: unknown;
}

export interface ResponsesStreamStateOptions {
  model?: string;
}

export const createResponsesStreamState = (options: ResponsesStreamStateOptions = {}): ResponsesStreamState => ({
  model: options.model ?? '',
  tools: new Map(),
  toolOrder: [],
  reasoning: new Map(),
  reasoningOrder: [],
  reasoningRawEmitted: false,
  usageEmitted: false,
});

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;

const parseArguments = (raw: string): JsonValue => {
  if (raw.trim() === '') return {};
  try {
    return JSON.parse(raw) as JsonValue;
  } catch {
    return raw;
  }
};

const itemIdOf = (event: Record<string, unknown>, item?: Record<string, unknown>): string =>
  String(event.item_id ?? item?.id ?? asRecord(event.item)?.id ?? event.call_id ?? item?.call_id ?? '');

const callIdOf = (event: Record<string, unknown>, item?: Record<string, unknown>): string =>
  String(event.call_id ?? item?.call_id ?? item?.id ?? event.item_id ?? item?.id ?? '');

const findTool = (state: ResponsesStreamState, event: Record<string, unknown>, item?: Record<string, unknown>): ToolCallState | undefined => {
  const itemId = itemIdOf(event, item);
  const callId = callIdOf(event, item);
  return state.tools.get(itemId) ?? state.tools.get(callId)
    ?? [...state.tools.values()].find((call) => call.itemId === itemId || call.id === callId);
};

const trackCall = (state: ResponsesStreamState, event: Record<string, unknown>, item: Record<string, unknown>): ToolCallState | undefined => {
  if (item.type !== 'function_call') return undefined;
  const itemId = itemIdOf(event, item);
  const id = callIdOf(event, item);
  const key = itemId || id;
  return state.tools.get(key) ?? [...state.tools.values()].find((call) => call.id === id)
    ?? createCall(state, key, id, String(item.name ?? ''));
};

const createCall = (state: ResponsesStreamState, key: string, id: string, name: string): ToolCallState => {
  const call: ToolCallState = { id, itemId: key, name, arguments: '', emitted: false };
  state.tools.set(key, call);
  state.toolOrder.push(key);
  return call;
};

const emitCall = (call: ToolCallState): ModelEvent | undefined => {
  if (call.emitted) return undefined;
  call.emitted = true;
  return { type: 'tool.call', id: call.id, name: call.name, args: parseArguments(call.arguments) };
};

/** Store one complete reasoning item, merging later (richer) snapshots by id. */
const captureReasoning = (state: ResponsesStreamState, item: Record<string, unknown>): void => {
  if (!isReasoningItem(item)) return;
  const explicitId = typeof item.id === 'string' && item.id !== '' ? item.id : '';
  const key = explicitId || `reasoning-${state.reasoningOrder.length}`;
  const previous = state.reasoning.get(key);
  if (previous === undefined) {
    state.reasoning.set(key, item);
    state.reasoningOrder.push(key);
  } else {
    // Later snapshots (output_item.done / response.completed) carry encrypted_content.
    state.reasoning.set(key, { ...previous, ...item });
  }
};

/** Harvest every reasoning item from a terminal `response.output` array. */
const captureReasoningFromResponse = (state: ResponsesStreamState, response: Record<string, unknown>): void => {
  if (!Array.isArray(response.output)) return;
  for (const entry of response.output) {
    const item = asRecord(entry);
    if (item !== undefined) captureReasoning(state, item);
  }
};

/** Emit the single aggregated raw block once, before finish. */
const emitReasoningRaw = (state: ResponsesStreamState): ModelEvent | undefined => {
  if (state.reasoningRawEmitted) return undefined;
  const items = state.reasoningOrder
    .map((key) => state.reasoning.get(key))
    .filter((item): item is Record<string, unknown> => item !== undefined);
  const raw = reasoningRawEvent(state.model, items);
  if (raw === undefined) return undefined;
  state.reasoningRawEmitted = true;
  return raw;
};

const finiteNonNegative = (value: unknown): number | undefined => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return value;
};

const usageFromResponse = (response: Record<string, unknown>): ResponsesStreamState['usage'] | undefined => {
  const usage = asRecord(response.usage);
  if (!usage) return undefined;
  const inputDetails = asRecord(usage.input_tokens_details);
  const outputDetails = asRecord(usage.output_tokens_details);
  const cached = finiteNonNegative(inputDetails?.cached_tokens);
  const reasoning = finiteNonNegative(outputDetails?.reasoning_tokens);
  return {
    input: Number(usage.input_tokens ?? 0),
    output: Number(usage.output_tokens ?? 0),
    ...(cached === undefined ? {} : { cached }),
    ...(reasoning === undefined ? {} : { reasoning }),
  };
};

const usageEvent = (state: ResponsesStreamState, usage: NonNullable<ResponsesStreamState['usage']>): ModelEvent[] => {
  if (state.usageEmitted) return [];
  state.usageEmitted = true;
  return [{ type: 'usage', ...usage }];
};

const noteResponse = (event: Record<string, unknown>, state: ResponsesStreamState): ModelEvent[] => {
  const response = asRecord(event.response);
  if (!response) return [];
  captureReasoningFromResponse(state, response);
  const usage = usageFromResponse(response);
  if (usage) state.usage = usage;
  if (response.status === 'incomplete') state.finish = 'length';
  else if (state.toolOrder.some((key) => state.tools.get(key)?.emitted)) state.finish = 'tool_use';
  else if (response.status === 'completed') state.finish = 'stop';
  const events = usage ? usageEvent(state, usage) : [];
  const raw = emitReasoningRaw(state);
  if (raw !== undefined) events.push(raw);
  return events;
};

const noteFailure = (event: Record<string, unknown>, state: ResponsesStreamState): ModelEvent[] => {
  const response = asRecord(event.response);
  const error = asRecord(response?.error) ?? asRecord(event.error);
  state.failed = typeof error?.message === 'string' ? error.message : 'Responses API stream failed';
  state.failedCode = error?.code;
  return [];
};

const deltaEvent = (type: string, event: Record<string, unknown>): ModelEvent[] => {
  const isText = type === 'response.output_text.delta';
  const isReasoning = type === 'response.reasoning_text.delta' || type === 'response.reasoning_summary_text.delta';
  if (typeof event.delta !== 'string' || event.delta === '' || (!isText && !isReasoning)) return [];
  return [{ type: isText ? 'text.delta' : 'reasoning.delta', text: event.delta }];
};

const handleAdded = (event: Record<string, unknown>, state: ResponsesStreamState): ModelEvent[] => {
  const item = asRecord(event.item);
  if (!item) return [];
  if (item.type === 'reasoning') captureReasoning(state, item);
  trackCall(state, event, item);
  return [];
};

const handleArgsDelta = (event: Record<string, unknown>, state: ResponsesStreamState): ModelEvent[] => {
  const call = findTool(state, event);
  if (call && typeof event.delta === 'string') call.arguments += event.delta;
  return [];
};

const handleArgsDone = (event: Record<string, unknown>, state: ResponsesStreamState): ModelEvent[] => {
  const call = findTool(state, event);
  if (!call) return [];
  if (typeof event.arguments === 'string') call.arguments = event.arguments;
  const item = asRecord(event.item);
  if (item?.name) call.name = String(item.name);
  const emitted = emitCall(call);
  return emitted ? [emitted] : [];
};

const handleItemDone = (event: Record<string, unknown>, state: ResponsesStreamState): ModelEvent[] => {
  const item = asRecord(event.item);
  if (!item) return [];
  if (item.type === 'reasoning') {
    captureReasoning(state, item);
    return [];
  }
  if (item.type !== 'function_call') return [];
  const call = trackCall(state, event, item) ?? findTool(state, event, item);
  if (!call) return [];
  call.name = String(item.name ?? call.name);
  if (typeof item.arguments === 'string') call.arguments = item.arguments;
  const emitted = emitCall(call);
  return emitted ? [emitted] : [];
};

const handleCallEvent = (type: string, event: Record<string, unknown>, state: ResponsesStreamState): ModelEvent[] => {
  if (type === 'response.output_item.added') return handleAdded(event, state);
  if (type === 'response.function_call_arguments.delta') return handleArgsDelta(event, state);
  if (type === 'response.function_call_arguments.done') return handleArgsDone(event, state);
  if (type === 'response.output_item.done') return handleItemDone(event, state);
  return [];
};

/** Map one Responses SSE event into neutral ModelEvents. */
export const mapResponsesEvent = (raw: unknown, state: ResponsesStreamState): ModelEvent[] => {
  const event = asRecord(raw);
  if (!event) return [];
  const type = String(event.type ?? '');
  if (type.includes('.delta')) return deltaEvent(type, event);
  if (type.startsWith('response.output_item.') || type.startsWith('response.function_call_')) {
    return handleCallEvent(type, event, state);
  }
  if (type === 'response.completed' || type === 'response.incomplete') return noteResponse(event, state);
  if (type === 'response.failed' || type === 'error') return noteFailure(event, state);
  return [];
};

/** Emit any calls/raw/usage not delivered by terminal events, then the final finish. */
export const closingResponsesEvents = (state: ResponsesStreamState): ModelEvent[] => {
  const events: ModelEvent[] = [];
  let emittedCalls = 0;
  for (const key of state.toolOrder) {
    const call = state.tools.get(key);
    if (!call) continue;
    const emitted = emitCall(call);
    if (emitted) {
      emittedCalls += 1;
      events.push(emitted);
    }
  }
  const raw = emitReasoningRaw(state);
  if (raw !== undefined) events.push(raw);
  if (state.usage) events.push(...usageEvent(state, state.usage));
  if (state.finish === undefined) state.finish = emittedCalls > 0 ? 'tool_use' : 'stop';
  else if (emittedCalls > 0 && state.finish === 'stop') state.finish = 'tool_use';
  events.push({ type: 'finish', reason: state.finish });
  return events;
};
