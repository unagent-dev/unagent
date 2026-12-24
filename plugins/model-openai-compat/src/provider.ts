import { asModelNetwork, httpErrorOptions, ModelRequestError, type FinishReason, type JsonValue, type ModelEvent, type ModelProvider, type ModelRequest } from '@unagent/contracts';
import { DEEPSEEK_SERVER_TOOLS, WEB_SEARCH, buildBody, mapFinish, parseArguments, type ThinkingOptions } from './mapping.ts';
import type { StructuredOutputMode } from './structured-output.ts';
import { readSseData } from './sse.ts';

export interface OpenAiCompatOptions {
  baseUrl: string;
  model: string;
  apiKey: string | undefined;
  headers: Record<string, string>;
  includeUsage: boolean;
  thinking?: ThinkingOptions['thinking'];
  reasoningEffort?: string | null;
  /** DeepSeek's server web tools (deepseek_web_search, deepseek_read_url); only DeepSeek's API accepts them. */
  webSearch?: boolean;
  /** Native response_format mode for turns carrying outputSchema; defaults to safe json_object. */
  structuredOutput?: StructuredOutputMode;
  fetch?: typeof fetch;
}

const reasoningLabel = (options: OpenAiCompatOptions): string | undefined => {
  if (options.thinking === 'disabled') return 'off';
  if (options.reasoningEffort !== undefined && options.reasoningEffort !== null) return options.reasoningEffort;
  return options.thinking === 'enabled' ? 'on' : undefined;
};

interface Chunk {
  choices?: {
    /** `reasoning_content` is DeepSeek's thinking stream; some servers (vLLM) call it `reasoning`. */
    delta?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null; tool_calls?: DeltaToolCall[]; server_tool_calls?: JsonValue };
    finish_reason?: string | null;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number } | null;
    /** DeepSeek reports cache hits under this name as well. */
    prompt_cache_hit_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number } | null;
  } | null;
  error?: { message?: string };
}

interface DeltaToolCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface PendingCall {
  id: string;
  name: string;
  args: string;
}

/** Tool call fragments are keyed by `index`; id and name usually arrive only in the first fragment. */
const mergeToolCall = (pending: Map<number, PendingCall>, delta: DeltaToolCall): void => {
  const index = delta.index ?? pending.size;
  const current = pending.get(index) ?? { id: '', name: '', args: '' };
  if (delta.id !== undefined && delta.id !== '') current.id = delta.id;
  if (delta.function?.name !== undefined) current.name += delta.function.name;
  if (delta.function?.arguments !== undefined) current.args += delta.function.arguments;
  pending.set(index, current);
};

const errorText = async (response: Response): Promise<string> => {
  const body = await response.text().catch(() => '');
  return `model endpoint returned HTTP ${response.status}: ${body.slice(0, 500)}`;
};

const responseError = async (response: Response): Promise<ModelRequestError> => {
  const detail = await errorText(response);
  return new ModelRequestError(detail, httpErrorOptions(response, detail));
};

interface StreamState {
  pending: Map<number, PendingCall>;
  finish: FinishReason | undefined;
  /** DeepSeek's server tool steps; they arrive whole in the final chunk. */
  server: JsonValue | undefined;
}

const usageEvent = (usage: NonNullable<Chunk['usage']>): ModelEvent => {
  const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens;
  const reasoning = usage.completion_tokens_details?.reasoning_tokens;
  return {
    type: 'usage',
    input: usage.prompt_tokens ?? 0,
    output: usage.completion_tokens ?? 0,
    ...(cached === undefined ? {} : { cached }),
    ...(reasoning === undefined ? {} : { reasoning }),
  };
};

type Choice = NonNullable<Chunk['choices']>[number];

/** Text and thinking deltas of one choice; tool call fragments are merged into `state`. */
/** Thinking and text deltas, in that order; empty strings are skipped. */
const textEvents = (delta: NonNullable<Choice['delta']>): ModelEvent[] => {
  const events: ModelEvent[] = [];
  const thinking = delta.reasoning_content ?? delta.reasoning;
  if (typeof thinking === 'string' && thinking !== '') events.push({ type: 'reasoning.delta', text: thinking });
  if (typeof delta.content === 'string' && delta.content !== '') events.push({ type: 'text.delta', text: delta.content });
  return events;
};

