import { existsSync } from 'node:fs';
import { CODEX_DEFAULT_BASE_URL, defaultCodexAuthPath } from '@unagent/plugin-model-codex-subscription';

export const CODEX_PROVIDER_NAME = 'codex';

/**
 * Zero-config Codex subscription support.
 *
 * When a local `codex login` exists and the operator has not defined their own
 * `[providers.codex]`, inject an in-memory provider so a model discovered via
 * `/codex/models` can be persisted as `[selected_model] provider = "codex"`
 * + model id and resolved on the next start. This is memory-only: it is never
 * written back to settings.toml, and `discover = false` keeps the generic HTTP
 * discovery path off the non-standard Codex endpoint (the codex ModelSource
 * handles catalog discovery instead).
 */
export const injectAutoCodexProvider = (root: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> => {
  const existing = root.providers;
  if (typeof existing === 'object' && existing !== null && !Array.isArray(existing)
    && CODEX_PROVIDER_NAME in (existing as Record<string, unknown>)) {
    return root;
  }
  if (!existsSync(defaultCodexAuthPath(env))) return root;
  const providers: Record<string, unknown> = typeof existing === 'object' && existing !== null && !Array.isArray(existing)
    ? { ...(existing as Record<string, unknown>) }
    : {};
  providers[CODEX_PROVIDER_NAME] = {
    plugin: 'model-codex-subscription',
    base_url: CODEX_DEFAULT_BASE_URL,
    discover: false,
  };
  root.providers = providers;
  return root;
};
