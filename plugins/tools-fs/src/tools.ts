import { extname } from 'node:path';
import {
  imageMediaTypeFromExtension,
  sniffImageMediaType,
  type ExecContext,
  type JsonValue,
  type ToolDefinition,
  type ToolResult,
} from '@unagent/contracts';
import { prepareReadImage } from './read-image.ts';

// Local file input, not the RPC attachment upload or a model provider limit.
const MAX_LOCAL_IMAGE_BYTES = 128 * 1024 * 1024;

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
    'Read a UTF-8 text file, or a local image up to 128 MiB (PNG/JPEG/WebP/GIF) which is returned to you as a visual image block.',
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
    const extension = extname(path).toLowerCase();
    if (extension === '.bin' || extension === '.dat') {
      return failed(`read_file: cannot read binary ${extension} files. For an image, use a copy with its image extension.`);
    }
    const imageExtension = imageMediaTypeFromExtension(path) !== null;
    if (imageExtension || (ctx.fs.readBytes !== undefined && extension === '')) {
      return readBinaryCandidate(path, ctx, input, imageExtension);
    }
    return readTextFile(path, ctx, input);
  }),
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

const oversizedImage = (path: string, size: number): ToolResult =>
  failed(`read_file: image "${path}" is ${size} bytes; the local image limit is 128 MiB (${MAX_LOCAL_IMAGE_BYTES} bytes). Resize or export a smaller copy and read that file.`);

/** Validate size/storage and attach an already-sniffed image as a locator ref. */
const attachImage = async (
  path: string,
  ctx: ExecContext,
  bytes: Uint8Array,
  mediaType: NonNullable<ReturnType<typeof sniffImageMediaType>>,
): Promise<ToolResult> => {
  if (bytes.length > MAX_LOCAL_IMAGE_BYTES) return oversizedImage(path, bytes.length);
  if (ctx.storeImage === undefined) {
    return failed(`read_file: cannot attach image "${path}": image storage is not available in this session`);
  }
  const display = await prepareReadImage(bytes, mediaType);
  const ref = await ctx.storeImage({ bytes: display.bytes, mediaType: display.mediaType });
  // Preserve full resolution for later use, without sending a second image.
  const image = display.bytes === bytes ? ref : { ...ref, original: await ctx.storeImage({ mediaType, bytes }) };
  const attachment = display.bytes === bytes ? 'image attached' : `display copy attached (${display.mediaType}, ${display.bytes.length} bytes)`;
  return {
    status: 'ok',
    output: `Read image "${path}" (${mediaType}, ${bytes.length} bytes); ${attachment}.${display.note}`,
    images: [image],
  };
};

