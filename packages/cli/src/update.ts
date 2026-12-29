import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'node:net';
import { LineDecoder, PROTOCOL_VERSION, RpcPeer, socketEndpoint, unagentHome } from '@unagent/protocol';
import { commandForVersion, detectInstallChannel } from './install-channel.ts';
import { rememberInstallMethod, resolveInstallMethod } from './install-method.ts';
import { latestRegistryVersion } from './npm-registry.ts';
import { installFromGitHub, latestGitHubVersion } from './standalone-install.ts';

export type UpdateSource = 'github' | 'package-manager';

export interface UpdateOptions {
  forceRestart?: boolean;
  wait?: boolean;
  yes?: boolean;
  version?: string;
  socket?: string;
  entry?: string;
  packageManagerInstall?: (version: string) => Promise<string | void>;
  githubInstall?: (version: string, home: string) => Promise<{ entry: string }>;
  resolveLatestVersion?: () => Promise<string>;
  registryLatestVersion?: () => Promise<string>;
  githubLatestVersion?: () => Promise<string>;
  source?: 'auto' | 'github' | 'package-manager';
  home?: string;
  verifyPackageEntry?: boolean;
}

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const readCurrentVersion = (): string => {
  try {
    const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
};

export const updateStatePath = (home: string): string => join(home, 'update-state.json');

export const writeUpdateState = (home: string, state: Record<string, unknown>): void => {
  mkdirSync(home, { recursive: true });
  writeFileSync(updateStatePath(home), JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
};

const rpc = async (socketPath: string, method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
  const socket = createConnection(socketPath);
  const decoder = new LineDecoder();
  const peer = new RpcPeer((line: string) => socket.write(line));;
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => { for (const line of decoder.push(chunk)) peer.receive(line); });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  try {
    await peer.request('initialize', { protocolVersion: PROTOCOL_VERSION, client: { name: 'unagent-update' }, capabilities: [] });
    return await peer.request(method, params);
  } finally {
    peer.close();
    socket.destroy();
  }
};


const waitForIdle = async (socketPath: string): Promise<void> => {
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const status = await rpc(socketPath, 'daemon.status') as { activeTurns?: number };
    if ((status.activeTurns ?? 0) === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error('timed out waiting for active turns to finish');
};

export const installVersion = async (version: string, home: string, options?: UpdateOptions): Promise<string> => {
  const versionsDir = join(home, 'versions');
  const target = join(versionsDir, version);
  mkdirSync(target, { recursive: true });
  if (options?.packageManagerInstall) {
    const installedEntry = await options.packageManagerInstall(version);
    const globalEntry = installedEntry ?? join(packageRoot, 'dist', 'daemon.mjs');
    if (options.verifyPackageEntry !== false && !existsSync(globalEntry)) {
      throw new Error(`updated package does not contain ${globalEntry}`);
    }
    const channelName = detectInstallChannel().channel;
    writeUpdateState(home, { from: readCurrentVersion(), to: version, installedAt: new Date().toISOString(), pendingRestart: true, channel: channelName });
    rememberInstallMethod(channelName === 'source' ? 'pnpm' : channelName, home);
    return globalEntry;
  }
  // Test/isolated fallback: install into a versioned prefix.
  await new Promise<void>((resolve, reject) => {
    const npm = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', [
      'install', '--prefix', target, `@unagent/cli@${version}`, '--omit=dev', '--no-audit', '--no-fund',
    ], { stdio: 'inherit' });
    npm.once('error', reject);
    npm.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`npm install exited ${code}`)));
  });
  const entry = join(target, 'node_modules', '@unagent', 'cli', 'dist', 'daemon.mjs');
  if (!existsSync(entry)) throw new Error(`installed package does not contain ${entry}`);
  chmodSync(entry, 0o755);
  writeUpdateState(home, { from: readCurrentVersion(), to: version, installedAt: new Date().toISOString(), pendingRestart: true });
  return entry;
};

export const readCurrentEntry = (): string | undefined => {
  const current = join(packageRoot, 'dist', 'daemon.mjs');
  return existsSync(current) ? current : undefined;
};

export const readSupervisorEntry = (): string | undefined => {
  const current = join(packageRoot, 'dist', 'upgrade-supervisor.mjs');
  return existsSync(current) ? current : undefined;
};

