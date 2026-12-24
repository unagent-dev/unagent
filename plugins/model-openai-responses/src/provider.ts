import { asModelNetwork, httpErrorOptions, isTransientCode, ModelRequestError, type ModelEvent, type ModelProvider, type ModelRequest, type ModelRequestErrorOptions } from '@unagent/contracts';
import { buildResponsesBody, type ResponsesBodyOptions } from './responses-messages.ts';
import {
  closingResponsesEvents,
  createResponsesStreamState,
  mapResponsesEvent,
} from './responses-sse.ts';
import { readSseData } from './sse.ts';
import {
  createResponsesReasoningCapabilities,
  degradeResponsesReasoning,
  type ResponsesReasoningCapabilities,
} from './reasoning.ts';

export interface OpenAiResponsesOptions extends ResponsesBodyOptions {
  baseUrl: string;
  apiKey: string | undefined;
  headers: Record<string, string>;
  includeUsage: boolean;
  fetch?: typeof fetch;
  /** Shared latch; the auto wrapper passes one instance so degradation persists across steps. */
  capabilities?: ResponsesReasoningCapabilities;
  /** Diagnostic sink for the adaptive-degradation warning (defaults to console.warn). */
  warn?: (message: string) => void;
}

export class ResponsesHttpError extends ModelRequestError {
  declare readonly status: number;

  constructor(status: number, message: string, options: ModelRequestErrorOptions = httpErrorOptions({ status }, message)) {
    super(message, { ...options, status });
    this.name = 'ResponsesHttpError';
  }
}

const errorText = async (response: Response): Promise<string> => {
  const body = await response.text().catch(() => '');
  return `model endpoint returned HTTP ${response.status}: ${body.slice(0, 500)}`;
};

const defaultWarn = (message: string): void => console.warn(message);

type OpenAttempt =
  | { ok: true; stream: ReadableStream<Uint8Array> }
  | { ok: false; status: number; detail: string; error: ModelRequestErrorOptions };

export class OpenAiResponsesProvider implements ModelProvider {
  readonly id: string;
  readonly displayName: string;
  private readonly options: OpenAiResponsesOptions;
  private readonly capabilities: ResponsesReasoningCapabilities;
  private readonly warn: (message: string) => void;

  constructor(options: OpenAiResponsesOptions) {
    if (!options.baseUrl || options.baseUrl.trim() === '') throw new Error('model-openai-responses: baseUrl is required');
    if (!options.model || options.model.trim() === '') throw new Error('model-openai-responses: model is required');
    this.options = options;
    this.capabilities = options.capabilities ?? createResponsesReasoningCapabilities();
    this.warn = options.warn ?? defaultWarn;
    this.id = `openai-responses:${options.model}`;
    this.displayName = options.model;
  }

  /** Snapshot the current capability latch into body options. */
  private bodyOptions(): ResponsesBodyOptions {
    return {
      model: this.options.model,
      reasoningEffort: this.options.reasoningEffort ?? null,
      reasoningSummary: this.options.reasoningSummary ?? null,
      includeEncryptedContent: this.capabilities.includeEncryptedContent,
      replayReasoningRaw: this.capabilities.replayReasoningItems,
    };
  }

  private async openAttempt(request: ModelRequest, signal: AbortSignal): Promise<OpenAttempt> {
    const body = buildResponsesBody(request, this.bodyOptions());
    const url = `${this.options.baseUrl.replace(/\/+$/, '')}/responses`;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...this.options.headers,
    };
    if (this.options.apiKey !== undefined) headers.authorization = `Bearer ${this.options.apiKey}`;

    const response = await asModelNetwork((this.options.fetch ?? fetch)(url, {
      method: 'POST',
      signal,
      headers,
      body: JSON.stringify(body),
    }));
    if (response.ok && response.body !== null) return { ok: true, stream: response.body };
    const detail = await errorText(response);
    return { ok: false, status: response.status, detail, error: httpErrorOptions(response, detail) };
  }

  /**
   * Open the SSE stream, adapting once to gateways that 400 on the encrypted
   * reasoning include or on replayed reasoning items: drop both and retry once,
   * latching the degraded mode so later steps do not repeat the 400.
   */
  private async openStream(request: ModelRequest, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    let attempt = await this.openAttempt(request, signal);
    if (!attempt.ok && attempt.status === 400 && !this.capabilities.degraded) {
      this.warn(
        `model-openai-responses: HTTP 400 from ${this.options.model}; `
        + 'retrying once without reasoning.encrypted_content include and replayed reasoning items. '
        + attempt.detail,
      );
      degradeResponsesReasoning(this.capabilities, attempt.detail);
      attempt = await this.openAttempt(request, signal);
    }
    if (!attempt.ok) throw new ResponsesHttpError(attempt.status, attempt.detail, attempt.error);
    return attempt.stream;
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncGenerator<ModelEvent> {
    const responseBody = await this.openStream(request, signal);
    const state = createResponsesStreamState({ model: this.options.model });
    const events = (events: ModelEvent[]): ModelEvent[] =>
      this.options.includeUsage ? events : events.filter((event) => event.type !== 'usage');
    for await (const data of readSseData(responseBody, signal)) {
      if (data.trim() === '[DONE]') break;
      let event: unknown;
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      yield* events(mapResponsesEvent(event, state));
    }
    if (state.failed !== undefined) throw new ModelRequestError(`model-openai-responses: ${state.failed}`, { transient: isTransientCode(state.failedCode) });
    yield* events(closingResponsesEvents(state));
  }
}
