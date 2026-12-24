import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Scope } from '@unagent/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import { createSessionCatalogResolver } from '../src/session-catalog.ts';
import { BUILTIN_PLUGINS } from '../src/profile.ts';
import { applyEnvOverrides, loadSettings } from '../src/settings.ts';
import type { ModelDiscovery } from '../src/session-models.ts';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const MODEL = '[model]\nbase_url = "https://example.test"\nmodel = "m"\napi_key = "sk-test"\n';

const write = (dir: string, body: string) => writeFile(join(dir, 'settings.toml'), body, 'utf8');

describe('createSessionCatalogResolver', () => {
  it('builds a catalog from fresh presets and caches by fingerprint', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'unagent-catalog-'));
    dirs.push(dir);
    const file = join(dir, 'settings.toml');
    await write(
      dir,
      `${MODEL}
[presets.reviewer]
description = "Reviews changes"
prompt = "Be concise."
`,
    );

    const resolve = createSessionCatalogResolver(file);
    const scope = new Scope('root').fork('s1');

    const first = await resolve({ scope });
    expect(first?.view.presets.map((p) => p.name)).toEqual(['reviewer']);

    // Same file -> cached instance.
    const second = await resolve({ scope });
    expect(second).toBe(first);

    // New preset -> rebuilt with the fresh entry.
    await write(
      dir,
      `${MODEL}
[presets.reviewer]
description = "Reviews changes"

[presets.implementer]
description = "Implements"
`,
    );
    const third = await resolve({ scope });
    expect(third).not.toBe(first);
    expect(third?.view.presets.map((p) => p.name).sort()).toEqual(['implementer', 'reviewer']);
  });

  it('uses the single current model as a catalog entry so start_agent stays available', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'unagent-catalog-'));
    dirs.push(dir);
    const file = join(dir, 'settings.toml');
    await write(dir, MODEL);
    const resolve = createSessionCatalogResolver(file);
    const catalog = await resolve({ scope: new Scope('root').fork('s') });
    expect(catalog?.view.models.map((model) => model.name)).toContain('default');
  });

  it('fails closed on an invalid preset reference', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'unagent-catalog-'));
    dirs.push(dir);
    const file = join(dir, 'settings.toml');
    await write(
      dir,
      `${MODEL}
[presets.broken]
description = "bad"
model = "does-not-exist"
`,
    );
    const resolve = createSessionCatalogResolver(file);
    await expect(resolve({ scope: new Scope('root').fork('s') })).rejects.toThrow();
  });

  const discoveryFor = async (file: string, models: unknown[], fail = false): Promise<ModelDiscovery> => ({
    readSettings: async () => {
      const loaded = await loadSettings(file);
      return loaded.status === 'loaded' ? applyEnvOverrides(loaded.settings, process.env) : undefined;
    },
    discover: async () => {
      if (fail) throw new Error('endpoint down');
      return models as never;
    },
    statuses: () => [],
    snapshotModels: () => models as never,
    ensure: async () => undefined,
    refreshProvider: async () => ({ name: 'test', state: 'ready' as const, modelCount: 0 }),
  });

  it('merges discovered models so start_agent can compose them', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'unagent-catalog-'));
    dirs.push(dir);
    const file = join(dir, 'settings.toml');
    await write(
      dir,
      `${MODEL}
[presets.reviewer]
description = "Reviews changes"
prompt = "Be concise."
`,
    );
    const discovery = await discoveryFor(file, [
      {
        name: 'discovered-alpha',
        provider: 'relay',
        description: 'Discovered model',
        contextWindow: 128_000,
        plugin: BUILTIN_PLUGINS['model-openai-compat'],
        config: { baseUrl: 'https://example.test/v1', model: 'dm-id', apiKey: 'sk-test' },
      },
    ]);
    const resolve = createSessionCatalogResolver(file, discovery);
    const prepared = await resolve({ scope: new Scope('root').fork('s') });
    const names = prepared?.view.models.map((model) => model.name) ?? [];
    expect(names).toContain('discovered-alpha');
    expect(prepared?.view.models.find((model) => model.name === 'discovered-alpha')?.model).toBeTruthy();
    // The preset still resolves.
    expect(prepared?.view.presets.map((preset) => preset.name)).toEqual(['reviewer']);
  });

  it('degrades to the explicit catalog when discovery fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'unagent-catalog-'));
    dirs.push(dir);
    const file = join(dir, 'settings.toml');
    await write(
      dir,
      `${MODEL}
[presets.reviewer]
description = "Reviews changes"
`,
    );
    const discovery = await discoveryFor(file, [], true);
    const resolve = createSessionCatalogResolver(file, discovery);
    const prepared = await resolve({ scope: new Scope('root').fork('s') });
    expect(prepared?.view.presets.map((preset) => preset.name)).toEqual(['reviewer']);
  });
});
