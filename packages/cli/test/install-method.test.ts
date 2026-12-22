import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveInstallMethod, writeInstallMethod } from '../src/install-method.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('install method record', () => {
  it('lazy-detects and persists old users without a record', () => {
    const home = mkdtempSync(join(tmpdir(), 'unagent-method-')); dirs.push(home);
    const first = resolveInstallMethod({ home, packageManifestPath: join(home, 'missing-package.json'), channel: { channel: 'pnpm', command: ['pnpm'], reason: 'test' } });
    expect(first.method).toBe('pnpm');
    const raw = JSON.parse(readFileSync(join(home, 'install.json'), 'utf8'));
    expect(raw.method).toBe('pnpm');
    const second = resolveInstallMethod({ home, packageManifestPath: join(home, 'missing-package.json'), channel: { channel: 'npm', command: ['npm'], reason: 'wrong' } });
    expect(second.method).toBe('pnpm');
  });

  it('consumes the package postinstall manifest before runtime detection', () => {
    const home = mkdtempSync(join(tmpdir(), 'unagent-method-package-')); dirs.push(home);
    const manifestPath = join(home, 'package-install.json');
    writeFileSync(manifestPath, JSON.stringify({ method: 'pnpm', packageManager: 'pnpm', source: 'package-postinstall' }));
    const resolved = resolveInstallMethod({
      home,
      packageManifestPath: manifestPath,
      channel: { channel: 'npm', command: ['npm'], reason: 'wrong' },
    });
    expect(resolved.method).toBe('pnpm');
    expect(readFileSync(join(home, 'install.json'), 'utf8')).toContain('package postinstall');
  });

  it('detects an existing standalone layout without a record', () => {
    const home = mkdtempSync(join(tmpdir(), 'unagent-method-standalone-layout-')); dirs.push(home);
    const entry = join(home, 'standalone', 'current', 'dist', 'daemon.mjs');
    mkdirSync(join(entry, '..'), { recursive: true });
    writeFileSync(entry, 'export {}');
    const resolved = resolveInstallMethod({ home, packageManifestPath: join(home, 'missing-package.json'), channel: { channel: 'npm', command: ['npm'], reason: 'wrong' } });
    expect(resolved.method).toBe('standalone');
  });

  it('allows explicit standalone selection to override detection', () => {
    const home = mkdtempSync(join(tmpdir(), 'unagent-method-standalone-')); dirs.push(home);
    writeInstallMethod({ method: 'standalone' }, home);
    const resolved = resolveInstallMethod({ home, packageManifestPath: join(home, 'missing-package.json'), channel: { channel: 'pnpm', command: ['pnpm'], reason: 'detected' } });
    expect(resolved.method).toBe('standalone');
  });

  it('ignores corrupted records and redetects', () => {
    const home = mkdtempSync(join(tmpdir(), 'unagent-method-corrupt-')); dirs.push(home);
    writeFileSync(join(home, 'install.json'), '{bad');
    const resolved = resolveInstallMethod({ home, packageManifestPath: join(home, 'missing-package.json'), channel: { channel: 'npm', command: ['npm'], reason: 'test' } });
    expect(resolved.method).toBe('npm');
  });
});
