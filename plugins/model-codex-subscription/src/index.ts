import { configObject, definePlugin, modelKeyFor, modelRetryCount, retryWithBackoff, type DiscoveredModel, type ModelProviderReport, type ModelSource } from '@unagent/contracts';
import { CODEX_DEFAULT_BASE_URL } from './codex-auth.ts';
import { DEFAULT_CODEX_CLIENT_VERSION, listCodexModels } from './codex-models.ts';
import { createCodexProxyFetch } from './codex-proxy.ts';
import { CodexSubscriptionProvider } from './provider.ts';

export { CodexSubscriptionProvider } from './provider.ts';
export { resolveCodexAuth, defaultCodexAuthPath, CODEX_CLIENT_ID, CODEX_DEFAULT_BASE_URL } from './codex-auth.ts';
export { buildCodexBody } from './codex-messages.ts';
export { mapCodexEvent, createCodexStreamState, closingEvents } from './codex-sse.ts';
export { listCodexModels } from './codex-models.ts';

/** A current accessible Codex model; override with any slug from /codex/models. */
export const DEFAULT_CODEX_MODEL = 'gpt-5.6-sol';

export interface ModelCodexSubscriptionConfig {
  model: string;
  baseUrl: string;
  authFile: string | null;
  reasoningEffort: string | null;
  originator: string;
  proxyUrl: string | null;
}

export const modelCodexSubscription = definePlugin<ModelCodexSubscriptionConfig>({
  name: 'model-codex-subscription',
  provides: ['model'],
  resolveConfig(raw) {
    const config = configObject('model-codex-subscription', raw);
    const model = typeof config.model === 'string' && config.model.trim() !== '' ? config.model.trim() : DEFAULT_CODEX_MODEL;
    const baseUrl = typeof config.baseUrl === 'string' && config.baseUrl.trim() !== '' ? config.baseUrl.trim() : CODEX_DEFAULT_BASE_URL;
    const authFile = typeof config.authFile === 'string' && config.authFile.trim() !== '' ? config.authFile.trim() : null;
    const reasoningEffort = typeof config.reasoningEffort === 'string' && config.reasoningEffort.trim() !== '' ? config.reasoningEffort.trim() : null;
    const originator = typeof config.originator === 'string' && config.originator.trim() !== '' ? config.originator.trim() : 'codex_cli_rs';
    const proxyUrl = typeof config.proxyUrl === 'string' && config.proxyUrl.trim() !== '' ? config.proxyUrl.trim() : null;
    return { model, baseUrl, authFile, reasoningEffort, originator, proxyUrl };
  },
  apply(ctx, config) {
    ctx.provide('model', new CodexSubscriptionProvider({
      model: config.model,
      baseUrl: config.baseUrl,
      ...(config.authFile === null ? {} : { authFile: config.authFile }),
      reasoningEffort: config.reasoningEffort,
      originator: config.originator,
      fetch: createCodexProxyFetch(config.proxyUrl ?? undefined),
    }));
  },
});

export interface CodexSourceConfig {
  authFile: string | null;
  baseUrl: string;
  clientVersion: string;
  proxyUrl: string | null;
}

/** ModelSource that lists every Codex model the subscription account can access. */
export const codexModelSource = definePlugin<CodexSourceConfig>({
  name: 'model-codex-source',
  description: 'Discovers the Codex subscription model catalog for /model.',
  provides: ['modelSource'],
  resolveConfig(raw) {
    const config = configObject('model-codex-source', raw);
    return {
      authFile: typeof config.authFile === 'string' && config.authFile.trim() !== '' ? config.authFile.trim() : null,
      baseUrl: typeof config.baseUrl === 'string' && config.baseUrl.trim() !== '' ? config.baseUrl.trim() : CODEX_DEFAULT_BASE_URL,
      clientVersion: typeof config.clientVersion === 'string' && config.clientVersion.trim() !== '' ? config.clientVersion.trim() : DEFAULT_CODEX_CLIENT_VERSION,
      proxyUrl: typeof config.proxyUrl === 'string' && config.proxyUrl.trim() !== '' ? config.proxyUrl.trim() : null,
    };
  },
  apply(ctx, config) {
    // The Codex-only proxy (env > [codex] proxy_url > global) applies to both
    // the catalog fetch and the streaming provider above.
    const proxyFetch = createCodexProxyFetch(config.proxyUrl ?? undefined);

    const fetchModels = async (): Promise<DiscoveredModel[]> => {
      const models = await retryWithBackoff(
        () => listCodexModels({
          ...(config.authFile === null ? {} : { authFile: config.authFile }),
          baseUrl: config.baseUrl,
          clientVersion: config.clientVersion,
          fetchImpl: proxyFetch,
        }),
        { retries: modelRetryCount(), baseDelayMs: 250, maxDelayMs: 4000 },
      );
      return models.map((m) => ({
        name: modelKeyFor('codex', m.id),
        provider: 'codex',
        description: m.displayName ?? m.id,
        contextWindow: m.contextWindow && m.contextWindow > 0 ? m.contextWindow : 128000,
        info: {
          id: m.id,
          ...(m.displayName === undefined ? {} : { displayName: m.displayName }),
          ...(m.effortLevels === undefined ? {} : { effortLevels: m.effortLevels }),
        },
        plugin: modelCodexSubscription,
        config: {
          model: m.id,
          baseUrl: config.baseUrl,
          ...(config.authFile === null ? {} : { authFile: config.authFile }),
          // The selected model is reopened from this config; without the proxy
          // it would bypass [codex].proxy_url and fail on restricted networks.
          ...(config.proxyUrl === null ? {} : { proxyUrl: config.proxyUrl }),
        },
      }));
    };

    const source: ModelSource = {
      async list(): Promise<DiscoveredModel[]> {
        try {
          return await fetchModels();
        } catch {
          // Discovery fails soft: an offline/expired subscription must not block startup.
          return [];
        }
      },
      async listReports(): Promise<ModelProviderReport[]> {
        try {
          return [{ provider: 'codex', models: await fetchModels() }];
        } catch (error) {
          return [{
            provider: 'codex',
            models: [],
            error: error instanceof Error && error.message ? error.message : String(error),
          }];
        }
      },
    };
    ctx.provide('modelSource', source);
  },
});
