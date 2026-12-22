import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CODEX_PROXY_ENV,
  createCodexProxyFetch,
  normalizeCodexProxyUrl,
  resetCodexProxyAgent,
  resolveCodexProxyUrl,
} from '../src/codex-proxy.ts';

const servers: Server[] = [];
const oldEnv = process.env[CODEX_PROXY_ENV];
afterEach(async () => {
  if (oldEnv === undefined) delete process.env[CODEX_PROXY_ENV];
  else process.env[CODEX_PROXY_ENV] = oldEnv;
  resetCodexProxyAgent();
  vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});

const listen = (server: Server): Promise<number> => new Promise((resolve) => {
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    resolve(typeof address === 'object' && address !== null ? address.port : 0);
  });
});

/** Minimal forward proxy that tunnels CONNECT to a local upstream. */
const startConnectProxy = async (): Promise<{ port: number; connects: string[] }> => {
  const connects: string[] = [];
  const proxy = createServer();
  proxy.on('connect', (req, clientSocket, head) => {
    const target = req.url ?? '';
    connects.push(target);
    const [host, portText] = target.split(':');
    if (!host || !portText) {
      clientSocket.destroy();
      return;
    }
    const serverSocket = connect(Number(portText), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      serverSocket.pipe(clientSocket);
      clientSocket.pipe(serverSocket);
      if (head && head.length > 0) serverSocket.write(head);
    });
    serverSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => serverSocket.destroy());
  });
  servers.push(proxy);
  return { port: await listen(proxy), connects };
};

describe('normalizeCodexProxyUrl', () => {
  it('normalizes bare host:port and reads the env variable', () => {
    expect(normalizeCodexProxyUrl('127.0.0.1:1086', {})).toBe('http://127.0.0.1:1086/');
    expect(normalizeCodexProxyUrl(undefined, { [CODEX_PROXY_ENV]: 'http://proxy.example:8080' })).toBe(
      'http://proxy.example:8080/',
    );
    expect(normalizeCodexProxyUrl('   ', {})).toBeNull();
  });

  it('rejects unsupported proxy protocols', () => {
    expect(() => normalizeCodexProxyUrl('socks5://127.0.0.1:1080', {})).toThrow(/unsupported proxy protocol/);
  });
});

describe('resolveCodexProxyUrl precedence', () => {
  it('prefers UNAGENT_CODEX_PROXY over [codex] proxy_url', () => {
    const env = { [CODEX_PROXY_ENV]: 'http://env-proxy:1' };
    expect(resolveCodexProxyUrl('http://settings-proxy:2', env)).toBe('http://env-proxy:1/');
  });

  it('falls back to the configured URL when the env var is absent', () => {
    expect(resolveCodexProxyUrl('127.0.0.1:1086', {})).toBe('http://127.0.0.1:1086/');
    expect(resolveCodexProxyUrl(undefined, {})).toBeNull();
  });
});

describe('createCodexProxyFetch', () => {
  it('calls global fetch without a dispatcher when no Codex proxy is set', async () => {
    const fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    await createCodexProxyFetch(undefined)('https://chatgpt.com/codex/models');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0] as unknown[] | undefined;
    const init = call?.[1] as { dispatcher?: unknown } | undefined;
    expect(init?.dispatcher).toBeUndefined();
  });

  it('attaches a proxy dispatcher when the env var is set', async () => {
    process.env[CODEX_PROXY_ENV] = 'http://127.0.0.1:1086';
    const fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    await createCodexProxyFetch()('https://chatgpt.com/codex/models');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0] as unknown[] | undefined;
    const init = call?.[1] as { dispatcher?: unknown } | undefined;
    expect(init?.dispatcher).toBeDefined();
  });

  it('tunnels requests through the configured proxy end to end', async () => {
    const upstream = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
    servers.push(upstream);
    const upstreamPort = await listen(upstream);

    const { port: proxyPort, connects } = await startConnectProxy();
    const fetchImpl = createCodexProxyFetch(`http://127.0.0.1:${proxyPort}`);

    const response = await fetchImpl(`http://127.0.0.1:${upstreamPort}/codex/models?client_version=1`, {
      headers: { authorization: 'Bearer token' },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, path: '/codex/models?client_version=1' });
    expect(connects).toContain(`127.0.0.1:${upstreamPort}`);
  });
});
