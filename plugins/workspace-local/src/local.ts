import { lstat, mkdir, open, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { HarnessError, type DirEntry, type FsCapability, type FsGrepMatch, type FsGrepOptions, type WorkspaceProvider } from '@unagent/contracts';
import { findGitWorkTreeRoot, gitIgnoreFor, listIgnored, listTrackedFiles } from './git-ignore.ts';
import { explicitIgnoredPaths } from './ignore-pattern.ts';
import { expandBraces, globToRegExp, walkGlob } from './glob.ts';
import { listFilesWithRg } from './rg-files.ts';
import { searchWithRg } from './ripgrep.ts';
import { isInside, resolveInside, resolveInsideAny, resolveUnconfined } from './boundary.ts';
import { localShell } from './shell.ts';
import type { BackgroundTableOptions } from './background.ts';
import { DEFAULT_SANDBOX, type SandboxConfig } from './sandbox.ts';

export type LocalWorkspaceOptions = BackgroundTableOptions;

const IGNORED_DIRS = new Set(['node_modules', '.git']);
const isIgnored = (path: string): boolean => path.split(/[\\/]/).some((segment) => IGNORED_DIRS.has(segment));

/** Always prune dependency/VCS trees even when rg itself would not. */
const HARD_RG_EXCLUDES = ['!**/node_modules', '!**/.git'] as const;

/** Compile a (possibly braced) custom glob to a path predicate. */
const globPredicate = (pattern: string): ((relativePath: string) => boolean) => {
  const regexps = expandBraces(pattern).map(globToRegExp);
  return (relativePath) => regexps.some((re) => re.test(relativePath));
};

/** Strip leading current-dir segments so a `./`-prefixed glob matches like the bare pattern. */
const normalizeGlobForRg = (pattern: string): string => {
  let normalized = pattern;
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  return normalized;
};

/**
 * Longest leading path prefix made entirely of literal segments. A concrete
 * prefix (e.g. `dist` from a recursive dist glob, or `.unAgent/settings.toml`)
 * is passed to rg as an explicit path, which scopes the scan and bypasses
 * ignore/hidden pruning for that subtree. Patterns whose first segment is magic
 * (such as a recursive TypeScript glob) yield an empty prefix.
 */
const leadingLiteralPrefix = (pattern: string): string => {
  const segments = pattern.split('/');
  const literal: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment.includes('*') || segment.includes('?') || segment.includes('[') || segment.includes('{')) break;
    literal.push(segment);
  }
  return literal.join('/');
};

/** Whether the pattern explicitly reaches git-ignored entries (vs merely covering them by wildcard). */
const patternReachesIgnored = async (root: string, pattern: string): Promise<boolean> => {
  try {
    const ignored = await listIgnored(root);
    const explicit = explicitIgnoredPaths(pattern, ignored);
    return explicit.files.size > 0 || explicit.directories.size > 0;
  } catch {
    return false;
  }
};

const prefixIsHidden = (prefix: string): boolean => prefix.split('/').some((segment) => segment.startsWith('.'));

/**
 * Hidden files belong to a project (`.github`, `.agents`), and git's ignore
 * rules keep its caches out. Elsewhere, such as a HOME workspace, hidden folders
 * are mostly large caches, so only a pattern that names one reaches it.
 */
const includesHidden = async (root: string, prefix: string): Promise<boolean> =>
  prefixIsHidden(prefix) || (await findGitWorkTreeRoot(root)) !== null;

/**
 * Flat-list counterpart of the entry-oriented `gitIgnoreFor` predicate: replay
 * the walk's pruning decision across each ancestor of a file path. Used when rg
 * was run with ignore disabled for an explicitly-named ignored tree, so a broad
 * alternative in the same brace pattern cannot leak other ignored files.
 */
const flatGitIgnored = async (root: string, pattern: string): Promise<(rel: string) => boolean> => {
  const entryIgnored = await gitIgnoreFor(root, pattern);
  return (rel: string): boolean => {
    const parts = rel.split('/');
    for (let i = 1; i <= parts.length; i += 1) {
      if (entryIgnored(parts.slice(0, i).join('/'))) return true;
    }
    return false;
  };
};