const choiceEvents = (choice: Choice, state: StreamState): ModelEvent[] => {
  const delta = choice.delta ?? {};
  for (const call of delta.tool_calls ?? []) mergeToolCall(state.pending, call);
  if (Array.isArray(delta.server_tool_calls) && delta.server_tool_calls.length > 0) state.server = delta.server_tool_calls;
  state.finish = mapFinish(choice.finish_reason) ?? state.finish;
  return textEvents(delta);
};

/** Events carried by one chunk; tool call fragments are buffered in `state` until the stream ends. */
const chunkEvents = (chunk: Chunk, state: StreamState): ModelEvent[] => {
  if (chunk.error !== undefined) throw new Error(`model stream error: ${chunk.error.message ?? 'unknown'}`);
  const events = (chunk.choices ?? []).flatMap((choice) => choiceEvents(choice, state));
  if (chunk.usage) events.push(usageEvent(chunk.usage));
  return events;
};

const closingEvents = (state: StreamState): ModelEvent[] => [
  ...[...state.pending.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, call]): ModelEvent => ({ type: 'tool.call', id: call.id, name: call.name, args: parseArguments(call.args) })),
  // Logged with the message so the next request can send the steps back unchanged.
  ...(state.server === undefined ? [] : [{ type: 'message.raw', provider: DEEPSEEK_SERVER_TOOLS, content: state.server } as const]),
  { type: 'finish', reason: state.finish ?? (state.pending.size > 0 ? 'tool_use' : 'stop') },
];

/** Stateless adapter for `/chat/completions` streaming endpoints. */
export class OpenAiCompatProvider implements ModelProvider {
  readonly id: string;
  readonly displayName: string;
  readonly reasoning: string | undefined;
  readonly serverTools: readonly string[];
  private readonly options: OpenAiCompatOptions;

  constructor(options: OpenAiCompatOptions) {
    this.options = options;
    this.id = `openai-compat:${options.model}`;
    this.displayName = options.model;
    this.reasoning = reasoningLabel(options);
    this.serverTools = options.webSearch === true ? [WEB_SEARCH] : [];
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    const body = await this.open(request, signal);
    const state: StreamState = { pending: new Map(), finish: undefined, server: undefined };
    for await (const data of readSseData(body, signal)) {
      if (data.trim() === '[DONE]') break;
      yield* chunkEvents(JSON.parse(data) as Chunk, state);
    }
    yield* closingEvents(state);
  }

  private async open(request: ModelRequest, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const { baseUrl, model, apiKey, headers, includeUsage } = this.options;
    const effort = request.reasoningEffort === undefined || request.reasoningEffort === null ? (this.options.reasoningEffort ?? null) : request.reasoningEffort;
    const thinking = { thinking: this.options.thinking ?? null, reasoningEffort: effort };
    const auth: Record<string, string> = apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` };
    const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const send = async (structuredMode: StructuredOutputMode | undefined): Promise<Response> =>
      asModelNetwork((this.options.fetch ?? fetch)(url, {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', ...auth, ...headers },
        body: JSON.stringify(buildBody(request, model, includeUsage, thinking, this.options.webSearch === true, structuredMode)),
      }));

    let response = await send(this.options.structuredOutput ?? 'json_object');
    if (!response.ok || response.body === null) {
      const detail = await errorText(response);
      // Some gateways reject response_format/json_schema even when they claim OpenAI
      // compatibility. Retry once without the native field; the kernel AJV gate still enforces.
      if (
        request.outputSchema !== undefined &&
        response.status === 400 &&
        /response_format|json_schema|structured output/i.test(detail) &&
        this.options.structuredOutput !== 'none'
      ) {
        response = await send('none');
        if (!response.ok || response.body === null) throw await responseError(response);
        return response.body;
      }
      throw new ModelRequestError(detail, httpErrorOptions(response, detail));
    }
    return response.body;
  }
}
