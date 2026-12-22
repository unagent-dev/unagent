import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { unagentHome } from '@unagent/protocol';
import { fileURLToPath } from 'node:url';
import { detectInstallChannel, type InstallChannel, type InstallChannelInfo } from './install-channel.ts';

export type InstallMethod = InstallChannel | 'standalone';

export interface PackageInstallManifest {
  method?: InstallChannel;
  packageManager?: InstallChannel;
  packageRoot?: string;
  version?: string;
  source?: string;
}

export interface InstallMethodRecord {
  method: InstallMethod;
  channel?: InstallChannel;
  reason?: string;
  shim?: string;
  packageRoot?: string;
  detectedAt: string;
  updatedAt: string;
}

export const installMethodPath = (home = unagentHome()): string => join(home, 'install.json');

const readRecord = (home: string): InstallMethodRecord | undefined => {
  const path = installMethodPath(home);
  if (!existsSync(path)) return undefined;
  try { return JSON.parse(readFileSync(path, 'utf8')) as InstallMethodRecord; } catch { return undefined; }
};

const detectStandalone = (home: string): boolean => existsSync(join(home, 'standalone', 'current', 'dist', 'daemon.mjs'));

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageManifestPath = join(packageRoot, 'dist', 'install.json');

const readPackageManifest = (manifestPath: string): PackageInstallManifest | undefined => {
  if (!existsSync(manifestPath)) return undefined;
  try { return JSON.parse(readFileSync(manifestPath, 'utf8')) as PackageInstallManifest; } catch { return undefined; }
};

export const writeInstallMethod = (record: Omit<InstallMethodRecord, 'detectedAt' | 'updatedAt'> & { detectedAt?: string }, home = unagentHome()): InstallMethodRecord => {
  mkdirSync(home, { recursive: true });
  const now = new Date().toISOString();
  const full: InstallMethodRecord = { ...record, detectedAt: record.detectedAt ?? now, updatedAt: now };
  writeFileSync(installMethodPath(home), JSON.stringify(full, null, 2) + '\n', { mode: 0o600 });
  return full;
};

const recordFromPackageManifest = (home: string, manifestPath: string): InstallMethodRecord | undefined => {
  const manifest = readPackageManifest(manifestPath);
  const method = manifest?.method ?? manifest?.packageManager;
  if (!method) return undefined;
  return writeInstallMethod({
    method,
    channel: method,
    reason: manifest?.source === 'package-postinstall' ? 'package postinstall manifest' : 'package install manifest',
    shim: process.argv[1],
    packageRoot: manifest?.packageRoot ?? packageRoot,
  }, home);
};

const recordFromStandalone = (home: string): InstallMethodRecord | undefined => {
  if (!detectStandalone(home)) return undefined;
  return writeInstallMethod({
    method: 'standalone',
    reason: 'standalone/current installation detected',
    shim: process.argv[1],
  }, home);
};

const recordFromChannel = (home: string, channelInfo?: InstallChannelInfo): InstallMethodRecord => {
  const channel = channelInfo ?? detectInstallChannel();
  const method: InstallMethod = channel.channel === 'source' ? 'pnpm' : channel.channel;
  return writeInstallMethod({
    method,
    channel: channel.channel,
    reason: channel.reason,
    shim: process.argv[1],
  }, home);
};

/**
 * Return the remembered install method. Old installs have no install.json;
 * detect the active shim once and persist the result lazily. A corrupted record
 * is ignored and redetected rather than blocking updates.
 */
export const resolveInstallMethod = (options: { home?: string; persist?: boolean; channel?: InstallChannelInfo; packageManifestPath?: string } = {}): InstallMethodRecord => {
  const home = options.home ?? unagentHome();
  const existing = readRecord(home);
  if (existing?.method) return existing;

  const packageRecord = recordFromPackageManifest(home, options.packageManifestPath ?? packageManifestPath);
  if (packageRecord) return packageRecord;

  const standaloneRecord = recordFromStandalone(home);
  if (standaloneRecord) return standaloneRecord;

  return recordFromChannel(home, options.channel);
};

export const rememberInstallMethod = (method: InstallMethod, home = unagentHome()): InstallMethodRecord => {
  const existing = readRecord(home);
  return writeInstallMethod({
    method,
    channel: method === 'standalone' ? undefined : method,
    reason: method === 'standalone' ? 'GitHub Release standalone install selected' : `explicit ${method} channel`,
    shim: process.argv[1],
    ...(existing?.detectedAt ? { detectedAt: existing.detectedAt } : {}),
  }, home);
};
