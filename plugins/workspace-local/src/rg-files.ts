import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { resolveRgBinary } from './ripgrep.ts';

export interface ListFilesOptions {
  cwd: string;
  paths?: readonly string[];
  unrestricted?: boolean;
  /** Include hidden files; ignore rules still apply. */
  hidden?: boolean;
  extraGlobExcludes?: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

const isWindows = process.platform === 'win32';
const DEFAULT_TIMEOUT_MS = 120_000;

/** Normalize rg output separators; on POSIX backslashes are valid filename chars. */
const normalizePath = (p: string): string => (isWindows ? p.replaceAll('\\', '/') : p);

/** `rg --files` (NUL-framed); `null` means no binary or an argument error. */
export const listFilesWithRg = (options: ListFilesOptions): Promise<string[] | null> =>
  new Promise((resolvePromise) => {
    if (options.signal?.aborted) {
      resolvePromise([]);
      return;
    }
    void resolveRgBinary(options.cwd).then((binary) => {
      if (binary === null) {
        resolvePromise(null);
        return;
      }
      const args = ['--files', '--null', '--color', 'never', '--no-config'];
      // No --sort: it forces single-threaded traversal; callers sort the result.
      if (options.unrestricted) args.push('--no-ignore');
      if (options.unrestricted || options.hidden) args.push('--hidden');
      for (const exclude of options.extraGlobExcludes ?? []) args.push('--glob', exclude);
      if (options.paths && options.paths.length > 0) args.push('--', ...options.paths);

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
      const decoder = new StringDecoder('utf8');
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

      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(files);
      }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

      child.stderr?.on('data', () => {
        /* drain so a verbose error cannot fill the pipe and block rg */
      });

      const ingest = (chunk: string): void => {
        buffer += chunk;
        let nul = buffer.indexOf('\0');
        while (nul !== -1) {
          const record = buffer.slice(0, nul);
          buffer = buffer.slice(nul + 1);
          if (record) files.push(normalizePath(record));
          nul = buffer.indexOf('\0');
        }
      };

      child.stdout?.on('data', (chunk: Buffer) => ingest(decoder.write(chunk)));
      child.on('error', () => finish(null));
      child.on('close', (code: number | null) => {
        ingest(decoder.end());
        if (buffer) files.push(normalizePath(buffer));
        // 0/1 are fine (1 = no files). Exit 2 with no output is an argument
        // error -> signal fallback; with partial output keep rg's best effort.
        finish(code === 2 && files.length === 0 ? null : files);
      });
    });
  });
