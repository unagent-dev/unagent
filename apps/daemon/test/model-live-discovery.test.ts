import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Scope } from '@unagent/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import { createModelDiscovery } from '../src/session-models.ts';

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const listen = (server: Server): Promise<number> => new Promise((resolve) => {
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    resolve(typeof address === 'object' && address !== null ? address.port : 0);
  });
});

const jsonModels = (ids: string[]) => JSON.stringify({ data: ids.map((id) => ({ id, context_window: 100_000 })) });

describe('model discovery end-to-end with real providers', () => {
  it('runs providers in parallel, retries, records status/reason and reloads one provider only', async () => {
    const flakyCalls = { models: 0 };
    const flaky = createServer((_req, res) => {
      flakyCalls.models += 1;
      if (flakyCalls.models < 3) { res.writeHead(503).end(); return; }
      res.setHeader('content-type', 'application/json');
      res.end(jsonModels(['flaky-1']));
    });
    servers.push(flaky);
    const flakyPort = await listen(flaky);

    const slowCalls = { models: 0 };
    const slow = createServer((_req, res) => {
      slowCalls.models += 1;
      setTimeout(() => {
        res.setHeader('content-type', 'application/json');
        res.end(jsonModels(['slow-1']));
      }, 120);
    });
    servers.push(slow);
    const slowPort = await listen(slow);

    const downCalls = { models: 0 };
    const down = createServer((_req, res) => {
      downCalls.models += 1;
      res.writeHead(404).end();
    });
    servers.push(down);
    const downPort = await listen(down);

    const dir = await mkdtemp(join(tmpdir(), 'model-e2e-'));
    dirs.push(dir);
    const file = join(dir, 'settings.toml');
    await writeFile(file, `
[providers.flaky]
base_url = "http://127.0.0.1:${flakyPort}/v1"
discover = true
[providers.slow]
base_url = "http://127.0.0.1:${slowPort}/v1"
discover = true
[providers.down]
base_url = "http://127.0.0.1:${downPort}/v1"
discover = true
[selected_model]
provider = "flaky"
model = "flaky-1"
`);

    const discovery = createModelDiscovery(file, dir);
    const scope = new Scope('e2e');
    try {
      const models = await discovery.discover(scope, true);
      const ids = models.map((m) => m.name);
      expect(ids).toContain('flaky/flaky-1');
      expect(ids).toContain('slow/slow-1');

      const status = new Map(discovery.statuses().map((s) => [s.name, s]));
      expect(status.get('flaky')?.state).toBe('ready');
      expect(status.get('slow')?.state).toBe('ready');
      expect(status.get('down')?.state).toBe('error');
      expect(status.get('down')?.error).toContain('404');

      // Manual reload is scoped to one provider: only `slow` is refetched.
      const flakyBefore = flakyCalls.models;
      const downBefore = downCalls.models;
      const slowBefore = slowCalls.models;
      const reloaded = await discovery.refreshProvider(scope, 'slow');
      expect(reloaded.state).toBe('ready');
      expect(slowCalls.models).toBe(slowBefore + 1);
      expect(flakyCalls.models).toBe(flakyBefore);
      expect(downCalls.models).toBe(downBefore);

      // Reloading the failing provider returns its reason without touching others.
      const downStatus = await discovery.refreshProvider(scope, 'down');
      expect(downStatus.state).toBe('error');
      expect(downStatus.error).toContain('404');
      expect(downCalls.models).toBe(downBefore + 1);
      expect(slowCalls.models).toBe(slowBefore + 1);
    } finally {
      await scope.dispose();
    }
  });
});