type RgScopePlan =
  | { status: 'proceed'; glob: string; prefix: string }
  | { status: 'empty' }
  | { status: 'fallback' };

/** Normalize the glob and validate its concrete prefix (hard excludes, existence, confinement). */
const planRgScope = async (root: string, rawGlob: string | undefined, confined: boolean): Promise<RgScopePlan> => {
  const raw = rawGlob ?? '**/*';
  if (isAbsolute(raw)) return { status: 'fallback' };
  if (confined) {
    try {
      assertRelativePattern(raw);
    } catch {
      return { status: 'fallback' };
    }
  }
  const glob = normalizeGlobForRg(raw);
  const prefix = leadingLiteralPrefix(glob);
  if (prefix !== '' && isIgnored(prefix)) return { status: 'empty' };
  if (prefix !== '') {
    const stat = await lstat(join(root, prefix)).catch(() => null);
    if (stat === null) return { status: 'empty' };
    if (confined) {
      // Refuse an escaping symlink prefix: rg could read outside the workspace.
      const real = await realpath(join(root, prefix)).catch(() => null);
      if (real === null || !isInside(root, real)) return { status: 'fallback' };
    }
  }
  return { status: 'proceed', glob, prefix };
};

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

const mapRgPath = async (root: string, rel: string, confined: boolean): Promise<string | null> => {
  const absolute = join(root, rel);
  const real = await realpath(absolute).catch(() => null);
  // A vanished path (e.g. a git-tracked file deleted from disk) must not be
  // resurrected as an absolute path; the JS glob path also drops it.
  if (real === null) return null;
  if (confined) {
    return isInside(root, real) ? relative(root, absolute) : null;
  }
  return real;
};

/**
 * Fast glob via `rg --files`. rg does the parallel traversal and native
 * ignore/hidden pruning; the custom brace/`**` matcher stays authoritative so
 * semantics match walkGlob. The JS walker remains the fallback when rg is
 * unavailable. A concrete literal prefix is passed as an explicit path (scopes
 * and overrides ignore for that subtree); a magic-rooted pattern that explicitly
 * names ignored trees runs unfiltered-by-ignore. Tracked files rg would hide
 * under a gitignore rule are unioned to preserve the walker's behavior.
 */
const ancestorDirectories = (files: readonly string[]): Set<string> => {
  const directories = new Set<string>();
  for (const file of files) {
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i += 1) directories.add(parts.slice(0, i).join('/'));
  }
  return directories;
};

/** Choose the rg --files scope/flags for a glob and return relative paths. */
const listRgGlobFiles = async (
  root: string,
  prefix: string,
  relax: boolean,
): Promise<string[] | null> => {
  const hidden = await includesHidden(root, prefix);
  if (prefix === '') {
    return listFilesWithRg({ cwd: root, unrestricted: relax, hidden, extraGlobExcludes: HARD_RG_EXCLUDES });
  }
  const exists = await lstat(join(root, prefix)).catch(() => null);
  if (exists === null) return [];
  // Scope to the named prefix; drop ignore only when needed so broad
  // non-ignored prefixes keep huge trees (e.g. worktree copies) pruned.
  return listFilesWithRg({
    cwd: root,
    paths: [prefix],
    unrestricted: relax,
    hidden,
    extraGlobExcludes: HARD_RG_EXCLUDES,
  });
};

