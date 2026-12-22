import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installVersion, runUpdate, writeUpdateState } from '../src/update.ts';
import { detectInstallChannel, commandForVersion } from '../src/install-channel.ts';

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('install channel detection', () => {
  it('detects pnpm global shim and builds the matching update command', () => {
    const info = detectInstallChannel({ argv0: '/Users/x/Library/pnpm/bin/unagent', packageRoot: '/Users/x/Library/pnpm/global/v11/node_modules/@unagent/cli' });
    expect(info.channel).toBe('pnpm');
    expect(commandForVersion(info, '0.3.6')).toEqual({ command: 'pnpm', args: ['add', '-g', '@unagent/cli@0.3.6'] });
  });
  it('detects npm nvm global install', () => {
    const info = detectInstallChannel({ argv0: '/Users/x/.nvm/versions/node/v22/bin/unagent', packageRoot: '/Users/x/.nvm/versions/node/v22/lib/node_modules/@unagent/cli' });
    expect(info.channel).toBe('npm');
    expect(commandForVersion(info, '0.3.6').args).toContain('@unagent/cli@0.3.6');
  });
  it('detects bun install', () => {
    const info = detectInstallChannel({ argv0: '/Users/x/.bun/bin/unagent', packageRoot: '/Users/x/.bun/install/global/node_modules/@unagent/cli' });
    expect(info.channel).toBe('bun');
  });
});

describe('update installation', () => {
  it('installs via the detected package-manager callback and records state', async () => {
    const home = await mkdtemp(join(tmpdir(), 'unagent-update-'));
    dirs.push(home);
    const installed: string[] = [];
    const entry = await installVersion('9.9.9', home, { verifyPackageEntry: false, packageManagerInstall: async (version) => { installed.push(version); return join(home, 'fake-daemon.mjs'); } });
    expect(entry).toContain('fake-daemon.mjs');
    expect(installed).toEqual(['9.9.9']);
    const state = JSON.parse(readFileSync(join(home, 'update-state.json'), 'utf8'));
    expect(state).toMatchObject({ to: '9.9.9', pendingRestart: true });
  });


  it('uses the original package-manager channel by default for pnpm installs', async () => {
    const home = await mkdtemp(join(tmpdir(), 'unagent-auto-channel-')); dirs.push(home);
    let called = false;
    const result = await runUpdate({ home, version: '9.9.9', source: 'package-manager', verifyPackageEntry: false, packageManagerInstall: async () => { called = true; } });
    expect(called).toBe(true);
    expect(result.source).toBe('package-manager');
  });

  it('does not contact daemon for plain install', async () => {
    const home = await mkdtemp(join(tmpdir(), 'unagent-update-plain-'));
    dirs.push(home);
    const result = await runUpdate({ home, version: '9.9.9', source: 'package-manager', verifyPackageEntry: false, packageManagerInstall: async () => {} });
    expect(result.restarted).toBe(false);
  });

  it('writes update state for supervisor handoff', async () => {
    const home = await mkdtemp(join(tmpdir(), 'unagent-update-state-'));
    dirs.push(home);
    writeUpdateState(home, { phase: 'installed', to: '0.3.6' });
    expect(JSON.parse(readFileSync(join(home, 'update-state.json'), 'utf8'))).toMatchObject({ phase: 'installed' });
  });
});
