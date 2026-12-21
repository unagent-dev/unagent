import { extname } from 'node:path';

import {
  imageMediaTypeFromExtension,
  MAX_IMAGE_BYTES,
  sniffImageMediaType,
  type ExecContext,
  type JsonValue,
  type ToolDefinition,
  type ToolResult,
} from '@unagent/contracts';

const ok = (output: JsonValue): ToolResult => ({ status: 'ok', output });
const failed = (message: string): ToolResult => ({ status: 'error', code: 'failed', message });

const field = <T>(input: JsonValue, key: string): T => (input as Record<string, unknown>)[key] as T;

/** Turns thrown errors (including workspace_escape) into tool results the model can read. */
const guarded = (run: ToolDefinition['execute']): ToolDefinition['execute'] => async (input, ctx) => {
  try {
    return await run(input, ctx);
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
};

export const readFileTool: ToolDefinition = {
  name: 'read_file',
  description: [
    'Read a UTF-8 text file, or an image (PNG/JPEG/WebP/GIF) which is returned to you as a visual image block.',
    'Optional 1-based start line and line count apply only to text files.',
  ].join(' '),
  input: {
    type: 'object',
    properties: { path: { type: 'string' }, offset: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1 } },
    required: ['path'],
    additionalProperties: false,
  },
  annotations: { readOnly: true },
  execute: guarded(async (input, ctx) => {
    const path = field<string>(input, 'path');
    // The extension is only a routing hint; bytes are sniffed to verify the real type.
    if (imageMediaTypeFromExtension(path) !== null) return readImageFile(path, ctx);
    // Hosts such as Feishu may cache images as generic `.bin`/extensionless
    // files (e.g. image-<hash>-image.bin). Probe those by magic bytes when the
    // workspace supports binary reads, falling back to UTF-8 text.
    if (ctx.fs.readBytes !== undefined && shouldProbeUnknownImage(path)) {
      return readProbedFile(path, ctx, input);
    }
    return readTextFile(path, ctx, input);
  }),
};

/** Generic/binary extensions and extensionless files that may actually be images. */
const PROBE_IMAGE_EXTENSIONS = new Set([
  'bin',
  'dat',
  'blob',
  'img',
  'image',
  'tmp',
  'cache',
  'attachment',
]);

const shouldProbeUnknownImage = (path: string): boolean => {
  const extension = extname(path).slice(1).toLowerCase();
  return extension === '' || PROBE_IMAGE_EXTENSIONS.has(extension);
};

const applyTextRange = (text: string, input: JsonValue): ToolResult => {
  const offset = field<number | undefined>(input, 'offset');
  const limit = field<number | undefined>(input, 'limit');
  if (offset === undefined && limit === undefined) return ok(text);
  const start = (offset ?? 1) - 1;
  return ok(text.split('\n').slice(start, limit === undefined ? undefined : start + limit).join('\n'));
};

const readTextFile = async (path: string, ctx: ExecContext, input: JsonValue): Promise<ToolResult> => {
  const text = await ctx.fs.readText(path);
  return applyTextRange(text, input);
};

/** Read an unknown-extension file: attach as an image when magic bytes match, else text. */
const readProbedFile = async (path: string, ctx: ExecContext, input: JsonValue): Promise<ToolResult> => {
  const resolveRead = ctx.fs.resolveRead ?? ctx.fs.resolve;
  const target = await resolveRead(path);
  const bytes = await ctx.fs.readBytes!(target);
  const mediaType = sniffImageMediaType(bytes);
  if (mediaType !== null) return attachImage(path, ctx, bytes, mediaType);
  return applyTextRange(new TextDecoder('utf-8', { fatal: false }).decode(bytes), input);
};

/** Validate size/storage and attach an already-sniffed image as a locator ref. */
const attachImage = async (
  path: string,
  ctx: ExecContext,
  bytes: Uint8Array,
  mediaType: NonNullable<ReturnType<typeof sniffImageMediaType>>,
): Promise<ToolResult> => {
  if (bytes.length > MAX_IMAGE_BYTES) {
    return failed(`read_file: image "${path}" is ${bytes.length} bytes, exceeding the ${MAX_IMAGE_BYTES} byte limit`);
  }
  if (ctx.storeImage === undefined) {
    return failed(`read_file: cannot attach image "${path}": image storage is not available in this session`);
  }
  const image = await ctx.storeImage({ mediaType, bytes });
  return {
    status: 'ok',
    output: `Read image "${path}" (${mediaType}, ${bytes.length} bytes); image attached.`,
    images: [image],
  };
};

/** Reads and validates an image whose extension already routes to the image path. */
const readImageFile = async (path: string, ctx: ExecContext): Promise<ToolResult> => {
  if (ctx.fs.readBytes === undefined) {
    return failed(`read_file cannot read image "${path}": this workspace does not support binary file reads`);
  }
  // Resolve through the read boundary (workspace + host-granted read roots)
  // before touching bytes; fall back to the root-only resolver on old fakes.
  const resolveRead = ctx.fs.resolveRead ?? ctx.fs.resolve;
  const target = await resolveRead(path);
  const bytes = await ctx.fs.readBytes(target);
  const mediaType = sniffImageMediaType(bytes);
  if (mediaType === null) {
    return failed(`read_file: "${path}" has an image extension but its bytes are not a supported image (PNG/JPEG/WebP/GIF)`);
  }
  return attachImage(path, ctx, bytes, mediaType);
};

