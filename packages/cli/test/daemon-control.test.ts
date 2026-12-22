import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runDaemonCommand, type DaemonControlRuntime } from '../src/daemon-control.ts';

const dirs: string[] = [];
const tempHome = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'unagent-cli-control-'));
  dirs.push(dir);
  return dir;
};

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const child = (): DaemonControlRuntime extends { spawnDaemon?: (...args: never[]) => infer C } ? C : never => {
  const emitter = new EventEmitter();
  return Object.assign(emitter, { unref: vi.fn() }) as never;
};

const runtime = (home: string, overrides: Partial<DaemonControlRuntime> = {}): DaemonControlRuntime => ({
  env: { ...process.env, UNAGENT_HOME: home },
  daemonEntry: '/tmp/fake-daemon.mjs',
  log: () => undefined,
  ...overrides,
});

describe('unagent daemon control', () => {
  it('stop succeeds when no daemon is listening', async () => {
    const home = await tempHome();
    const shutdown = vi.fn();
    const code = await runDaemonCommand('stop', {}, runtime(home, {
      canConnect: async () => false,
      shutdown,
    }));
    expect(code).toBe(0);
    expect(shutdown).not.toHaveBeenCalled();
  });

  it('does not force past attached clients and reports the rejection', async () => {
    const home = await tempHome();
    const spawnDaemon = vi.fn();
    const code = await runDaemonCommand('stop', {}, runtime(home, {
      canConnect: async () => true,
      shutdown: async () => ({ accepted: false, activeTurns: 0, attachedClients: 2 }),
      spawnDaemon,
    }));
    expect(code).toBe(1);
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('start launches the daemon when nothing is listening', async () => {
    const home = await tempHome();
    const socket = join(home, 'custom.sock');
    const entry = join(home, 'daemon.mjs');
    await writeFile(entry, '');
    const spawnDaemon = vi.fn(() => child());
    let firstCheck = true;
    const code = await runDaemonCommand('start', { socket, dataDir: join(home, 'data') }, runtime(home, {
      daemonEntry: entry,
      canConnect: async () => {
        if (firstCheck) {
          firstCheck = false;
          return false;
        }
        return true;
      },
      spawnDaemon,
    }));
    expect(code).toBe(0);
    expect(spawnDaemon).toHaveBeenCalledWith(entry, [
      '--socket', socket,
      '--data-dir', join(home, 'data'),
    ], expect.objectContaining({ UNAGENT_HOME: home }));
  });

  it('start is idempotent when the daemon is already listening', async () => {
    const home = await tempHome();
    const spawnDaemon = vi.fn(() => child());
    const log = vi.fn();
    const code = await runDaemonCommand('start', {}, runtime(home, {
      canConnect: async () => true,
      spawnDaemon,
      log,
    }));
    expect(code).toBe(0);
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('unagent daemon is already running');
  });

  it('restart waits for shutdown and starts with the selected socket and data dir', async () => {
    const home = await tempHome();
    const socket = join(home, 'custom.sock');
    let listening = true;
    const checks = [true, false, true];
    const spawnDaemon = vi.fn(() => child());
    const entry = join(home, 'daemon.mjs');
    await writeFile(entry, '');
    const shutdown = vi.fn(async () => {
      listening = false;
      return { accepted: true, activeTurns: 0, attachedClients: 1 };
    });
    const code = await runDaemonCommand('restart', { socket, dataDir: join(home, 'data'), force: true }, runtime(home, {
      daemonEntry: entry,
      canConnect: async () => checks.shift() ?? listening,
      shutdown,
      spawnDaemon,
      now: () => 0,
      sleep: async () => undefined,
    }));
    expect(code).toBe(0);
    expect(shutdown).toHaveBeenCalledWith(socket, true);
    expect(spawnDaemon).toHaveBeenCalledWith(entry, [
      '--socket', socket,
      '--data-dir', join(home, 'data'),
    ], expect.objectContaining({ UNAGENT_HOME: home }));
  });
});
