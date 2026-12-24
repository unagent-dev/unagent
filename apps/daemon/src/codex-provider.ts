import { existsSync } from 'node:fs';
import { HarnessError } from '@unagent/contracts';
import { CODEX_DEFAULT_BASE_URL, DEFAULT_CODEX_MODEL, defaultCodexAuthPath } from '@unagent/plugin-model-codex-subscription';
import { normalizeProxyUrl } from './network-proxy.ts';
import type { ProviderEntry } from './provider-settings.ts';

export const CODEX_PROVIDER_NAME = 'codex';

export const hasCodexLogin = (env: NodeJS.ProcessEnv = process.env): boolean => existsSync(defaultCodexAuthPath(env));

/**
 * The built-in Codex endpoint every persisted `provider = "codex"` selection
 * resolves to. It is a selection-only fallback: it is never written into
 * `settings.providers`, so it neither registers the Codex catalog source nor
 * probes the login file. Explicit `[providers.codex]` tables replace it.
 */
export const builtinCodexProvider: ProviderEntry = {
  name: CODEX_PROVIDER_NAME,
  plugin: 'model-codex-subscription',
  baseUrl: CODEX_DEFAULT_BASE_URL,
  discover: false,
};

const failCodex = (file: string, message: string): never => {
  throw new HarnessError('config_invalid', `${file}: ${message}`);
};

const readAutoDetect = (file: string, value: unknown): boolean => {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') failCodex(file, 'codex.auto_detect must be true or false');
  return value as boolean;
};

const readProxyUrl = (file: string, table: Record<string, unknown>): string | undefined => {
  const value = table.proxy_url;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') failCodex(file, 'codex.proxy_url must be a non-empty string');
  try {
    return normalizeProxyUrl(value) ?? undefined;
  } catch (error) {
    failCodex(file, error instanceof Error ? error.message : String(error));
  }
};

/**
 * Parses `[codex]`. Accepted keys are `auto_detect` (boolean) and
 * `proxy_url` (a proxy URL). A typo in a key (e.g. `auto_detecte = false`)
 * or a wrong value type is rejected instead of being silently ignored, so an
 * operator can never believe a setting is in effect while it is not. Absent
 * `[codex]` means detection is enabled and no Codex-specific proxy is set.
 */
const readCodexTable = (file: string, raw: unknown): { autoDetect: boolean; proxyUrl?: string } => {
  if (raw === undefined) return { autoDetect: true };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) failCodex(file, '[codex] must be a table');
  const table = raw as Record<string, unknown>;
  for (const key of Object.keys(table)) {
    if (key !== 'auto_detect' && key !== 'proxy_url') {
      failCodex(file, `[codex].${key} is not a known key (expected "auto_detect" or "proxy_url")`);
    }
  }
  return { autoDetect: readAutoDetect(file, table.auto_detect), proxyUrl: readProxyUrl(file, table) };
};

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

export interface CodexDetection {
  /** `[codex] auto_detect = false`: a local Codex login is ignored unless Codex is configured explicitly. Absent means detect. */
  codexAutoDetect?: false;
  /**
   * `[codex] proxy_url`: a proxy used only for Codex traffic (responses, auth,
   * model catalog). When set it takes precedence over the global `[network]`/env
   * proxy; when absent Codex inherits the global proxy.
   */
  codexProxyUrl?: string;
}

/** Applies `[codex]` settings: auto-detect injection and the Codex-only proxy. */
export const applyCodexDetection = (file: string, root: Record<string, unknown>, env: NodeJS.ProcessEnv): CodexDetection => {
  const { autoDetect, proxyUrl } = readCodexTable(file, root.codex);
  const result: CodexDetection = {};
  if (proxyUrl !== undefined) result.codexProxyUrl = proxyUrl;
  if (!autoDetect) return { ...result, codexAutoDetect: false };
  injectAutoCodexProvider(root, env);
  return result;
};
