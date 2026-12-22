import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathDirs } from './shell-platform.ts';
import { isInside } from './boundary.ts';

/**
 * Ripgrep-backed content search. The dependency-free JS scan in tools.ts is
 * the fallback when rg is unavailable or cannot evaluate the pattern.
 *
 * Binary resolution order:
 *   1. `UNAGENT_RG_BIN` (explicit override, same convention as UNAGENT_TUI_BIN)
 *   2. `vendor/<platform>-<arch>/rg[.exe]` staged by the CLI build/release
 *   3. the `@vscode/ripgrep` platform package (rgPath)
 *   4. `rg` on PATH (never a binary inside the protected workspace root)
 *
 * The resolved binary is cached for the process lifetime.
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
  /** Explicit path arguments; a concrete prefix scopes the scan and overrides ignore for it. */
  paths?: readonly string[];
  /** Include hidden/ignored files (only safe when paths scope the scan to a named prefix). */
  unrestricted?: boolean;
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

const vendorCandidates = (): string[] => {
  const triple = `${process.platform}-${process.arch}`;
  const bases = [here, join(here, '..'), join(here, '..', '..'), join(here, '..', '..', '..')];
  const candidates = bases.map((base) => join(base, 'vendor', triple, exeName));
  // Source checkout: packages/cli/vendor is where the CLI build stages binaries.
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

const findOnPath = async (protectRoot?: string): Promise<string | null> => {
  const name = isWindows ? 'rg.exe' : 'rg';
  for (const dir of pathDirs(process.env.PATH)) {
    if (!dir || !isAbsoluteLike(dir)) continue;
    const file = join(dir, name);
    if (!(await executableFile(file))) continue;
    if (protectRoot) {
      const resolved = await realpath(file).catch(() => null);
      if (resolved !== null && isInside(protectRoot, resolved)) continue;
    }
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

let cachedBinary: Promise<string | null> | null = null;

/** Resolve the rg binary once. */
export const resolveRgBinary = (protectRoot?: string): Promise<string | null> => {
  if (cachedBinary) return cachedBinary;
  cachedBinary = (async () => {
    const envBin = process.env.UNAGENT_RG_BIN?.trim();
    if (envBin) {
      // An explicit override is trusted; an unusable path must not silently
      // switch to a different binary the user did not choose.
      return (await executableFile(envBin)) ? envBin : null;
    }
    for (const candidate of vendorCandidates()) {
      if (await executableFile(candidate)) return candidate;
    }
    const vscode = resolveFromVscodeRipgrep();
    if (vscode && (await executableFile(vscode))) return vscode;
    return findOnPath(protectRoot);
  })();
  return cachedBinary;
};

/** Test hook: forget the memoized resolution (e.g. after changing UNAGENT_RG_BIN). */
export const resetRgBinaryCache = (): void => {
  cachedBinary = null;
};

interface Attempt {
  pcre2: boolean;
  sort: boolean;
}

const buildArgs = (options: SearchWithRgOptions, attempt: Attempt): string[] => {
  const args = ['--color', 'never', '--json'];
  if (attempt.sort) args.push('--sort', 'path');
  if (attempt.pcre2) args.push('--pcre2');
  args.push('-e', options.pattern);
  if (options.unrestricted) args.push('--no-ignore', '--hidden');
  for (const exclude of options.extraGlobExcludes ?? []) args.push('--glob', exclude);
  // Positional paths come last; an explicit path overrides ignore/hidden for
  // that subtree and keeps the scan scoped to a concrete prefix.
  for (const path of options.paths ?? []) args.push(path);
  return args;
};

const normalizeRel = (p: string): string => p.replaceAll('\\', '/');

interface SpawnOutcome {
  matches: RgMatch[];
  /** rg exit code 2: bad regex/arguments; a retry or the JS fallback may help. */
  invalidInvocation: boolean;
  spawnFailed: boolean;
}

const spawnRg = (binary: string, args: string[], options: SearchWithRgOptions): Promise<SpawnOutcome> =>
  new Promise((resolvePromise) => {
    let child: ChildProcess;
    try {
      child = spawn(binary, args, {
        cwd: options.cwd,
        // Ignore stdin: with no path argument an open stdin pipe can make rg
        // block on stdin instead of scanning cwd.
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: process.env,
      });
    } catch {
      resolvePromise({ matches: [], invalidInvocation: false, spawnFailed: true });
      return;
    }

    const matches: RgMatch[] = [];
    let stderr = '';
    let settled = false;
    let killed = false;
    let buffer = '';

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
    if (options.signal?.aborted) onAbort();

    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
      finish({ matches, invalidInvocation: false, spawnFailed: false });
    }, options.timeoutMs ?? 120_000);

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line) handleLine(line);
        newline = buffer.indexOf('\n');
      }
    });

    const acceptPath = (rel: string): boolean => (options.pathAllowed ? options.pathAllowed(rel) : true);

    const handleLine = (raw: string): void => {
      let event: {
        type?: string;
        data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } };
      };
      try {
        event = JSON.parse(raw);
      } catch {
        return;
      }
      if (event.type !== 'match' || !event.data?.path?.text) return;
      const rel = normalizeRel(event.data.path.text);
      if (!acceptPath(rel)) return;
      const text = (event.data.lines?.text ?? '').replace(/\r?\n$/, '');
      matches.push({ path: rel, line: event.data.line_number ?? 1, text });
      if (options.maxMatches !== undefined && matches.length >= options.maxMatches) {
        killed = true;
        child.kill('SIGKILL');
        finish({ matches, invalidInvocation: false, spawnFailed: false });
      }
    };

    child.on('error', () => {
      finish({ matches, invalidInvocation: false, spawnFailed: true });
    });

    child.on('close', (code: number | null) => {
      if (killed) {
        finish({ matches, invalidInvocation: false, spawnFailed: false });
        return;
      }
      // 0 = matches, 1 = no matches, 2 = error (bad regex/arguments).
      void stderr;
      finish({ matches, invalidInvocation: code === 2, spawnFailed: false });
    });
  });

