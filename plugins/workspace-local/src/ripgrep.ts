import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { StringDecoder } from 'node:string_decoder';
import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathDirs } from './shell-platform.ts';
import { isInside } from './boundary.ts';
import { findGitWorkTreeRoot } from './git-ignore.ts';

/**
 * Ripgrep-backed content search and file listing. The dependency-free JS scan
 * in tools.ts / glob.ts is the fallback when rg is unavailable or cannot
 * evaluate the pattern.
 *
 * Binary resolution:
 *   1. `UNAGENT_RG_BIN` (explicit override, absolute/validated)
 *   2. `vendor/<platform>-<arch>/rg[.exe]` staged by the CLI build/release
 *   3. the `@vscode/ripgrep` platform package (rgPath)
 *   4. `rg` on PATH, resolved per workspace (never a binary inside it)
 *
 * Stable sources are cached process-wide; PATH lookup stays root-specific.
 */

export interface RgMatch {
  /** `/`-separated path relative to the rg working directory. */
  path: string;
  line: number;
  text: string;
}

export interface SearchWithRgOptions {
  cwd: string;
  /** Regex source (JavaScript syntax); PCRE2 is attempted first for lookaround. */
  pattern: string;
  /** Explicit path arguments; a concrete prefix scopes the scan. */
  paths?: readonly string[];
  /** Include hidden/ignored files (only safe when paths scope the scan). */
  unrestricted?: boolean;
  /** Include hidden files; ignore rules still apply. */
  hidden?: boolean;
  /** Hard exclude globs, e.g. node_modules/.git. */
  extraGlobExcludes?: readonly string[];
  maxMatches?: number;
  /** Keep only matches whose path passes this predicate (custom glob policy). */
  pathAllowed?: (relativePath: string) => boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const isWindows = process.platform === 'win32';
const exeName = isWindows ? 'rg.exe' : 'rg';
const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_TIMEOUT_MS = 120_000;

/** Normalize rg output separators; on POSIX backslashes are valid filename chars. */
const normalizePath = (p: string): string => (isWindows ? p.replaceAll('\\', '/') : p);

const vendorCandidates = (): string[] => {
  const triple = `${process.platform}-${process.arch}`;
  const bases = [here, join(here, '..'), join(here, '..', '..'), join(here, '..', '..', '..')];
  const candidates = bases.map((base) => join(base, 'vendor', triple, exeName));
  candidates.push(join(here, '..', '..', '..', 'packages', 'cli', 'vendor', triple, exeName));
  return candidates;
};

const executableFile = async (file: string): Promise<boolean> => {
  try {
    await access(file, constants.X_OK);
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
};

const isAbsoluteLike = (p: string): boolean =>
  isWindows ? /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\') : p.startsWith('/');

const findOnPath = async (protectedRoots: readonly (string | null | undefined)[]): Promise<string | null> => {
  const roots = protectedRoots.filter((r): r is string => Boolean(r));
  const name = exeName;
  for (const dir of pathDirs(process.env.PATH)) {
    if (!dir || !isAbsoluteLike(dir)) continue;
    const file = join(dir, name);
    if (!(await executableFile(file))) continue;
    const resolved = await realpath(file).catch(() => null);
    // Match the git resolver: never trust a binary inside the workspace or its
    // enclosing git work tree (the session root may be a subdirectory).
    if (resolved && roots.some((root) => isInside(root, resolved))) continue;
    return file;
  }
  return null;
};

const resolveFromVscodeRipgrep = (): string | null => {
  try {
    // Concatenated spec keeps esbuild from statically bundling the optional
    // platform package; at runtime Node resolves it from the CLI package.
    const spec = '@vscode/' + 'ripgrep';
    const requireFromHere = createRequire(import.meta.url);
    const mod = requireFromHere(spec) as { rgPath?: unknown } | undefined;
    return typeof mod?.rgPath === 'string' ? mod.rgPath : null;
  } catch {
    return null;
  }
};

let cachedPreferred: Promise<string | null> | null = null;

const resolvePreferred = (): Promise<string | null> => {
  if (cachedPreferred) return cachedPreferred;
  cachedPreferred = (async () => {
    for (const candidate of vendorCandidates()) {
      if (await executableFile(candidate)) return candidate;
    }
    const vscode = resolveFromVscodeRipgrep();
    if (vscode && (await executableFile(vscode))) return vscode;
    return null;
  })();
  return cachedPreferred;
};

/** Resolve rg for a workspace root. PATH lookup is root-specific. */
export const resolveRgBinary = async (protectRoot?: string): Promise<string | null> => {
  const envBin = process.env.UNAGENT_RG_BIN?.trim();
  if (envBin) {
    // Relative overrides resolve against the daemon cwd, not the per-search cwd.
    const absolute = isAbsoluteLike(envBin) ? envBin : join(process.cwd(), envBin);
    return (await executableFile(absolute)) ? absolute : null;
  }
  const preferred = await resolvePreferred();
  if (preferred) return preferred;
  const worktreeRoot = protectRoot ? await findGitWorkTreeRoot(protectRoot).catch(() => null) : null;
  return findOnPath([protectRoot, worktreeRoot]);
};

/** Test hook: forget the memoized preferred resolution. */
export const resetRgBinaryCache = (): void => {
  cachedPreferred = null;
};

interface Attempt {
  pcre2: boolean;
  sort: boolean;
}

const buildContentArgs = (options: SearchWithRgOptions, attempt: Attempt): string[] => {
  // Keep rg's default Unicode mode so `.`/char classes match non-ASCII text;
  // the tool re-validates each line with its own (non-u) JS regex.
  const args = ['--color', 'never', '--no-config', '--json'];
  if (attempt.sort) args.push('--sort', 'path');
  if (attempt.pcre2) args.push('--pcre2');
  args.push('-e', options.pattern);
  if (options.unrestricted) args.push('--no-ignore');
  if (options.unrestricted || options.hidden) args.push('--hidden');
  for (const exclude of options.extraGlobExcludes ?? []) args.push('--glob', exclude);
  // `--` prevents user-derived prefixes starting with `-` being parsed as flags.
  if (options.paths && options.paths.length > 0) args.push('--', ...options.paths);
  return args;
};

/** rg's JSON carries text that is not valid UTF-8 as base64 `bytes`. */
interface RgText {
  text?: string;
  bytes?: string;
}

const decodeText = (value: RgText | undefined): string =>
  value?.text ?? Buffer.from(value?.bytes ?? '', 'base64').toString('utf8');

interface SpawnOutcome {
  matches: RgMatch[];
  /** rg exit 2 from a bad regex/arguments (retry/JS fallback appropriate). */
  invalidInvocation: boolean;
  spawnFailed: boolean;
  /** Stopped at `maxMatches`; there may be more. */
  capped?: boolean;
}

const spawnRg = (binary: string, args: string[], options: SearchWithRgOptions): Promise<SpawnOutcome> =>
  new Promise((resolvePromise) => {
    if (options.signal?.aborted) {
      resolvePromise({ matches: [], invalidInvocation: false, spawnFailed: false });
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(binary, args, {
        cwd: options.cwd,
        // Ignore stdin: an open pipe can make rg block on stdin with no path.
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: process.env,
      });
    } catch {
      resolvePromise({ matches: [], invalidInvocation: false, spawnFailed: true });
      return;
    }

    const matches: RgMatch[] = [];
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let stderr = '';
    let settled = false;
    let killed = false;
    let capped = false;

    const finish = (outcome: SpawnOutcome): void => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      resolvePromise(outcome);
    };

    const onAbort = (): void => {
      killed = true;
      child.kill('SIGKILL');
      finish({ matches, invalidInvocation: false, spawnFailed: false });
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
      finish({ matches, invalidInvocation: false, spawnFailed: false });
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });

    const acceptPath = (rel: string): boolean => (options.pathAllowed ? options.pathAllowed(rel) : true);

    const handleLine = (raw: string): void => {
      if (capped) return;
      let event: {
        type?: string;
        data?: { path?: { text?: string }; line_number?: number; lines?: RgText };
      };
      try {
        event = JSON.parse(raw);
      } catch {
        return;
      }
      if (event.type !== 'match' || !event.data?.path?.text) return;
      const rel = normalizePath(event.data.path.text);
      if (!acceptPath(rel)) return;
      const text = decodeText(event.data.lines).replace(/\n$/, ''); // keep a trailing \r for CRLF parity
      matches.push({ path: rel, line: event.data.line_number ?? 1, text });
      if (options.maxMatches !== undefined && matches.length >= options.maxMatches) {
        capped = true;
        killed = true;
        child.kill('SIGKILL');
        finish({ matches, invalidInvocation: false, spawnFailed: false, capped });
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line) handleLine(line);
        if (capped) break;
        newline = buffer.indexOf('\n');
      }
    });

    child.on('error', () => finish({ matches, invalidInvocation: false, spawnFailed: true }));

    child.on('close', (code: number | null) => {
      buffer += decoder.end();
      if (buffer.trim()) handleLine(buffer);
      if (killed) {
        finish({ matches, invalidInvocation: false, spawnFailed: false });
        return;
      }
      // 0 = matches, 1 = no matches. Exit 2 mixes bad regex/flags with ordinary
      // traversal/read errors; keep results already collected in the latter case.
      if (code === 2) {
        const badInvocation =
          matches.length === 0 &&
          /regex|parse|literal|unrecognized|unexpected|unknown option|invalid value|PCRE2|flag|argument/i.test(stderr);
        finish({ matches, invalidInvocation: badInvocation, spawnFailed: false });
        return;
      }
      finish({ matches, invalidInvocation: false, spawnFailed: false });
    });
  });

/** Content search; `null` means no binary or an unsupported invocation (JS fallback). */
export const searchWithRg = async (options: SearchWithRgOptions): Promise<RgMatch[] | null> => {
  const binary = await resolveRgBinary(options.cwd);
  if (binary === null) return null;

  // Look-around is unsupported by the default Rust regex engine; PCRE2 handles it.
  const needsPcre2 = /\(\?<[=!]|\(\?[=!]/.test(options.pattern);
  const run = (sort: boolean): Promise<SpawnOutcome> => spawnRg(binary, buildContentArgs(options, { pcre2: needsPcre2, sort }), options);

  // `--sort` makes rg search on one thread, several times slower. Only a capped
  // result needs it: which matches arrive first is random without the order.
  const unsorted = await run(false);
  if (unsorted.spawnFailed || unsorted.invalidInvocation) return null;
  if (!unsorted.capped) return unsorted.matches;
  const sorted = await run(true);
  return sorted.spawnFailed || sorted.invalidInvocation ? unsorted.matches : sorted.matches;
};
