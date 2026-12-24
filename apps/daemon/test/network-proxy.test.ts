import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { readNetworkSettings } from '../src/network-settings.ts';
import { normalizeProxyUrl, resolveNetworkProxy } from '../src/network-proxy.ts';

describe('proxy URL normalization', () => {
  it('accepts bare host:port and adds http', () => {
    expect(normalizeProxyUrl('127.0.0.1:1086')).toBe('http://127.0.0.1:1086/');
  });

  it('accepts explicit http proxy', () => {
    expect(normalizeProxyUrl('http://proxy.example:8080')).toBe('http://proxy.example:8080/');
  });

  it('rejects unsupported protocols', () => {
    expect(() => normalizeProxyUrl('socks5://proxy.example:1080')).toThrow(/unsupported proxy protocol/);
  });
});

describe('resolveNetworkProxy', () => {
  it('prefers environment proxy over settings', () => {
    const resolved = resolveNetworkProxy(
      { proxyUrl: 'http://settings-proxy:8080', noProxy: ['.example.com'] },
      { HTTPS_PROXY: 'http://env-proxy:9090' },
    );
    expect(resolved.source).toBe('env');
    expect(resolved.proxyUrl).toBe('http://env-proxy:9090/');
    expect(resolved.noProxy).toContain('localhost');
  });

  it('falls back to settings when no environment proxy exists', () => {
    const resolved = resolveNetworkProxy(
      { proxyUrl: 'http://settings-proxy:8080', noProxy: ['.byted.org'] },
      {},
    );
    expect(resolved.source).toBe('settings');
    expect(resolved.proxyUrl).toBe('http://settings-proxy:8080/');
    expect(resolved.noProxy).toEqual(expect.arrayContaining(['127.0.0.1', '.byted.org']));
  });

  it('returns no proxy when neither source is configured', () => {
    const resolved = resolveNetworkProxy(undefined, {});
    expect(resolved.source).toBe('none');
    expect(resolved.proxyUrl).toBeNull();
  });

  it('supports lowercase environment variables', () => {
    const resolved = resolveNetworkProxy(undefined, { https_proxy: 'http://lower-proxy:8080' });
    expect(resolved.source).toBe('env');
    expect(resolved.proxyUrl).toBe('http://lower-proxy:8080/');
  });
});

describe('readNetworkSettings', () => {
  it('parses snake_case network settings', () => {
    expect(readNetworkSettings('settings.toml', {
      proxy_url: 'http://127.0.0.1:1086',
      no_proxy: ['localhost', '.byted.org'],
    })).toEqual({
      proxyUrl: 'http://127.0.0.1:1086',
      noProxy: ['localhost', '.byted.org'],
    });
  });

  it('defaults no_proxy to empty and rejects invalid proxy_url', () => {
    expect(readNetworkSettings('settings.toml', {})).toEqual({ noProxy: [] });
    expect(() => readNetworkSettings('settings.toml', { proxy_url: '' })).toThrow(/proxy_url/);
    expect(() => readNetworkSettings('settings.toml', { no_proxy: 'localhost' })).toThrow(/no_proxy/);
  });
});

describe('applyNetworkProxy', () => {
  it('writes resolved settings proxy into process environment', async () => {
    const { applyNetworkProxy } = await import('../src/apply-network-proxy.ts');
    delete process.env.HTTPS_PROXY;
    delete process.env.HTTP_PROXY;
    applyNetworkProxy(resolveNetworkProxy({ proxyUrl: 'http://127.0.0.1:1086', noProxy: ['.example.com'] }, {}));
    expect(process.env.HTTPS_PROXY).toBe('http://127.0.0.1:1086/');
    expect(process.env.HTTP_PROXY).toBe('http://127.0.0.1:1086/');
    expect(process.env.NO_PROXY).toContain('.example.com');
  });

  it('sends global fetch requests through the proxy', async () => {
    const seen: string[] = [];
    const proxy = createServer((request, response) => {
      seen.push(request.url ?? '');
      response.end('from the proxy');
    });
    proxy.on('connect', (request, socket) => {
      seen.push(request.url ?? '');
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const { port } = proxy.address() as AddressInfo;
    const source = new URL('../src/apply-network-proxy.ts', import.meta.url).href;
    // The proxy applies to a whole process, so a child process sets it.
    const script = `
      const { applyNetworkProxy } = await import(${JSON.stringify(source)});
      applyNetworkProxy({ proxyUrl: 'http://127.0.0.1:${port}', noProxy: ['localhost'], source: 'settings' });
      await fetch('http://service.invalid/models').catch(() => undefined);
    `;
    try {
      await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', script], { timeout: 20_000 });
      expect(seen.join()).toContain('service.invalid');
    } finally {
      proxy.closeAllConnections();
      proxy.close();
    }
  }, 30_000);
});
