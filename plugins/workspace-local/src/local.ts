import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { HarnessError, type DirEntry, type FsCapability, type WorkspaceProvider } from '@unagent/contracts';
import { walkGlob } from './glob.ts';
import { isInside, resolveInside } from './boundary.ts';
import { localShell } from './shell.ts';
import { DEFAULT_SANDBOX, type SandboxConfig } from './sandbox.ts';

const IGNORED_DIRS = new Set(['node_modules', '.git']);
const isIgnored = (path: string): boolean => path.split(/[\\/]/).some((segment) => IGNORED_DIRS.has(segment));

const assertRelativePattern = (pattern: string): void => {
  if (isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..')) {
    throw new HarnessError('workspace_escape', `glob pattern "${pattern}" must be relative to the workspace`);
  }
};

const localFs = (root: string): FsCapability => ({
  resolve: (path) => resolveInside(root, path),
  async readText(path) {
    return readFile(await resolveInside(root, path), 'utf8');
  },
  async readBytes(path) {
    // Same resolve/realpath boundary as readText; readFile returns a Buffer
    // (a Uint8Array) containing the exact on-disk bytes.
    return readFile(await resolveInside(root, path));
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
});

/** File access confined to the session cwd; shell commands run in the OS sandbox configured by `sandbox`. */
export const createLocalWorkspace = (sandbox: SandboxConfig = DEFAULT_SANDBOX): WorkspaceProvider => ({
  contract: 'workspace@1',
  async open(cwd) {
    const root = await realpath(cwd).catch((cause: unknown) => {
      throw new HarnessError('config_invalid', `workspace directory "${cwd}" is not accessible`, { cause });
    });
    return { root, fs: localFs(root), shell: localShell(root, sandbox) };
  },
});

export const localWorkspaceProvider: WorkspaceProvider = createLocalWorkspace();