export const spawnUpgradeSupervisor = (newEntry: string, socketPath: string, home: string, oldEntry?: string): void => {
  const supervisorEntry = readSupervisorEntry();
  if (!supervisorEntry) throw new Error('upgrade supervisor entry is missing; build @unagent/cli first');
  const supervisor = spawn(process.execPath, [
    supervisorEntry,
    newEntry,
    '--socket', socketPath,
    '--home', home,
    ...(oldEntry ? ['--old-entry', oldEntry] : []),
  ], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  supervisor.unref();
};

export const installWithDetectedChannel = async (version: string): Promise<void> => {
  const channel = detectInstallChannel();
  const invocation = commandForVersion(channel, version);
  await new Promise<void>((resolve, reject) => {
    const command = process.platform === 'win32' && invocation.command === 'pnpm' ? 'pnpm.cmd' : invocation.command;
    const child = spawn(command, invocation.args, { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`${channel.channel} update exited ${code}`)));
  });
};

const resolveSource = (options: UpdateOptions, home: string): UpdateSource => {
  const requestedSource = options.source ?? 'auto';
  if (requestedSource === 'github') return 'github';
  if (requestedSource === 'package-manager') return 'package-manager';
  const method = resolveInstallMethod({ home }).method;
  if (method === 'standalone') return 'github';
  if (method === 'pnpm' || method === 'npm' || method === 'yarn' || method === 'bun') return 'package-manager';
  const channel = detectInstallChannel().channel;
  return channel === 'pnpm' || channel === 'npm' || channel === 'yarn' || channel === 'bun' ? 'package-manager' : 'github';
};

/**
 * Resolves "latest" on the channel that will install it: a package-manager
 * install asks its registry, a standalone install asks GitHub Releases.
 *
 * There is no cross-channel fallback on purpose: the version has to exist on
 * the channel that performs the install, so a GitHub outage fails a standalone
 * update instead of silently resolving a version from somewhere else.
 */
const latestVersion = async (source: UpdateSource, options: UpdateOptions): Promise<string> => {
  if (options.resolveLatestVersion) return options.resolveLatestVersion();
  if (source === 'github') return (options.githubLatestVersion ?? latestGitHubVersion)();
  return (options.registryLatestVersion ?? latestRegistryVersion)();
};

const resolveUpdateEntry = async (source: UpdateSource, options: UpdateOptions, home: string, resolvedVersion: string): Promise<{ entry: string; source: UpdateSource }> => {
  if (source === 'github') {
    const installed = options.githubInstall
      ? await options.githubInstall(resolvedVersion, home)
      : await installFromGitHub(resolvedVersion, home);
    rememberInstallMethod('standalone', home);
    return { entry: installed.entry, source };
  }
  const updateOptions = { ...options, packageManagerInstall: options.packageManagerInstall ?? (() => installWithDetectedChannel(resolvedVersion)), verifyPackageEntry: options.verifyPackageEntry ?? true };
  return { entry: options.entry ?? await installVersion(resolvedVersion, home, updateOptions), source };
};

export const runUpdate = async (options: UpdateOptions = {}): Promise<{ restarted: boolean; entry?: string; source: UpdateSource; version: string }> => {
  const home = options.home ?? unagentHome();
  const socketPath = options.socket ?? socketEndpoint(home);
  const source = resolveSource(options, home);
  const targetVersion = options.version ?? 'latest';
  const resolvedVersion = targetVersion === 'latest'
    ? await latestVersion(source, options)
    : targetVersion;
  const { entry } = await resolveUpdateEntry(source, options, home, resolvedVersion);

  if (!options.forceRestart && !options.wait) {
    return { restarted: false, entry, source, version: resolvedVersion };
  }

  try {
    if (options.wait) await waitForIdle(socketPath);
    await rpc(socketPath, 'server.beginUpgrade', { mode: options.forceRestart ? 'force' : 'wait', to: resolvedVersion });
  } catch {
    return { restarted: false, entry, source, version: resolvedVersion };
  }

  if (options.forceRestart) spawnUpgradeSupervisor(entry, socketPath, home, readCurrentEntry());
  return { restarted: options.forceRestart === true, entry, source, version: resolvedVersion };
};
