import { existsSync } from 'node:fs';
import { CODEX_DEFAULT_BASE_URL, DEFAULT_CODEX_MODEL, defaultCodexAuthPath } from '@unagent/plugin-model-codex-subscription';

export const CODEX_PROVIDER_NAME = 'codex';

export const hasCodexLogin = (env: NodeJS.ProcessEnv = process.env): boolean => existsSync(defaultCodexAuthPath(env));

/**
 * Zero-config Codex subscription support.
 *
 * When a local `codex login` exists and the operator has not defined their own
 * `[providers.codex]`, inject an in-memory provider so a model discovered via
 * `/codex/models` can be persisted as `[selected_model] provider = "codex"`
 * + model id and resolved on the next start. This is memory-only: it is never
 * written back to settings.toml, and `discover = false` keeps the generic HTTP
 * discovery path off the non-standard Codex endpoint (the codex ModelSource
 * handles catalog discovery instead). A pristine first-run template (no
 * `[models]` and no `[selected_model]`) additionally gets a default Codex
 * selection so a logged-in user lands in the app instead of the setup wizard;
 * `/model` lists the account's actual accessible slugs.
 */
export const injectAutoCodexProvider = (root: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> => {
  const existing = root.providers;
  const hasCodexProvider = typeof existing === 'object' && existing !== null && !Array.isArray(existing)
    && CODEX_PROVIDER_NAME in (existing as Record<string, unknown>);
  if (!hasCodexLogin(env)) return root;
  if (!hasCodexProvider) {
    const providers: Record<string, unknown> = typeof existing === 'object' && existing !== null && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
    providers[CODEX_PROVIDER_NAME] = {
      plugin: 'model-codex-subscription',
      base_url: CODEX_DEFAULT_BASE_URL,
      discover: false,
    };
    root.providers = providers;
  }
  const pristine = root.selected_model === undefined && root.models === undefined;
  if (pristine) root.selected_model = { provider: CODEX_PROVIDER_NAME, model: DEFAULT_CODEX_MODEL };
  return root;
};
