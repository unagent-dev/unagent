import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { HarnessError, type DirEntry, type FsCapability, type WorkspaceProvider } from '@unagent/contracts';
import { gitIgnoreFor } from './git-ignore.ts';
import { walkGlob } from './glob.ts';
import { isInside, resolveInside, resolveInsideAny, resolveUnconfined } from './boundary.ts';
import { localShell } from './shell.ts';
import type { BackgroundTableOptions } from './background.ts';
import { DEFAULT_SANDBOX, type SandboxConfig } from './sandbox.ts';

export type LocalWorkspaceOptions = BackgroundTableOptions;

const IGNORED_DIRS = new Set(['node_modules', '.git']);
const isIgnored = (path: string): boolean => path.split(/[\\/]/).some((segment) => IGNORED_DIRS.has(segment));

/** Walks `cwd`, skipping dependency folders and whatever git ignores there. */
const searchGlob = async (pattern: string, cwd: string): Promise<string[]> => {
  const gitIgnored = await gitIgnoreFor(cwd, pattern);
  return walkGlob(pattern, { cwd, ignore: (path) => isIgnored(path) || gitIgnored(path) });
};

const assertRelativePattern = (pattern: string): void => {
  if (isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..')) {
    throw new HarnessError('workspace_escape', `glob pattern "${pattern}" must be relative to the workspace`);
  }
};

const globConfined = async (pattern: string, root: string): Promise<string[]> => {
  assertRelativePattern(pattern);
  const matches: string[] = [];
  for (const match of await searchGlob(pattern, root)) {
    const real = await realpath(join(root, match)).catch(() => null);
    if (real !== null && isInside(root, real)) matches.push(relative(root, join(root, match)));
  }
  return matches.sort();
};

/** Full-access glob for allow-all: relative patterns return real absolute paths; absolute patterns re-root the walk. */
const globUnconfined = async (pattern: string, root: string): Promise<string[]> => {
  if (!isAbsolute(pattern)) {
    const matches: string[] = [];
    for (const match of await searchGlob(pattern, root)) {
      const real = await realpath(join(root, match)).catch(() => null);
      if (real !== null) matches.push(real);
    }
    return matches.sort();
  }
  const magic = pattern.search(/[*?[]/);
  if (magic === -1) {
    const real = await realpath(pattern).catch(() => null);
    return real === null ? [] : [real];
  }
  let prefix = pattern.slice(0, magic);
  while (prefix.length > 1 && prefix.endsWith('/')) prefix = prefix.slice(0, -1);
  const walkRoot = (await realpath(prefix).catch(() => null)) ?? prefix;
  let relativePattern = pattern.slice(magic);
  while (relativePattern.startsWith('/')) relativePattern = relativePattern.slice(1);
  const matches: string[] = [];
  for (const match of await searchGlob(relativePattern, walkRoot)) {
    const real = await realpath(join(walkRoot, match)).catch(() => null);
    if (real !== null) matches.push(real);
  }
  return matches.sort();
};

const localFs = (root: string, readRoots: readonly string[] = [], options: { confined?: boolean } = {}): FsCapability => {
  const confined = options.confined !== false;
  const roots = [root, ...readRoots];
  const resolveWrite = (path: string) => (confined ? resolveInside(root, path) : resolveUnconfined(root, path));
  const resolveReadRoots = (path: string) => (confined ? resolveInsideAny(roots, path) : resolveUnconfined(root, path));
  return {
    // Write/general boundary stays workspace-root only when confined.
    resolve: resolveWrite,
    // Read boundary additionally permits host-granted read roots when confined.
    resolveRead: resolveReadRoots,
    async readText(path) {
      return readFile(await resolveReadRoots(path), 'utf8');
    },
    async readBytes(path) {
      // Read-aware resolve so images in attachment cache roots are accessible;
      // readFile returns a Buffer (a Uint8Array) with the exact bytes.
      return readFile(await resolveReadRoots(path));
    },
  async writeText(path, text) {
    const target = await resolveWrite(path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
  },
  async glob(pattern) {
    return confined ? globConfined(pattern, root) : globUnconfined(pattern, root);
  },
  async list(path) {
    const dir = await resolveWrite(path);
    const out: DirEntry[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      // A symlink is listed as one, not followed, so the listing never reaches outside the workspace.
      const type = entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other';
      const size = type === 'file' ? (await lstat(join(dir, entry.name)).catch(() => null))?.size : undefined;
      out.push({ name: entry.name, type, ...(size === undefined ? {} : { size }) });
    }
    return out;
  },
  };
};

/** File access confined to the session cwd; shell commands run in the OS sandbox configured by `sandbox`. */
export const createLocalWorkspace = (
  sandbox: SandboxConfig = DEFAULT_SANDBOX,
  backgroundOptions: LocalWorkspaceOptions = {},
): WorkspaceProvider => ({
  contract: 'workspace@1',
  async open(cwd, options) {
    const root = await realpath(cwd).catch((cause: unknown) => {
      throw new HarnessError('config_invalid', `workspace directory "${cwd}" is not accessible`, { cause });
    });
    const readRoots = (options?.additionalReadRoots ?? [])
      .map((dir) => dir.trim())
      .filter((dir) => dir !== '');
    const realReadRoots = await Promise.all(
      readRoots.map(async (dir) => (await realpath(dir).catch(() => null)) ?? dir),
    );
    return { root, fs: localFs(root, realReadRoots), fullFs: localFs(root, [], { confined: false }), shell: localShell(root, sandbox, backgroundOptions) };
  },
});

export const localWorkspaceProvider: WorkspaceProvider = createLocalWorkspace();