/**
 * Run rg and return filtered matches. `null` means no usable binary or the
 * pattern could not be evaluated by any rg variant; the caller should fall back
 * to its own scan. An empty array is a successful search with no hits.
 */
export const searchWithRg = async (options: SearchWithRgOptions): Promise<RgMatch[] | null> => {
  const binary = await resolveRgBinary(options.cwd);
  if (binary === null) return null;

  const attempts: Attempt[] = [
    { pcre2: true, sort: true },
    { pcre2: false, sort: true },
    { pcre2: false, sort: false },
  ];
  for (const attempt of attempts) {
    const outcome = await spawnRg(binary, buildArgs(options, attempt), options);
    if (outcome.spawnFailed) return null;
    if (!outcome.invalidInvocation) return outcome.matches;
  }
  return null;
};

export interface ListFilesOptions {
  cwd: string;
  /** Extra rg globs (e.g. the caller's pattern in relax mode). */
  globs?: readonly string[];
  /** Positional paths; a concrete prefix scopes the listing and overrides ignore. */
  paths?: readonly string[];
  /** Include hidden/ignored files (caller applies its own policy). */
  unrestricted?: boolean;
  extraGlobExcludes?: readonly string[];
  signal?: AbortSignal;
}

/** `rg --files`; null means no usable binary or an invocation error. */
export const listFilesWithRg = (options: ListFilesOptions): Promise<string[] | null> =>
  new Promise((resolvePromise) => {
    resolveRgBinary(options.cwd).then((binary) => {
      if (binary === null) {
        resolvePromise(null);
        return;
      }
      const args = ['--files', '--sort', 'path', '--color', 'never'];
      if (options.unrestricted) args.push('--no-ignore', '--hidden');
      for (const glob of options.globs ?? []) args.push('--glob', glob);
      for (const exclude of options.extraGlobExcludes ?? []) args.push('--glob', exclude);
      for (const path of options.paths ?? []) args.push(path);

      let child: ChildProcess;
      try {
        child = spawn(binary, args, {
          cwd: options.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: process.env,
        });
      } catch {
        resolvePromise(null);
        return;
      }

      const files: string[] = [];
      let buffer = '';
      let settled = false;
      const finish = (value: string[] | null): void => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        resolvePromise(value);
      };
      const onAbort = (): void => {
        child.kill('SIGKILL');
        finish(files);
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (options.signal?.aborted) onAbort();
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(files);
      }, 120_000);

      child.stdout?.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) files.push(line.replaceAll('\\', '/'));
          newline = buffer.indexOf('\n');
        }
      });
      child.on('error', () => finish(null));
      child.on('close', (code: number | null) => {
        // 0/1 are fine (1 = no files); 2 is a bad argument.
        finish(code === 2 ? null : files);
      });
    });
  });
