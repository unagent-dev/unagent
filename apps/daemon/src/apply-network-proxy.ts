import * as http from 'node:http';
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';
import type { ResolvedNetworkProxy } from './network-proxy.ts';

let applied = false;

/**
 * Node's own `fetch` ignores a dispatcher set by the installed undici when their
 * major versions are too far apart (Node 26), and requests then silently bypass
 * the proxy. Newer Node versions can read the proxy environment themselves.
 */
const routeGlobalFetch = (): void => {
  const { setGlobalProxyFromEnv } = http as { setGlobalProxyFromEnv?: () => unknown };
  if (setGlobalProxyFromEnv !== undefined) setGlobalProxyFromEnv();
  else setGlobalDispatcher(new EnvHttpProxyAgent());
};

/**
 * Apply the resolved proxy to Node's global fetch/undici dispatcher and the
 * process environment inherited by shell/MCP/git child processes.
 *
 * The daemon is a long-lived process, so this is intentionally startup-only.
 */
export const applyNetworkProxy = (resolved: ResolvedNetworkProxy): void => {
  if (applied || resolved.proxyUrl === null) return;
  applied = true;

  process.env.HTTP_PROXY = resolved.proxyUrl;
  process.env.HTTPS_PROXY = resolved.proxyUrl;
  process.env.http_proxy = resolved.proxyUrl;
  process.env.https_proxy = resolved.proxyUrl;
  const noProxy = resolved.noProxy.join(',');
  process.env.NO_PROXY = noProxy;
  process.env.no_proxy = noProxy;

  routeGlobalFetch();
};
