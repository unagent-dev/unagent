import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type InstallChannel = 'pnpm' | 'npm' | 'yarn' | 'bun' | 'source';
export interface InstallChannelInfo { channel: InstallChannel; command: string[]; reason: string }

const hasExecutable = (name: string, pathEnv: string, platform: NodeJS.Platform): boolean => {
  const dirs = (pathEnv || process.env.PATH || '').split(delimiter).filter(Boolean);
  const suffixes = platform === 'win32' ? ['.cmd', '.exe', ''] : [''];
  return dirs.some((dir) => suffixes.some((suffix) => existsSync(join(dir, name + suffix))));
};
const readShim = (binPath: string): string => { try { return readFileSync(binPath, 'utf8'); } catch { return ''; } };
const realPath = (value: string): string => { try { return realpathSync(value); } catch { return resolve(value); } };
/** Whether `file` lives inside `dir`; a bin link resolving into the package is not a wrapper script. */
const isInside = (dir: string, file: string): boolean => {
  const path = relative(dir, file);
  return path !== '' && !path.startsWith('..') && !isAbsolute(path);
};
const command = (manager: InstallChannel, version: string): string[] => {
  const spec = `@unagent/cli@${version}`;
  if (manager === 'pnpm') return ['pnpm', 'add', '-g', spec];
  if (manager === 'bun') return ['bun', 'add', '-g', spec];
  if (manager === 'yarn') return ['yarn', 'global', 'add', spec];
  return ['npm', 'install', '-g', spec];
};

const classifyInstallChannel = (argv0: string, packageRoot: string, shim: string): [InstallChannel | null, string] => {
  const pnpmPath = join('Library', 'pnpm');
  if (shim.includes('pnpm') || argv0.includes(pnpmPath) || packageRoot.includes(join('pnpm', 'global'))) return ['pnpm', 'pnpm global shim/store detected'];
  if (shim.includes('bun') || packageRoot.includes('.bun') || argv0.includes('.bun')) return ['bun', 'bun global install detected'];
  if (shim.includes('yarn') || packageRoot.includes(join('.config', 'yarn')) || argv0.includes('.yarn')) return ['yarn', 'yarn global install detected'];
  if (packageRoot.includes('nvm') && packageRoot.includes(join('node_modules'))) return ['npm', 'npm global nvm prefix detected'];
  if (shim.includes('npm') || existsSync(join(dirname(argv0), 'npm')) || packageRoot.includes(join('lib', 'node_modules'))) return ['npm', 'npm global install detected'];
  return [null, ''];
};

export const detectInstallChannel = (options: { argv0?: string; packageRoot?: string; pathEnv?: string; platform?: NodeJS.Platform } = {}): InstallChannelInfo => {
  const platform = options.platform ?? process.platform;
  const pathEnv = options.pathEnv ?? process.env.PATH ?? '';
  const argv0 = realPath(options.argv0 ?? process.argv[1] ?? process.execPath);
  const packageRoot = realPath(options.packageRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..'));
  // An npm/bun bin link resolves to the package's own entry, so its "content"
  // is the bundle: reading it would match the manager names the bundle mentions
  // and misread an npm install as pnpm. Only a real wrapper script is a shim.
  const shim = isInside(packageRoot, argv0) ? '' : readShim(argv0);
  const [detected, reason] = classifyInstallChannel(argv0, packageRoot, shim);
  if (detected) return { channel: detected, command: command(detected, 'VERSION'), reason };
  if (existsSync(join(packageRoot, 'pnpm-lock.yaml')) && !existsSync(join(packageRoot, 'package-lock.json'))) {
    return { channel: 'source', command: ['pnpm', 'install'], reason: 'source checkout with pnpm lockfile' };
  }
  if (hasExecutable('pnpm', pathEnv, platform)) return { channel: 'pnpm', command: command('pnpm', 'VERSION'), reason: 'pnpm available on PATH' };
  if (hasExecutable('bun', pathEnv, platform)) return { channel: 'bun', command: command('bun', 'VERSION'), reason: 'bun available on PATH' };
  if (hasExecutable('yarn', pathEnv, platform)) return { channel: 'yarn', command: command('yarn', 'VERSION'), reason: 'yarn available on PATH' };
  return { channel: 'npm', command: command('npm', 'VERSION'), reason: 'fallback npm' };
};

export const commandForVersion = (info: InstallChannelInfo, version: string): { command: string; args: string[] } => {
  const template = info.command.map((part) => part.replace('VERSION', version));
  return { command: template[0] ?? 'npm', args: template.slice(1) };
};
