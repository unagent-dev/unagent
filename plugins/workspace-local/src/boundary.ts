import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HarnessError } from '@unagent/contracts';

const realpathOrNull = async (path: string): Promise<string | null> => {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

/**
 * Real path of `path`, following symlinks of the longest existing prefix so a
 * not-yet-created file inside a symlinked directory is still resolved correctly.
 */
const realpathAllowMissing = async (path: string): Promise<string> => {
  const real = await realpathOrNull(path);
  if (real !== null) return real;
  const parent = dirname(path);
  if (parent === path) return path;
  return join(await realpathAllowMissing(parent), basename(path));
};

export const isInside = (root: string, target: string): boolean => {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
};

/** Resolves `path` against `root` (already a real path) and rejects anything outside it. */
export const resolveInside = async (root: string, path: string): Promise<string> => {
  const target = await realpathAllowMissing(resolve(root, path));
  if (!isInside(root, target)) {
    throw new HarnessError('workspace_escape', `path "${path}" resolves outside the workspace`);
  }
  return target;
};

/**
 * Resolves `path` against the workspace root OR any trusted additional read-only
 * root (already real paths). Used for host-provided attachment/cache dirs.
 * Writes must keep using {@link resolveInside} with the workspace root only.
 */
export const resolveInsideAny = async (roots: readonly string[], path: string): Promise<string> => {
  // Normalize roots too: on macOS /var is a symlink to /private/var, and the
  // target is realpath'd, so containment must compare real paths.
  const realRoots = await Promise.all(roots.map((root) => realpathAllowMissing(root)));
  const target = await realpathAllowMissing(resolve(realRoots[0] ?? process.cwd(), path));
  if (realRoots.some((root) => isInside(root, target))) return target;
  throw new HarnessError('workspace_escape', `path "${path}" resolves outside the workspace and allowed read roots`);
};
