import { definePlugin, type DiscoveredModel } from '@unagent/contracts';
import { loadPlugins, Scope } from '@unagent/kernel';
import { describe, expect, it } from 'vitest';
import { modelSourceMulti } from '../src/model-discovery.ts';

const discovered = (name: string): DiscoveredModel => ({
  name,
  provider: 'test',
  description: name,
  contextWindow: 1000,
  plugin: definePlugin({ name: `model-${name}`, resolveConfig: () => ({}), apply() {} }),
  config: {},
});

const source = (name: string, list: () => Promise<DiscoveredModel[]>) => definePlugin({
  name: `source-${name}`,
  provides: ['modelSource'] as const,
  resolveConfig: () => ({}),
  apply(ctx) {
    ctx.provide('modelSource', { list });
  },
});

describe('model source aggregation', () => {
  it('merges catalogs and isolates a failed source', async () => {
    const scope = new Scope('test');
    try {
      await loadPlugins(scope, [{
        plugin: modelSourceMulti,
        config: {
          sources: [
            { plugin: source('broken', async () => { throw new Error('offline'); }) },
            { plugin: source('working', async () => [discovered('example-model')]) },
          ],
        },
      }]);
      await expect(scope.get('modelSource').list()).resolves.toEqual([
        expect.objectContaining({ name: 'example-model' }),
      ]);
    } finally {
      await scope.dispose();
    }
  });

  it('exposes per-source reports with failure reasons', async () => {
    const scope = new Scope('reports');
    try {
      const detailed = definePlugin({
        name: 'source-detailed',
        provides: ['modelSource'] as const,
        resolveConfig: () => ({}),
        apply(ctx) {
          ctx.provide('modelSource', {
            list: async () => [],
            listReports: async () => [
              { provider: 'ok', models: [discovered('m1')] },
              { provider: 'bad', models: [], error: 'boom' },
            ],
          });
        },
      });
      await loadPlugins(scope, [{
        plugin: modelSourceMulti,
        config: { sources: [{ plugin: detailed }] },
      }]);
      const reports = await scope.get('modelSource').listReports!();
      expect(reports.map((r) => [r.provider, r.error])).toEqual([['ok', undefined], ['bad', 'boom']]);
      expect(reports[0]?.models).toHaveLength(1);
    } finally {
      await scope.dispose();
    }
  });
});
