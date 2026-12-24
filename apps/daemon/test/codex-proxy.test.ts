import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Scope, loadPlugins } from '@unagent/kernel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultProfile, discoveryPluginEntries, discoveryProviderEntry } from '../src/profile.ts';
import { parseSettings } from '../src/settings.ts';

vi.mock('undici', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    fetch: vi.fn(async () => Response.json({
      models: [{ slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra' }],
    })),
  };
});

const dirs: string[] = [];
const oldCodexHome = process.env.CODEX_HOME;
afterEach(async () => {
  process.env.CODEX_HOME = oldCodexHome;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const BASE = `[models.main]
base_url = "https://main.example/v1"
api_key = "sk-test"
model = "main"
[selected_model]
name = "main"
`;

describe('[codex] proxy_url', () => {
  it('parses and normalizes a Codex-only proxy', () => {
    const parsed = parseSettings('/tmp/settings.toml', '[codex]\nproxy_url = "127.0.0.1:1086"\n' + BASE, process.env);
    expect(parsed.codexProxyUrl).toBe('http://127.0.0.1:1086/');
  });

  it('accepts an explicit http(s) URL and leaves it canonical', () => {
    const parsed = parseSettings('/tmp/settings.toml', '[codex]\nproxy_url = "http://proxy.example:8080"\n' + BASE, process.env);
    expect(parsed.codexProxyUrl).toBe('http://proxy.example:8080/');
  });

  it('injects the proxy into every Codex model plugin config in memory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-proxy-cfg-')); dirs.push(dir);
    await writeFile(join(dir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'x' } }));
    process.env.CODEX_HOME = dir;
    const toml = `[codex]
proxy_url = "http://127.0.0.1:1086"
[models.codex]
plugin = "model-codex-subscription"
model = "gpt-5.6-sol"
[selected_model]
name = "codex"
`;
    const parsed = parseSettings(join(dir, 'settings.toml'), toml, process.env);
    expect(parsed.codexProxyUrl).toBe('http://127.0.0.1:1086/');
    const codexModels = parsed.models.filter((m) => m.plugin === 'model-codex-subscription');
    expect(codexModels.length).toBeGreaterThan(0);
    for (const model of codexModels) expect(model.config).toMatchObject({ proxyUrl: 'http://127.0.0.1:1086/' });

    // The main model plugin profile carries it too.
    const profile = defaultProfile('/data', parsed);
    const mainCodex = profile.filter((entry) => entry.plugin.name === 'model-codex-subscription');
    expect(mainCodex).toHaveLength(1);
    expect(mainCodex[0]?.config).toMatchObject({ proxyUrl: 'http://127.0.0.1:1086/' });

    // The catalog discovery source carries it as well.
    const source = discoveryPluginEntries('/data', parsed)
      .find((entry) => entry.plugin.name === 'model-codex-source');
    expect(source?.config).toMatchObject({ proxyUrl: 'http://127.0.0.1:1086/' });
  });

  it('keeps the proxy on discovered models that /model can reopen', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-proxy-discovery-')); dirs.push(dir);
    await writeFile(join(dir, 'auth.json'), JSON.stringify({
      tokens: { access_token: 'access', refresh_token: 'refresh', account_id: 'acct' },
    }));
    process.env.CODEX_HOME = dir;
    const parsed = parseSettings(join(dir, 'settings.toml'), `[codex]
proxy_url = "http://proxy.example:8118"
` + BASE, process.env);

    const entry = discoveryProviderEntry('/data', parsed, 'codex');
    expect(entry?.config).toMatchObject({ proxyUrl: 'http://proxy.example:8118/' });

    const entries = discoveryPluginEntries('/data', parsed);
    const scope = new Scope('codex-proxy-discovery');
    try {
      await loadPlugins(scope, entries);
      const source = scope.get('modelSource') as { list: () => Promise<Array<{ name: string; config?: { proxyUrl?: string } }>> };
      const models = await source.list();
      const codexModel = models.find((model) => model.name === 'codex/gpt-6.3-astra');
      expect(codexModel?.config).toMatchObject({ proxyUrl: 'http://proxy.example:8118/' });
    } finally {
      await scope.dispose();
    }
  });

  it('coexists with auto_detect=false and still exposes the proxy', () => {
    const parsed = parseSettings('/tmp/settings.toml', '[codex]\nauto_detect = false\nproxy_url = "http://proxy:3128"\n' + BASE, process.env);
    expect(parsed.codexAutoDetect).toBe(false);
    expect(parsed.codexProxyUrl).toBe('http://proxy:3128/');
  });

  it('omits codexProxyUrl when unset so Codex inherits the global proxy', () => {
    const parsed = parseSettings('/tmp/settings.toml', '[codex]\nauto_detect = true\n' + BASE, process.env);
    expect(parsed.codexProxyUrl).toBeUndefined();
    expect(parsed.models.every((m) => m.plugin !== 'model-codex-subscription' || m.config.proxyUrl === undefined)).toBe(true);
  });

  it('rejects empty or non-string proxy_url', () => {
    expect(() => parseSettings('/tmp/settings.toml', '[codex]\nproxy_url = ""\n' + BASE, process.env))
      .toThrow('codex.proxy_url must be a non-empty string');
    expect(() => parseSettings('/tmp/settings.toml', '[codex]\nproxy_url = 8080\n' + BASE, process.env))
      .toThrow('codex.proxy_url must be a non-empty string');
  });

  it('rejects unsupported proxy protocols', () => {
    expect(() => parseSettings('/tmp/settings.toml', '[codex]\nproxy_url = "socks5://127.0.0.1:1080"\n' + BASE, process.env))
      .toThrow(/unsupported proxy protocol/);
  });

  it('still rejects unknown [codex] keys', () => {
    expect(() => parseSettings('/tmp/settings.toml', '[codex]\nproxy = "http://x:1"\n' + BASE, process.env))
      .toThrow('[codex].proxy is not a known key');
  });
});
