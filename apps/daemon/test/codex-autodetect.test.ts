import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { discoveryPluginEntries } from '../src/profile.ts';
import { loadSettings, parseSettings, type Settings } from '../src/settings.ts';

const dirs: string[] = [];
const oldCodexHome = process.env.CODEX_HOME;
afterEach(async () => {
  process.env.CODEX_HOME = oldCodexHome;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const settings = { selectedModel: 'm', models: [{ name: 'm', plugin: 'model-openai-compat', config: {} }], providers: [] } as unknown as Settings;

describe('codex auto-discovery', () => {
  it('adds the codex source when CODEX_HOME/auth.json exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-home-')); dirs.push(dir);
    await writeFile(join(dir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'x', refresh_token: 'r' } }));
    process.env.CODEX_HOME = dir;
    const entries = discoveryPluginEntries('/data', settings);
    expect(entries.some((e) => (e.plugin as { name?: string }).name === 'model-codex-source')).toBe(true);
  });

  it('resolves a persisted provider+model selection on restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-restart-')); dirs.push(dir);
    await writeFile(join(dir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'x', refresh_token: 'r' } }));
    process.env.CODEX_HOME = dir;
    const toml = '[selected_model]\nprovider = "codex"\nmodel = "gpt-5.6-sol"\n';
    const parsed = parseSettings('/tmp/settings.toml', toml, process.env);
    expect(parsed.selectedModel).toBe('gpt-5-6-sol');
    expect((parsed.providers ?? []).some((p) => p.name === 'codex' && p.plugin === 'model-codex-subscription' && p.discover === false)).toBe(true);
    expect(parsed.models.some((m) => m.name === 'gpt-5-6-sol' && m.plugin === 'model-codex-subscription')).toBe(true);
  });

  it('auto-selects a default codex model for a pristine first-run template', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-pristine-')); dirs.push(dir);
    await writeFile(join(dir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'x', refresh_token: 'r' } }));
    process.env.CODEX_HOME = dir;
    const parsed = parseSettings('/tmp/settings.toml', '# only comments\n', process.env);
    expect(parsed.selectedModel).toBe('gpt-5-6-sol');
    expect(parsed.models.some((m) => m.name === 'gpt-5-6-sol' && m.plugin === 'model-codex-subscription')).toBe(true);
  });

  it('loadSettings skips setup for a fresh install with codex login', async () => {
    const home = await mkdtemp(join(tmpdir(), 'codex-home-')); dirs.push(home);
    await writeFile(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'x', refresh_token: 'r' } }));
    process.env.CODEX_HOME = home;
    const root = await mkdtemp(join(tmpdir(), 'unagent-fresh-')); dirs.push(root);
    const result = await loadSettings(join(root, 'settings.toml'));
    expect(result.status).toBe('loaded');
    if (result.status !== 'loaded') throw new Error('expected loaded');
    expect(result.settings.selectedModel).toBe('gpt-5-6-sol');
  });

  it('omits the codex source without a login file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-empty-')); dirs.push(dir);
    process.env.CODEX_HOME = dir;
    const entries = discoveryPluginEntries('/data', settings);
    expect(entries.some((e) => (e.plugin as { name?: string }).name === 'model-codex-source')).toBe(false);
  });
});