import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

export const GITHUB_REPO = 'unagent-dev/unagent';
export interface StandaloneInstallResult {
  version: string;
  root: string;
  entry: string;
  binPath: string;
}

export const standaloneRoot = (home: string): string => join(home, 'standalone');
export const versionsRoot = (home: string): string => join(standaloneRoot(home), 'versions');
export const currentLink = (home: string): string => join(standaloneRoot(home), 'current');
export const shimPath = (home: string): string => join(home, 'bin', process.platform === 'win32' ? 'unagent.cmd' : 'unagent');

export const githubTarballUrl = (version: string): string =>
  `https://github.com/${GITHUB_REPO}/releases/download/v${version}/unagent-cli-${version}.tgz`;

const fetchToFile = async (url: string, target: string): Promise<void> => {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`download ${url} failed: HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  writeFileSync(target, buffer, { mode: 0o600 });
};

// Keep npm's normal proxy/registry/cache configuration. Do not run the CLI's
// npm-channel postinstall in a standalone installation.
const installArchive = (cwd: string): void => {
  const result = spawnSync('npm', [
    'install', '--prefix', '.', '--global=false', '--omit=dev', '--include=optional',
    '--ignore-scripts', '--no-save', '--no-package-lock', '--no-audit', '--no-fund', './release.tgz',
  ], { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.status !== 0) throw new Error(`npm install failed: ${result.error?.message ?? result.status}`);
};

const writeShim = (path: string, current: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  if (process.platform === 'win32') {
    writeFileSync(path, `@echo off\r\nnode "${join(current, 'dist', 'unagent.mjs')}" %*\r\n`, { mode: 0o755 });
  } else {
    writeFileSync(path, `#!/bin/sh\nexec node "${join(current, 'dist', 'unagent.mjs')}" "$@"\n`, { mode: 0o755 });
  }
  chmodSync(path, 0o755);
};

export const installFromGitHub = async (version: string, home: string): Promise<StandaloneInstallResult> => {
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) throw new Error(`Invalid release version: ${version}`);
  const versionDir = join(versionsRoot(home), version);
  mkdirSync(versionDir, { recursive: true });
  const prefix = mkdtempSync(join(versionDir, 'install-'));
  const root = join(prefix, 'node_modules', '@unagent', 'cli');
  const current = currentLink(home);
  const next = join(prefix, 'current.tmp');
  const previous = join(prefix, 'previous');
  try {
    await fetchToFile(githubTarballUrl(version), join(prefix, 'release.tgz'));
    installArchive(prefix);
    if (!existsSync(join(root, 'dist', 'daemon.mjs'))) throw new Error('GitHub tarball missing dist/daemon.mjs');
    symlinkSync(root, next, process.platform === 'win32' ? 'junction' : 'dir');
    // Older installers created a real, non-empty current directory. Keep it
    // (or the prior link) and restore it if activation fails.
    const hadCurrent = existsSync(current);
    if (hadCurrent) renameSync(current, previous);
    try { renameSync(next, current); } catch (error) {
      if (hadCurrent) renameSync(previous, current);
      throw error;
    }
  } catch (error) {
    // Never delete the old installation if restoring it failed.
    if (!existsSync(previous)) rmSync(prefix, { recursive: true, force: true });
    throw error;
  }
  const binPath = shimPath(home);
  writeShim(binPath, current);
  return { version, root, entry: join(current, 'dist', 'daemon.mjs'), binPath };
};

export const latestGitHubVersion = async (): Promise<string> => {
  const response = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
    headers: { 'User-Agent': 'unagent-updater' },
  });
  if (!response.ok) throw new Error(`GitHub latest release failed: HTTP ${response.status}`);
  const release = await response.json() as { tag_name?: string };
  return (release.tag_name ?? '').replace(/^v/, '');
};

export const sha256File = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
export const listInstalledVersions = (home: string): string[] => {
  const root = versionsRoot(home);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
};

export const currentInstalledVersion = (home: string): string | undefined => {
  try { return JSON.parse(readFileSync(join(home, 'update-state.json'), 'utf8')).to; } catch { return undefined; }
};
