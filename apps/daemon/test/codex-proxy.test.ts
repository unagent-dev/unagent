import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultProfile, discoveryPluginEntries } from '../src/profile.ts';
import { parseSettings } from '../src/settings.ts';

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
