import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { HarnessError, type DirEntry, type FsCapability, type WorkspaceProvider } from '@unagent/contracts';
import { walkGlob } from './glob.ts';
import { isInside, resolveInside, resolveInsideAny } from './boundary.ts';
import { localShell } from './shell.ts';
import { DEFAULT_SANDBOX, type SandboxConfig } from './sandbox.ts';

const IGNORED_DIRS = new Set(['node_modules', '.git']);
const isIgnored = (path: string): boolean => path.split(/[\\/]/).some((segment) => IGNORED_DIRS.has(segment));

const assertRelativePattern = (pattern: string): void => {
  if (isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..')) {
    throw new HarnessError('workspace_escape', `glob pattern "${pattern}" must be relative to the workspace`);
  }
};

const localFs = (root: string, readRoots: readonly string[] = []): FsCapability => {
  const roots = [root, ...readRoots];
  return {
    // Write/general boundary stays workspace-root only.
    resolve: (path) => resolveInside(root, path),
    // Read boundary additionally permits host-granted read roots.
    resolveRead: (path) => resolveInsideAny(roots, path),
    async readText(path) {
      return readFile(await resolveInsideAny(roots, path), 'utf8');
    },
    async readBytes(path) {
      // Read-aware resolve so images in attachment cache roots are accessible;
      // readFile returns a Buffer (a Uint8Array) with the exact bytes.
      return readFile(await resolveInsideAny(roots, path));
    },
  async writeText(path, text) {
    const target = await resolveInside(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
  },
  async glob(pattern) {
    assertRelativePattern(pattern);
    const matches: string[] = [];
    for (const match of await walkGlob(pattern, { cwd: root, ignore: isIgnored })) {
      const real = await realpath(join(root, match)).catch(() => null);
      if (real !== null && isInside(root, real)) matches.push(relative(root, join(root, match)));
    }
    return matches.sort();
  },
  async list(path) {
    const dir = await resolveInside(root, path);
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
export const createLocalWorkspace = (sandbox: SandboxConfig = DEFAULT_SANDBOX): WorkspaceProvider => ({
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
    return { root, fs: localFs(root, realReadRoots), shell: localShell(root, sandbox) };
  },
});

export const localWorkspaceProvider: WorkspaceProvider = createLocalWorkspace();