const globViaRg = async (rawPattern: string, root: string, confined: boolean): Promise<string[] | null> => {
  const plan = await planRgScope(root, rawPattern, confined);
  if (plan.status === 'empty') return [];
  if (plan.status === 'fallback') return null;
  const { glob: pattern, prefix } = plan;

  const predicate = globPredicate(pattern);
  const relax = await patternReachesIgnored(root, pattern);
  const rootRelax = prefix === '' && relax;
  const rels = await listRgGlobFiles(root, prefix, relax);
  if (rels === null) return null;
  const gitIgnoredFlat = rootRelax ? await flatGitIgnored(root, pattern) : () => false;

  const matched = new Set<string>();
  const addIfMatch = (rel: string): void => {
    if (isIgnored(rel) || gitIgnoredFlat(rel)) return;
    if (predicate(rel)) matched.add(rel);
  };
  rels.forEach(addIfMatch);
  // rg --files lists files only; walkGlob also returns matching directories
  // (e.g. the exact brace pattern `{dist,build}`).
  for (const directory of ancestorDirectories(rels)) {
    if (!isIgnored(directory) && !gitIgnoredFlat(directory) && predicate(directory)) matched.add(directory);
  }
  // rg has no index awareness: keep force-tracked files that match .gitignore.
  const tracked = await listTrackedFiles(root).catch(() => []);
  tracked.forEach(addIfMatch);

  const mapped: string[] = [];
  for (const rel of matched) {
    const out = await mapRgPath(root, rel, confined);
    if (out !== null) mapped.push(out);
  }
  return mapped.sort();
};

/**
 * Ripgrep-backed content search. Null signals "use the JS scan fallback"
 * (rg missing, pattern unsupported, or an absolute/`..` glob that the JS
 * path handles with its workspace boundary).
 *
 * Performance strategy: a broad pattern with no concrete prefix (a recursive
 * TypeScript glob) runs rg with its native ignore pruning, and outside a git
 * work tree with hidden pruning, which is what makes a HOME workspace fast. When the glob literally names a prefix
 * (`dist` under a recursive glob, or `.unAgent/settings.toml`), that prefix is
 * passed as an explicit path argument: rg scopes to the subtree and searches
 * it even if ignored/hidden. The custom glob is still applied as a post-filter
 * so brace/recursive semantics stay identical to the JS matcher.
 */
const grepViaRg = async (root: string, confined: boolean, options: FsGrepOptions): Promise<FsGrepMatch[] | null> => {
  const plan = await planRgScope(root, options.glob, confined);
  if (plan.status === 'empty') return [];
  if (plan.status === 'fallback') return null;
  const { glob, prefix } = plan;

  const predicate = globPredicate(glob);
  const paths = prefix !== '' ? [prefix] : undefined;
  const relax = await patternReachesIgnored(root, glob);
  const rootRelax = prefix === '' && relax;
  const gitIgnoredFlat = rootRelax ? await flatGitIgnored(root, glob) : () => false;
  const matches = await searchWithRg({
    cwd: root,
    pattern: options.pattern,
    extraGlobExcludes: HARD_RG_EXCLUDES,
    maxMatches: options.maxMatches ?? 200,
    signal: options.signal,
    pathAllowed: (rel) => !isIgnored(rel) && !gitIgnoredFlat(rel) && predicate(rel),
    paths,
    // Mirror glob: ignore rules are dropped only for a pattern that reaches ignored entries.
    unrestricted: relax,
    hidden: await includesHidden(root, prefix),
  });
  if (matches === null) return null;

  // Normalize rg's traversal order to the same path/line order as the JS scan.
  matches.sort((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1));

  const out: FsGrepMatch[] = [];
  for (const match of matches) {
    const path = await mapRgPath(root, match.path, confined);
    if (path === null) continue;
    out.push({ path, line: match.line, text: match.text });
  }
  return out;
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
    async readFileHead(path, length) {
      const file = await open(await resolveReadRoots(path), 'r');
      try {
        const { size } = await file.stat();
        const bytes = Buffer.alloc(Math.min(length, size));
        const count = bytes.length === 0 ? 0 : (await file.read(bytes, 0, bytes.length, 0)).bytesRead;
        return { size, bytes: bytes.subarray(0, count) };
      } finally {
        await file.close();
      }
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
    const fast = await globViaRg(pattern, root, confined).catch(() => null);
    if (fast !== null) return fast;
    return confined ? globConfined(pattern, root) : globUnconfined(pattern, root);
  },
  async grep(options) {
    return grepViaRg(root, confined, options);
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
