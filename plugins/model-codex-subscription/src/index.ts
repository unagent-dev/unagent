import { configObject, definePlugin } from '@unagent/contracts';
import { CODEX_DEFAULT_BASE_URL } from './codex-auth.ts';
import { CodexSubscriptionProvider } from './provider.ts';

export { CodexSubscriptionProvider } from './provider.ts';
export { resolveCodexAuth, defaultCodexAuthPath, CODEX_CLIENT_ID } from './codex-auth.ts';
export { buildCodexBody } from './codex-messages.ts';
export { mapCodexEvent, createCodexStreamState, closingEvents } from './codex-sse.ts';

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
