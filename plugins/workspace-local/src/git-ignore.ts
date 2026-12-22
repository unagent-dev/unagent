import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isInside } from './boundary.ts';
import { explicitIgnoredPaths, type IgnoredPathSets } from './ignore-pattern.ts';
import { pathDirs } from './shell-platform.ts';

const TIMEOUT_MS = 5_000;
const MAX_LIST_BYTES = 16 * 1024 * 1024;

/** The caller's environment without the variables that would point git at another repository. */
const gitEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete env[name];
  return env;
};

/** Find the nearest git work-tree root by walking up to a `.git` entry. */
export const findGitWorkTreeRoot = async (cwd: string): Promise<string | null> => {
  let current = await realpath(cwd).catch(() => cwd);

  while (true) {
    try {
      const gitEntry = await lstat(join(current, '.git'));
      if (gitEntry.isDirectory() || gitEntry.isFile() || gitEntry.isSymbolicLink()) return current;
    } catch {
      // This directory has no `.git`; continue toward its parent.
    }

    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
};

const exclusionRoots = async (cwd: string, workTreeRoot: string | null): Promise<string[]> => {
  const roots = [await realpath(cwd).catch(() => cwd)];
  if (workTreeRoot !== null) roots.push(await realpath(workTreeRoot).catch(() => workTreeRoot));
  return [...new Set(roots)];
};

/**
 * Absolute path of git from PATH, never one inside the workspace or its git
 * work-tree root. A bare `git` is not safe here: Windows looks in the working
 * directory first, and a repository can contain a malicious `git` candidate.
 */
export const findGit = async (cwd: string, workTreeRoot?: string | null): Promise<string | null> => {
  const root = workTreeRoot === undefined ? await findGitWorkTreeRoot(cwd) : workTreeRoot;
  const roots = await exclusionRoots(cwd, root);
  const name = process.platform === 'win32' ? 'git.exe' : 'git';

  for (const dir of pathDirs(process.env.PATH)) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, name);
    try {
      await access(file, constants.X_OK);
      if (!(await stat(file)).isFile()) continue;

      const resolvedFile = await realpath(file).catch(() => null);
      const insideProtectedRoot = roots.some(
        (protectedRoot) =>
          isInside(protectedRoot, file) || (resolvedFile !== null && isInside(protectedRoot, resolvedFile)),
      );
      if (!insideProtectedRoot) return file;
    } catch {
      // Not in this directory; try the next one.
    }
  }
  return null;
};

const emptyIgnoredPaths = (): { files: Set<string>; directories: Set<string> } => ({
  files: new Set(),
  directories: new Set(),
});

/**
 * Paths under `cwd` that git ignores, relative to it. A fully ignored
 * directory is one entry with a trailing slash and no contents. Empty outside
 * a git work tree, without git, or when git fails: search then simply covers
 * more.
 */
export const listIgnored = async (cwd: string): Promise<IgnoredPathSets> => {
  const workTreeRoot = await findGitWorkTreeRoot(cwd);
  const git = await findGit(cwd, workTreeRoot);
  if (git === null) return emptyIgnoredPaths();

  return new Promise((resolveIgnored) => {
    execFile(
      git,
      // fsmonitor may name a program to run, and the repository controls its own config.
      ['-c', 'core.fsmonitor=false', 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
      { cwd, timeout: TIMEOUT_MS, maxBuffer: MAX_LIST_BYTES, windowsHide: true, env: gitEnv() },
      (error, stdout) => {
        if (error !== null) {
          resolveIgnored(emptyIgnoredPaths());
          return;
        }

        const ignored = emptyIgnoredPaths();
        for (const rawEntry of stdout.split('\0')) {
          if (rawEntry === '') continue;

          const isDirectory = rawEntry.endsWith('/');
          const absolute = resolve(cwd, rawEntry);
          if (!isInside(cwd, absolute)) continue;

          const relativePath = relative(cwd, absolute).split(sep).join('/');
          if (relativePath === '' || relativePath === '.') continue;

          if (isDirectory) ignored.directories.add(relativePath);
          else ignored.files.add(relativePath);
        }
        resolveIgnored(ignored);
      },
    );
  });
};

/**
 * Files tracked by git under `cwd` (paths relative to it). rg does not consult
 * the index, so a force-added file that matches .gitignore is skipped by rg; the
 * glob path unions these to preserve the JS walker's tracked-file behavior.
 * Empty outside a git work tree or without a safe git binary.
 */
export const listTrackedFiles = async (cwd: string): Promise<string[]> => {
  const workTreeRoot = await findGitWorkTreeRoot(cwd);
  const git = await findGit(cwd, workTreeRoot);
  if (git === null) return [];
  return new Promise((resolveTracked) => {
    execFile(
      git,
      ['-c', 'core.fsmonitor=false', 'ls-files', '-z'],
      { cwd, timeout: TIMEOUT_MS, maxBuffer: MAX_LIST_BYTES, windowsHide: true, env: gitEnv() },
      (error, stdout) => {
        if (error !== null) {
          resolveTracked([]);
          return;
        }
        const files: string[] = [];
        for (const rawEntry of stdout.split('\0')) {
          if (rawEntry === '') continue;
          const absolute = resolve(cwd, rawEntry);
          if (!isInside(cwd, absolute)) continue;
          files.push(relative(cwd, absolute).split(sep).join('/'));
        }
        resolveTracked(files);
      },
    );
  });
};

// Predicate for walkGlob that skips what git ignores. A pattern that spells
// out an ignored path or a concrete ignored subtree (for example dist files,
// a recursive dist tree, or .env) asks for it, so those entries are kept.
export const gitIgnoreFor = async (cwd: string, pattern: string): Promise<(relativePath: string) => boolean> => {
  const workspaceRoot = await realpath(cwd).catch(() => cwd);
  const ignored = await listIgnored(workspaceRoot);
  const explicit = explicitIgnoredPaths(pattern, ignored);

  return (relativePath) => {
    if (ignored.files.has(relativePath)) return !explicit.files.has(relativePath);
    if (ignored.directories.has(relativePath)) return !explicit.directories.has(relativePath);
    return false;
  };
};
