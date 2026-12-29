import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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
  it('keeps an npm install on npm when its bin link points at the bundled CLI', async () => {
    const root = await mkdtemp(join(tmpdir(), 'unagent-channel-'));
    dirs.push(root);
    const packageRoot = join(root, 'lib', 'node_modules', '@unagent', 'cli');
    await mkdir(join(packageRoot, 'dist'), { recursive: true });
    // The bundle names every manager in its own source; that is not a shim.
    await writeFile(join(packageRoot, 'dist', 'unagent.mjs'), "const managers = ['pnpm', 'yarn', 'bun'];\n");
    await mkdir(join(root, 'bin'), { recursive: true });
    const bin = join(root, 'bin', 'unagent');
    await symlink(join(packageRoot, 'dist', 'unagent.mjs'), bin);
    expect(detectInstallChannel({ argv0: bin, packageRoot }).channel).toBe('npm');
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

describe('latest version resolution', () => {
  it('asks the npm registry for package-manager installs and never touches GitHub', async () => {
    const home = await mkdtemp(join(tmpdir(), 'unagent-latest-registry-'));
    dirs.push(home);
    const registry = vi.fn(async () => '0.3.12');
    const github = vi.fn(async (): Promise<string> => { throw new Error('GitHub latest release failed: HTTP 403'); });
    const installed: string[] = [];
    const result = await runUpdate({
      home,
      source: 'package-manager',
      verifyPackageEntry: false,
      registryLatestVersion: registry,
      githubLatestVersion: github,
      packageManagerInstall: async (version) => { installed.push(version); },
    });
    expect(result.version).toBe('0.3.12');
    expect(installed).toEqual(['0.3.12']);
    expect(registry).toHaveBeenCalledTimes(1);
    expect(github).not.toHaveBeenCalled();
  });

  it('fails a github install when GitHub cannot resolve the latest version instead of switching channels', async () => {
    const home = await mkdtemp(join(tmpdir(), 'unagent-latest-github-error-'));
    dirs.push(home);
    const registry = vi.fn(async () => '0.3.12');
    const github = vi.fn(async (): Promise<string> => { throw new Error('GitHub latest release failed: HTTP 403'); });
    await expect(runUpdate({
      home,
      source: 'github',
      registryLatestVersion: registry,
      githubLatestVersion: github,
      githubInstall: async (version, h) => ({ entry: join(h, 'current/dist/daemon.mjs') }),
    })).rejects.toThrow('GitHub latest release failed: HTTP 403');
    expect(github).toHaveBeenCalledTimes(1);
    expect(registry).not.toHaveBeenCalled();
  });

  it('fails a package-manager install when its registry cannot resolve the latest version', async () => {
    const home = await mkdtemp(join(tmpdir(), 'unagent-latest-registry-error-'));
    dirs.push(home);
    const registry = vi.fn(async (): Promise<string> => { throw new Error('npm view @unagent/cli version exited 1: registry unreachable'); });
    const github = vi.fn(async () => '0.3.12');
    await expect(runUpdate({
      home,
      source: 'package-manager',
      verifyPackageEntry: false,
      registryLatestVersion: registry,
      githubLatestVersion: github,
      packageManagerInstall: async () => {},
    })).rejects.toThrow('registry unreachable');
    expect(registry).toHaveBeenCalledTimes(1);
    expect(github).not.toHaveBeenCalled();
  });
});
