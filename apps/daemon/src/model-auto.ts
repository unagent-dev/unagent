import {
  HarnessError,
  ModelNetworkError,
  ModelRequestError,
  configObject,
  definePlugin,
  type ModelEvent,
  type ModelProvider,
  type ModelRequest,
} from '@unagent/contracts';
import { OpenAiCompatProvider } from '@unagent/plugin-model-openai-compat';
import {
  createResponsesReasoningCapabilities,
  OpenAiResponsesProvider,
  ResponsesHttpError,
  type ResponsesReasoningCapabilities,
} from '@unagent/plugin-model-openai-responses';

export interface ModelAutoConfig {
  baseUrl: string;
  model: string;
  apiKey: string | null;
  apiKeyEnv: string | null;
  headers: Record<string, string>;
  includeUsage: boolean;
  reasoningEffort: string | null;
  reasoningSummary: 'auto' | 'concise' | 'detailed' | null;
  thinking: 'enabled' | 'disabled' | null;
  structuredOutput: 'json_object' | 'json_schema' | 'none';
  webSearch: boolean;
}

const FALLBACK_STATUSES = new Set([400, 404, 405, 422, 501]);

const isFallbackError = (error: unknown, signal: AbortSignal): boolean => {
  if (signal.aborted) return false;
  if (error instanceof ResponsesHttpError) {
    return FALLBACK_STATUSES.has(error.status) || error.status >= 500;
  }
  if (error instanceof ModelNetworkError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /HTTP (400|404|405|422|501|5\d{2})\b/.test(message);
};

/**
 * Default OpenAI-family provider. It tries Responses first because newer
 * gateways support it, then falls back to Chat Completions before any event is
 * emitted. Explicit model plugins bypass this wrapper.
 */
export class ModelAutoProvider implements ModelProvider {
  readonly id: string;
  readonly displayName: string;
  private readonly options: ModelAutoConfig;
  private responsesRouteUnsupported = false;
  /** Shared reasoning-fidelity latch: survives across steps because providers are built per call. */
  private readonly reasoningCapabilities: ResponsesReasoningCapabilities = createResponsesReasoningCapabilities();

  constructor(options: ModelAutoConfig) {
    this.options = options;
    this.id = `openai-auto:${options.model}`;
    this.displayName = options.model;
  }

  private responsesProvider(): OpenAiResponsesProvider {
    return new OpenAiResponsesProvider({
      baseUrl: this.options.baseUrl,
      model: this.options.model,
      apiKey: this.options.apiKey ?? undefined,
      headers: this.options.headers,
      includeUsage: this.options.includeUsage,
      reasoningEffort: this.options.reasoningEffort,
      reasoningSummary: this.options.reasoningSummary,
      capabilities: this.reasoningCapabilities,
    });
  }

  private compatProvider(): OpenAiCompatProvider {
    return new OpenAiCompatProvider({
      baseUrl: this.options.baseUrl,
      model: this.options.model,
      apiKey: this.options.apiKey ?? undefined,
      headers: this.options.headers,
      includeUsage: this.options.includeUsage,
      reasoningEffort: this.options.reasoningEffort,
      thinking: this.options.thinking,
      webSearch: this.options.webSearch,
      structuredOutput: this.options.structuredOutput,
    });
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncGenerator<ModelEvent> {
    let passing: ModelRequestError | undefined;
    if (!this.responsesRouteUnsupported) {
      const iterator = this.responsesProvider().stream(request, signal);
      let first: IteratorResult<ModelEvent> | undefined;
      try {
        first = await iterator.next();
      } catch (error) {
        if (!isFallbackError(error, signal)) throw error;
        if (error instanceof ModelRequestError && error.transient) passing = error;
        if (error instanceof ResponsesHttpError && [404, 405, 501].includes(error.status)) {
          this.responsesRouteUnsupported = true;
        }
      }
      if (first !== undefined && !first.done) {
        yield first.value;
        yield* iterator;
        return;
      }
    }
    let answered = false;
    try {
      for await (const event of this.compatProvider().stream(request, signal)) {
        answered = true;
        yield event;
      }
    } catch (error) {
      // An endpoint with only /responses answers 404 here; its own passing failure is the one to report and retry.
      if (passing !== undefined && !answered && !signal.aborted) throw passing;
      throw error;
    }
  }
}

const readHeaders = (raw: unknown): Record<string, string> => {
  if (raw === undefined) return {};
  if (typeof raw !== 'object' || raw === null || Object.values(raw).some((value) => typeof value !== 'string')) {
    throw new HarnessError('config_invalid', 'model-openai-auto: "headers" must map names to strings');
  }
  return raw as Record<string, string>;
};

const enumValue = <T extends string>(value: unknown, allowed: readonly T[], fallback: T | null, key: string): T | null => {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
  throw new HarnessError('config_invalid', `model-openai-auto: "${key}" must be one of ${allowed.join(', ')}`);
};

const resolveCredentials = (config: Record<string, unknown>): { apiKey: string | null; apiKeyEnv: string | null } => {
  if (config.apiKey !== undefined && (typeof config.apiKey !== 'string' || config.apiKey === '')) {
    throw new HarnessError('config_invalid', 'model-openai-auto: "apiKey" must be a non-empty string');
  }
  const apiKey = typeof config.apiKey === 'string' ? config.apiKey : null;
  if (apiKey !== null) return { apiKey, apiKeyEnv: null };
  if (config.apiKeyEnv === null) return { apiKey, apiKeyEnv: null };
  if (config.apiKeyEnv !== undefined && (typeof config.apiKeyEnv !== 'string' || config.apiKeyEnv === '')) {
    throw new HarnessError('config_invalid', 'model-openai-auto: "apiKeyEnv" must name an environment variable');
  }
  return { apiKey, apiKeyEnv: typeof config.apiKeyEnv === 'string' ? config.apiKeyEnv : 'OPENAI_API_KEY' };
};

export const modelOpenAiAuto = definePlugin<ModelAutoConfig>({
  name: 'model-openai-auto',
  provides: ['model'],
  resolveConfig(raw) {
    const config = configObject('model-openai-auto', raw);
    if (typeof config.baseUrl !== 'string' || config.baseUrl === '') {
      throw new HarnessError('config_invalid', 'model-openai-auto: "baseUrl" is required');
    }
    if (typeof config.model !== 'string' || config.model === '') {
      throw new HarnessError('config_invalid', 'model-openai-auto: "model" is required');
    }
    const credentials = resolveCredentials(config);
    return {
      baseUrl: config.baseUrl,
      model: config.model,
      ...credentials,
      headers: readHeaders(config.headers),
      includeUsage: config.includeUsage !== false,
      reasoningEffort: typeof config.reasoningEffort === 'string' ? config.reasoningEffort : null,
      reasoningSummary: enumValue(config.reasoningSummary, ['auto', 'concise', 'detailed'] as const, null, 'reasoningSummary'),
      thinking: enumValue(config.thinking, ['enabled', 'disabled'] as const, null, 'thinking'),
      structuredOutput: enumValue(config.structuredOutput, ['json_object', 'json_schema', 'none'] as const, 'json_object', 'structuredOutput') ?? 'json_object',
      webSearch: config.webSearch === true,
    };
  },
  apply(ctx, config) {
    const apiKey = config.apiKey ?? (config.apiKeyEnv === null ? undefined : process.env[config.apiKeyEnv]);
    if (config.apiKeyEnv !== null && (apiKey === undefined || apiKey === '')) {
      throw new HarnessError('config_invalid', `model-openai-auto: environment variable ${config.apiKeyEnv} is not set`);
    }
    ctx.provide('model', new ModelAutoProvider({ ...config, apiKey: apiKey ?? null }));
  },
});