// Extensionless files may be images or plain text: inspect before a full read.
const readBinaryCandidate = async (path: string, ctx: ExecContext, input: JsonValue, imageExtension: boolean): Promise<ToolResult> => {
  if (ctx.fs.readBytes === undefined) {
    return failed(`read_file cannot read image "${path}": this workspace does not support binary file reads`);
  }
  const target = await (ctx.fs.resolveRead ?? ctx.fs.resolve)(path);
  // Twelve bytes cover every supported signature, including RIFF....WEBP.
  const head = await ctx.fs.readFileHead?.(target, imageExtension ? 0 : 12);
  if (head && head.size > MAX_LOCAL_IMAGE_BYTES && (imageExtension || sniffImageMediaType(head.bytes) !== null)) {
    return oversizedImage(path, head.size);
  }
  const bytes = await ctx.fs.readBytes(target);
  const mediaType = sniffImageMediaType(bytes);
  if (mediaType !== null) return attachImage(path, ctx, bytes, mediaType);
  if (imageExtension) {
    return failed(`read_file: "${path}" has an image extension but its bytes are not a supported image (PNG/JPEG/WebP/GIF)`);
  }
  return applyTextRange(new TextDecoder('utf-8', { fatal: false }).decode(bytes), input);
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
const MAX_GREP_LINE = 400;
/** Files read at the same time; a batch is scanned in order, so results do not depend on which read ends first. */
const GREP_READS = 8;
/** Characters kept before the match when a long line is shortened. */
const GREP_LEAD = 100;

/** A matching line, or the part around the match when the line is very long (minified code, data files). */
const grepExcerpt = (line: string, matchIndex: number): string => {
  if (line.length <= MAX_GREP_LINE) return line;
  const start = Math.max(0, Math.min(matchIndex - GREP_LEAD, line.length - MAX_GREP_LINE));
  const end = start + MAX_GREP_LINE;
  return `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''} [line of ${line.length} chars]`;
};

export const globTool: ToolDefinition = {
  name: 'glob',
  description: 'List workspace files matching a glob pattern such as "src/**/*.ts". Skips files git ignores unless the pattern names their path, e.g. "dist/**/*.js".',
  input: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'], additionalProperties: false },
  annotations: { readOnly: true },
  execute: guarded(async (input, ctx) => {
    const files = await ctx.fs.glob(field<string>(input, 'pattern'));
    const shown = files.slice(0, MAX_GLOB_RESULTS);
    return ok(files.length > shown.length ? [...shown, `... ${files.length - shown.length} more`] : shown);
  }),
};

/** Appends the matching lines of one file, up to the limit for the whole search. */
const collectMatches = (file: string, text: string, regex: RegExp, matches: string[]): void => {
  for (const [index, line] of text.split('\n').entries()) {
    if (matches.length >= MAX_GREP_MATCHES) return;
    const at = line.search(regex);
    if (at >= 0) matches.push(`${file}:${index + 1}: ${grepExcerpt(line, at)}`);
  }
};

export const grepTool: ToolDefinition = {
  name: 'grep',
  description: 'Search file contents with a JavaScript regular expression. Returns "path:line: text" lines. Skips files git ignores unless `glob` names their path.',
  input: {
    type: 'object',
    properties: { pattern: { type: 'string' }, glob: { type: 'string' } },
    required: ['pattern'],
    additionalProperties: false,
  },
  annotations: { readOnly: true },
  execute: guarded(async (input, ctx) => {
    const pattern = field<string>(input, 'pattern');
    const regex = new RegExp(pattern);
    const glob = field<string | undefined>(input, 'glob');
    const matches: string[] = [];
    // Native ripgrep path (bundled/system). Returns null when rg is missing or
    // cannot evaluate the pattern; the dependency-free batched scan below keeps
    // working (and shares the same output/limit semantics).
    if (ctx.fs.grep) {
      let native: { path: string; line: number; text: string }[] | null;
      try {
        native = await ctx.fs.grep({ pattern, glob, maxMatches: MAX_GREP_MATCHES, signal: ctx.signal });
      } catch {
        native = null;
      }
      if (native !== null) {
        for (const match of native) {
          if (matches.length >= MAX_GREP_MATCHES) break;
          const at = match.text.search(regex);
          if (at >= 0) matches.push(`${match.path}:${match.line}: ${grepExcerpt(match.text, at)}`);
        }
        return ok(matches.length === 0 ? 'no matches' : matches.join('\n'));
      }
    }

    const files = await ctx.fs.glob(glob ?? '**/*');
    for (let start = 0; start < files.length; start += GREP_READS) {
      if (ctx.signal.aborted || matches.length >= MAX_GREP_MATCHES) break;
      const batch = files.slice(start, start + GREP_READS);
      const texts = await Promise.all(batch.map((file) => ctx.fs.readText(file).catch(() => null)));
      batch.forEach((file, index) => {
        const text = texts[index] ?? null;
        if (text !== null && !text.includes('\u0000')) collectMatches(file, text, regex, matches);
      });
    }
    return ok(matches.length === 0 ? 'no matches' : matches.join('\n'));
  }),
};

export const FS_TOOLS: readonly ToolDefinition[] = [readFileTool, writeFileTool, editFileTool, listDirTool, globTool, grepTool];
