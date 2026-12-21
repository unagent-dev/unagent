import { CODEX_DEFAULT_BASE_URL, resolveCodexAuth } from './codex-auth.ts';

export interface CodexModelInfo {
  id: string;
  displayName?: string;
  contextWindow?: number;
}

/** A recent Codex CLI semver accepted by /codex/models; overridable via config. */
export const DEFAULT_CODEX_CLIENT_VERSION = '0.172.0';

interface ListOptions {
  authFile?: string;
  baseUrl?: string;
  clientVersion?: string;
  fetchImpl?: typeof fetch;
}

/** Fetch the account's accessible Codex model catalog. Fails soft for callers. */
export const listCodexModels = async (options: ListOptions = {}): Promise<CodexModelInfo[]> => {
  const auth = await resolveCodexAuth({
    authFile: options.authFile,
    fetchImpl: options.fetchImpl,
    persist: false,
  });
  const base = (options.baseUrl ?? CODEX_DEFAULT_BASE_URL).replace(/\/+$/, '');
  const version = options.clientVersion ?? DEFAULT_CODEX_CLIENT_VERSION;
  const url = base + '/codex/models?client_version=' + encodeURIComponent(version);
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(url, {
    headers: {
      authorization: 'Bearer ' + auth.accessToken,
      'chatgpt-account-id': auth.accountId,
      originator: 'codex_cli_rs',
    },
  });
  if (!response.ok) throw new Error('codex models ' + response.status);
  const payload = (await response.json()) as { models?: Array<{ slug?: string; id?: string; title?: string; context_window?: number }> };
  const models = Array.isArray(payload.models) ? payload.models : [];
  return models
    .map((m) => ({ id: String(m.slug ?? m.id ?? ''), displayName: m.title, contextWindow: m.context_window }))
    .filter((m) => m.id !== '');
};

