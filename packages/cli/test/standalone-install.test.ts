import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { currentLink, githubTarballUrl, shimPath, standaloneRoot } from '../src/standalone-install.ts';
import { runUpdate } from '../src/update.ts';

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('standalone GitHub install', () => {
  it('builds release asset URL', () => {
    expect(githubTarballUrl('0.3.6')).toBe('https://github.com/unagent-dev/unagent/releases/download/v0.3.6/unagent-cli-0.3.6.tgz');
  });

  it('runUpdate defaults to github source and uses injected installer', async () => {
    const home = mkdtempSync(join(tmpdir(), 'unagent-standalone-')); dirs.push(home);
    const calls: string[] = [];
    const result = await runUpdate({ home, source: 'github', version: '0.3.6', resolveLatestVersion: async () => '0.3.6', githubInstall: async (version, h) => { calls.push(version, h); return { entry: join(h, 'current/dist/daemon.mjs') }; } });
    expect(result.source).toBe('github');
    expect(result.version).toBe('0.3.6');
    expect(calls[0]).toBe('0.3.6');
    expect(calls[1]).toBe(home);
    expect(standaloneRoot(home)).toBe(join(home, 'standalone'));
    expect(shimPath(home)).toBe(join(home, 'bin', 'unagent'));
    expect(currentLink(home)).toContain('current');
  });
});
