import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelSource } from '@unagent/contracts';
import { modelSourceHttp } from '../src/index.ts';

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

const bootSource = async (providers: unknown[]) => {
  const home = await mkdtemp(join(tmpdir(), 'http-source-'));
  dirs.push(home);
  const config = modelSourceHttp.resolveConfig({ home, timeoutMs: 2000, providers });
  let source: ModelSource | undefined;
  const ctx = { provide: (name: string, impl: ModelSource) => { if (name === 'modelSource') source = impl; } };
  await modelSourceHttp.apply(ctx as unknown as Parameters<typeof modelSourceHttp.apply>[0], config);
  return source!;
};

describe('model-source-http reports', () => {
  it('retries a transient 500 and reports the final failure reason', async () => {
    let flakyCalls = 0;
    const flaky = createServer((req, res) => {
      flakyCalls += 1;
      if (flakyCalls < 3) {
        res.writeHead(503).end();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'm1', context_window: 100000 }] }));
    });
    servers.push(flaky);
    const flakyPort = await listen(flaky);

    const down = createServer((_req, res) => {
      res.writeHead(404).end();
    });
    servers.push(down);
    const downPort = await listen(down);

    const source = await bootSource([
      { name: 'flaky', baseUrl: `http://127.0.0.1:${flakyPort}/v1`, contextWindow: 128000 },
      { name: 'down', baseUrl: `http://127.0.0.1:${downPort}/v1`, contextWindow: 128000 },
    ]);

    const reports = await source.listReports!();
    const byName = new Map(reports.map((report) => [report.provider, report]));
    expect(byName.get('flaky')?.models.map((m) => m.info?.id)).toEqual(['m1']);
    expect(byName.get('flaky')?.error).toBeUndefined();
    expect(byName.get('down')?.error).toContain('404');
    expect(byName.get('down')?.models).toEqual([]);
  });

  it('fetches providers concurrently', async () => {
    const slow = createServer((_req, res) => {
      setTimeout(() => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: [] }));
      }, 250);
    });
    servers.push(slow);
    const port = await listen(slow);
    const source = await bootSource([
      { name: 'a', baseUrl: `http://127.0.0.1:${port}`, path: 'slow', contextWindow: 128000 },
      { name: 'b', baseUrl: `http://127.0.0.1:${port}`, path: 'slow', contextWindow: 128000 },
    ]);
    const start = Date.now();
    const reports = await source.listReports!();
    const elapsed = Date.now() - start;
    expect(reports.map((r) => r.provider).sort()).toEqual(['a', 'b']);
    // Two 250ms fetches in parallel resolve well under the sequential 500ms.
    expect(elapsed).toBeLessThan(450);
  });
});
