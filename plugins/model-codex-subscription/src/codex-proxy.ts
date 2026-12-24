import { fetch as undiciFetch, ProxyAgent } from 'undici';

/** Codex-specific proxy override. Higher precedence than `[codex] proxy_url`. */
export const CODEX_PROXY_ENV = 'UNAGENT_CODEX_PROXY';

/** Normalize a Codex proxy value; a bare `host:port` is treated as HTTP. */
export const normalizeCodexProxyUrl = (
  value?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null => {
  const raw = (value ?? env[CODEX_PROXY_ENV] ?? '').trim();
  if (!raw) return null;
  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(raw);
  const candidate = hasScheme ? raw : `http://${raw}`;
  const url = new URL(candidate);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`model-codex-subscription: unsupported proxy protocol ${url.protocol}; use an http:// or https:// proxy`);
  }
  return url.toString();
};

/** Resolve the effective Codex-only proxy: env override first, then settings. */
export const resolveCodexProxyUrl = (
  configuredProxyUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null => normalizeCodexProxyUrl(env[CODEX_PROXY_ENV]) ?? normalizeCodexProxyUrl(configuredProxyUrl, env);

let cachedAgent: { url: string; agent: ProxyAgent } | undefined;

const getAgent = (proxyUrl: string): ProxyAgent => {
  if (cachedAgent === undefined || cachedAgent.url !== proxyUrl) {
    void cachedAgent?.agent.close().catch(() => undefined);
    cachedAgent = { url: proxyUrl, agent: new ProxyAgent(proxyUrl) };
  }
  return cachedAgent.agent;
};

/** Test hook to drop the cached agent between cases. */
export const resetCodexProxyAgent = (): void => {
  void cachedAgent?.agent.close().catch(() => undefined);
  cachedAgent = undefined;
};

/**
 * Fetch wrapper used only by the Codex subscription plugin (responses stream,
 * OAuth refresh and model catalog).
 *
 * With no Codex-specific proxy it calls the global `fetch` unchanged, which
 * honors the daemon's global proxy dispatcher/environment. When a Codex proxy is
 * configured (via `UNAGENT_CODEX_PROXY` or `[codex] proxy_url`), the request is
 * given a dedicated undici `ProxyAgent`, so the Codex proxy takes precedence
 * over the global proxy for Codex traffic only. It goes through undici's own
 * `fetch`: the one built into Node may reject an agent of another undici version.
 */
export const createCodexProxyFetch = (configuredProxyUrl?: string): typeof fetch => {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const proxyUrl = resolveCodexProxyUrl(configuredProxyUrl);
    if (proxyUrl === null) return fetch(input, init);
    const proxiedInit = { ...init, dispatcher: getAgent(proxyUrl) };
    return (undiciFetch as unknown as typeof fetch)(input, proxiedInit as unknown as RequestInit);
  }) as typeof fetch;
};
