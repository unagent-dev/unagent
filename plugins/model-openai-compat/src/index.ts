import { HarnessError, configObject, configString, definePlugin } from '@unagent/contracts';
import { OpenAiCompatProvider } from './provider.ts';

export { readSseData } from './sse.ts';
export { OpenAiCompatProvider, type OpenAiCompatOptions } from './provider.ts';

export interface ModelOpenAiCompatConfig {
  baseUrl: string;
  model: string;
  /** Inline key (e.g. from ~/.unAgent/settings.toml). Takes precedence over `apiKeyEnv`. */
  apiKey: string | null;
  /** Name of the environment variable holding the API key; `null` sends no Authorization header. */
  apiKeyEnv: string | null;
  headers: Record<string, string>;
  includeUsage: boolean;
  /** Sent as `thinking: { type }` (DeepSeek); `null` leaves the provider default. */
  thinking: 'enabled' | 'disabled' | null;
  /** Sent as `reasoning_effort`, e.g. "low" | "high" | "max" (DeepSeek); `null` leaves the provider default. */
  reasoningEffort: string | null;
  /** DeepSeek's server web search and URL reading (free; model tokens only). Only api.deepseek.com accepts it. */
  webSearch: boolean;
  /** Native structured-output mode for turns carrying outputSchema. */
  structuredOutput: 'json_object' | 'json_schema' | 'none';
}

const readThinking = (config: Record<string, unknown>): ModelOpenAiCompatConfig['thinking'] => {
  const value = config.thinking ?? null;
  if (value !== null && value !== 'enabled' && value !== 'disabled') {
    throw new HarnessError('config_invalid', 'model-openai-compat: "thinking" must be "enabled" or "disabled"');
  }
  return value;
};

const readEffort = (config: Record<string, unknown>): string | null => {
  const value = config.reasoningEffort ?? null;
  if (value !== null && (typeof value !== 'string' || value === '')) {
    throw new HarnessError('config_invalid', 'model-openai-compat: "reasoningEffort" must be a non-empty string');
  }
  return value;
};

const readStructuredOutput = (config: Record<string, unknown>): ModelOpenAiCompatConfig['structuredOutput'] => {
  const value = config.structuredOutput ?? 'json_object';
  if (value !== 'json_object' && value !== 'json_schema' && value !== 'none') {
    throw new HarnessError('config_invalid', 'model-openai-compat: "structuredOutput" must be "json_object", "json_schema" or "none"');
  }
  return value;
};

const readHeaders = (raw: unknown): Record<string, string> => {
  if (raw === undefined) return {};
  if (typeof raw !== 'object' || raw === null || Object.values(raw).some((value) => typeof value !== 'string')) {
    throw new HarnessError('config_invalid', 'model-openai-compat: "headers" must map names to strings');
  }
  return raw as Record<string, string>;
};

export const modelOpenAiCompat = definePlugin<ModelOpenAiCompatConfig>({
  name: 'model-openai-compat',
  provides: ['model'],
  resolveConfig(raw) {
    const config = configObject('model-openai-compat', raw);
    if (config.apiKey !== undefined && (typeof config.apiKey !== 'string' || config.apiKey === '')) {
      // Never echo the value: it may be a secret.
      throw new HarnessError('config_invalid', 'model-openai-compat: "apiKey" must be a non-empty string');
    }
    const apiKey = typeof config.apiKey === 'string' ? config.apiKey : null;
    const apiKeyEnv = apiKey !== null || config.apiKeyEnv === null ? null : configString('model-openai-compat', config, 'apiKeyEnv', 'OPENAI_API_KEY');
    if (config.webSearch !== undefined && typeof config.webSearch !== 'boolean') {
      throw new HarnessError('config_invalid', 'model-openai-compat: "webSearch" must be a boolean');
    }
    if (config.includeUsage !== undefined && typeof config.includeUsage !== 'boolean') {
      throw new HarnessError('config_invalid', 'model-openai-compat: "includeUsage" must be a boolean');
    }
    return {
      baseUrl: configString('model-openai-compat', config, 'baseUrl'),
      model: configString('model-openai-compat', config, 'model'),
      apiKey,
      apiKeyEnv,
      headers: readHeaders(config.headers),
      includeUsage: config.includeUsage !== false,
      thinking: readThinking(config),
      reasoningEffort: readEffort(config),
      webSearch: config.webSearch === true,
      structuredOutput: readStructuredOutput(config),
    };
  },
  apply(ctx, config) {
    const apiKey = config.apiKey ?? (config.apiKeyEnv === null ? undefined : process.env[config.apiKeyEnv]);
    if (config.apiKeyEnv !== null && (apiKey === undefined || apiKey === '')) {
      throw new HarnessError('config_invalid', `model-openai-compat: environment variable ${config.apiKeyEnv} is not set`);
    }
    const { baseUrl, model, headers, includeUsage, thinking, reasoningEffort, webSearch, structuredOutput } = config;
    ctx.provide('model', new OpenAiCompatProvider({ baseUrl, model, headers, includeUsage, apiKey, thinking, reasoningEffort, webSearch, structuredOutput }));
  },
});