export const writeFileTool: ToolDefinition = {
  name: 'write_file',
  description: 'Create or overwrite a UTF-8 text file inside the workspace.',
  input: {
    type: 'object',
    properties: { path: { type: 'string' }, content: { type: 'string' } },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  annotations: { destructive: true },
  execute: guarded(async (input, ctx) => {
    const content = field<string>(input, 'content');
    await ctx.fs.writeText(field<string>(input, 'path'), content);
    return ok(`wrote ${Buffer.byteLength(content)} bytes to ${field<string>(input, 'path')}`);
  }),
};

const countOf = (text: string, part: string): number => {
  let count = 0;
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + part.length)) count += 1;
  return count;
};

export const editFileTool: ToolDefinition = {
  name: 'edit_file',
  description: [
    'Replace text in an existing UTF-8 file. `old_text` must appear exactly once (copy it from read_file, with enough surrounding lines to be unique);',
    'set `replace_all` to replace every occurrence. Prefer this over write_file for changes to existing files.',
  ].join(' '),
  input: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      old_text: { type: 'string', minLength: 1 },
      new_text: { type: 'string' },
      replace_all: { type: 'boolean' },
    },
    required: ['path', 'old_text', 'new_text'],
    additionalProperties: false,
  },
  annotations: { destructive: true },
  execute: guarded(async (input, ctx) => {
    const path = field<string>(input, 'path');
    const oldText = field<string>(input, 'old_text');
    const newText = field<string>(input, 'new_text');
    if (oldText === newText) return failed('old_text and new_text are the same; nothing to change');
    const text = await ctx.fs.readText(path);
    const count = countOf(text, oldText);
    if (count === 0) return failed(`old_text was not found in ${path}; read the file again and copy the text exactly, including whitespace`);
    const all = field<boolean | undefined>(input, 'replace_all') === true;
    if (count > 1 && !all) return failed(`old_text appears ${count} times in ${path}; add surrounding lines to make it unique, or set replace_all`);
    // A function replacement keeps "$&"-style sequences in new_text literal.
    const updated = all ? text.split(oldText).join(newText) : text.replace(oldText, () => newText);
    await ctx.fs.writeText(path, updated);
    return ok(`replaced ${all ? count : 1} occurrence${(all ? count : 1) === 1 ? '' : 's'} in ${path}`);
  }),
};

const MAX_DIR_ENTRIES = 1_000;
const TYPE_ORDER = { dir: 0, symlink: 1, file: 2, other: 3 } as const;

export const listDirTool: ToolDefinition = {
  name: 'list_dir',
  description: 'List one directory level: subdirectories end with "/", files show their size in bytes, symlinks are marked "@". Use glob to search recursively.',
  input: { type: 'object', properties: { path: { type: 'string', description: 'Directory relative to the workspace; default ".".' } }, additionalProperties: false },
  annotations: { readOnly: true },
  execute: guarded(async (input, ctx) => {
    const path = field<string | undefined>(input, 'path') ?? '.';
    if (ctx.fs.list === undefined) return failed('this workspace cannot list directories; use glob');
    const entries = (await ctx.fs.list(path)).sort((a, b) => TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || a.name.localeCompare(b.name));
    if (entries.length === 0) return ok(`${path} is empty`);
    const lines = entries.slice(0, MAX_DIR_ENTRIES).map((entry) =>
      entry.type === 'dir' ? `${entry.name}/` : entry.type === 'symlink' ? `${entry.name}@` : entry.size === undefined ? entry.name : `${entry.name}  ${entry.size}`);
    if (entries.length > MAX_DIR_ENTRIES) lines.push(`... ${entries.length - MAX_DIR_ENTRIES} more`);
    return ok(lines.join('\n'));
  }),
};

const MAX_GLOB_RESULTS = 500;
const MAX_GREP_MATCHES = 200;

export const globTool: ToolDefinition = {
  name: 'glob',
  description: 'List workspace files matching a glob pattern such as "src/**/*.ts".',
  input: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'], additionalProperties: false },
  annotations: { readOnly: true },
  execute: guarded(async (input, ctx) => {
    const files = await ctx.fs.glob(field<string>(input, 'pattern'));
    const shown = files.slice(0, MAX_GLOB_RESULTS);
    return ok(files.length > shown.length ? [...shown, `... ${files.length - shown.length} more`] : shown);
  }),
};

export const grepTool: ToolDefinition = {
  name: 'grep',
  description: 'Search file contents with a JavaScript regular expression. Returns "path:line: text" lines.',
  input: {
    type: 'object',
    properties: { pattern: { type: 'string' }, glob: { type: 'string' } },
    required: ['pattern'],
    additionalProperties: false,
  },
  annotations: { readOnly: true },
  execute: guarded(async (input, ctx) => {
    const regex = new RegExp(field<string>(input, 'pattern'));
    const matches: string[] = [];
    for (const file of await ctx.fs.glob(field<string | undefined>(input, 'glob') ?? '**/*')) {
      if (ctx.signal.aborted || matches.length >= MAX_GREP_MATCHES) break;
      const text = await ctx.fs.readText(file).catch(() => null);
      if (text === null || text.includes('\u0000')) continue;
      text.split('\n').forEach((line, index) => {
        if (matches.length < MAX_GREP_MATCHES && regex.test(line)) matches.push(`${file}:${index + 1}: ${line}`);
      });
    }
    return ok(matches.length === 0 ? 'no matches' : matches.join('\n'));
  }),
};

export const FS_TOOLS: readonly ToolDefinition[] = [readFileTool, writeFileTool, editFileTool, listDirTool, globTool, grepTool];
