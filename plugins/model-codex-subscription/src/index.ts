import { configObject, definePlugin, modelNameFor, type DiscoveredModel, type ModelSource } from '@unagent/contracts';
import { CODEX_DEFAULT_BASE_URL } from './codex-auth.ts';
import { DEFAULT_CODEX_CLIENT_VERSION, listCodexModels } from './codex-models.ts';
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
    return { model, baseUrl, authFile, reasoningEffort, originator };
  },
  apply(ctx, config) {
    ctx.provide('model', new CodexSubscriptionProvider({
      model: config.model,
      baseUrl: config.baseUrl,
      ...(config.authFile === null ? {} : { authFile: config.authFile }),
      reasoningEffort: config.reasoningEffort,
      originator: config.originator,
    }));
  },
});

export interface CodexSourceConfig {
  authFile: string | null;
  baseUrl: string;
  clientVersion: string;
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
    };
  },
  apply(ctx, config) {
    const source: ModelSource = {
      async list(): Promise<DiscoveredModel[]> {
        try {
          const models = await listCodexModels({
            ...(config.authFile === null ? {} : { authFile: config.authFile }),
            baseUrl: config.baseUrl,
            clientVersion: config.clientVersion,
          });
          return models.map((m) => ({
            name: modelNameFor(m.id),
            provider: 'codex',
            description: m.displayName ?? m.id,
            contextWindow: m.contextWindow && m.contextWindow > 0 ? m.contextWindow : 128000,
            info: { id: m.id, ...(m.displayName === undefined ? {} : { displayName: m.displayName }) },
            plugin: modelCodexSubscription,
            config: { model: m.id, ...(config.authFile === null ? {} : { authFile: config.authFile }) },
          }));
        } catch {
          // Discovery fails soft: an offline/expired subscription must not block startup.
          return [];
        }
      },
    };
    ctx.provide('modelSource', source);
  },
});

