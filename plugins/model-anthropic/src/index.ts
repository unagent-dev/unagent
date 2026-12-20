import { HarnessError, configNumber, configObject, configString, definePlugin } from '@unagent/contracts';
import { AnthropicProvider, type Effort } from './provider.ts';

export { AnthropicProvider, type AnthropicOptions, type Effort } from './provider.ts';
export { echoContent, toMessages, toTools } from './mapping.ts';

const PLUGIN = 'model-anthropic';
const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface ModelAnthropicConfig {
  model: string;
  /** Inline key; takes precedence over `apiKeyEnv`. */
  apiKey: string | null;
  /** Variable holding the key; `null` lets the SDK find credentials (ANTHROPIC_API_KEY, `ant auth login`). */
  apiKeyEnv: string | null;
  baseUrl: string | null;
  maxTokens: number;
  effort: Effort | null;
  fallbacks: boolean;
  /** Server-run web searches per request; 0 turns web search off. Each costs about $0.01 on the Claude API. */
  webSearchMaxUses: number;
  /** Native JSON Schema via output_config.format; opt-in because model eligibility varies. */
  structuredOutput: 'json_schema' | 'none';
}

const readEffort = (config: Record<string, unknown>): Effort | null => {
  const value = config.effort ?? null;
  if (value !== null && !(EFFORTS as readonly unknown[]).includes(value)) {
    throw new HarnessError('config_invalid', `${PLUGIN}: "effort" must be one of ${EFFORTS.join(', ')}`);
  }
  return value as Effort | null;
};

const readOptional = (config: Record<string, unknown>, key: string): string | null => {
  const value = config[key] ?? null;
  // Never echo the value: it may be a secret.
  if (value !== null && (typeof value !== 'string' || value === '')) throw new HarnessError('config_invalid', `${PLUGIN}: "${key}" must be a non-empty string`);
  return value as string | null;
};

const readStructuredOutput = (config: Record<string, unknown>): ModelAnthropicConfig['structuredOutput'] => {
  const value = config.structuredOutput ?? 'none';
  if (value !== 'json_schema' && value !== 'none') throw new HarnessError('config_invalid', `${PLUGIN}: "structuredOutput" must be "json_schema" or "none"`);
  return value;
};

const readMaxUses = (config: Record<string, unknown>): number => {
  const value = config.webSearchMaxUses ?? 5;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 50) throw new HarnessError('config_invalid', `${PLUGIN}: "webSearchMaxUses" must be an integer from 0 to 50`);
  return value;
};

/** Claude through the Messages API, with adaptive thinking and signed thinking blocks replayed during tool use. */
export const modelAnthropic = definePlugin<ModelAnthropicConfig>({
  name: PLUGIN,
  provides: ['model'],
  // Anthropic does not advertise a ladder through a models endpoint: these are the values its API accepts.
  modelEffortLevels: EFFORTS,
  resolveConfig(raw) {
    const config = configObject(PLUGIN, raw);
    if (config.fallbacks !== undefined && typeof config.fallbacks !== 'boolean') throw new HarnessError('config_invalid', `${PLUGIN}: "fallbacks" must be a boolean`);
    return {
      model: configString(PLUGIN, config, 'model', 'claude-opus-5-5'),
      apiKey: readOptional(config, 'apiKey'),
      apiKeyEnv: readOptional(config, 'apiKeyEnv'),
      baseUrl: readOptional(config, 'baseUrl'),
      maxTokens: configNumber(PLUGIN, config, 'maxTokens', 64_000),
      effort: readEffort(config),
      fallbacks: config.fallbacks !== false,
      webSearchMaxUses: readMaxUses(config),
      structuredOutput: readStructuredOutput(config),
    };
  },
  apply(ctx, config) {
    let apiKey = config.apiKey ?? undefined;
    if (apiKey === undefined && config.apiKeyEnv !== null) {
      apiKey = process.env[config.apiKeyEnv];
      if (apiKey === undefined || apiKey === '') throw new HarnessError('config_invalid', `${PLUGIN}: environment variable ${config.apiKeyEnv} is not set`);
    }
    ctx.provide('model', new AnthropicProvider({
      model: config.model, apiKey, baseUrl: config.baseUrl ?? undefined, maxTokens: config.maxTokens, effort: config.effort, fallbacks: config.fallbacks,
      webSearchMaxUses: config.webSearchMaxUses, structuredOutput: config.structuredOutput,
    }));
  },
});
