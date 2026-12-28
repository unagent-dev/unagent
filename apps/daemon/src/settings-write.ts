import { readFile, writeFile } from 'node:fs/promises';
import { renameWithRetry, type ModelChoice } from '@unagent/contracts';
import { findTableHeader, removeTable, setTableKey } from './toml-edit.ts';

/** What `[selected_model]` should say: a `[models.x]` name, or a provider and the id it serves. */
export type SelectedModelWrite = { name: string } | { provider: string; model: string };

/**
 * What to write for a chosen model: a model served by `[providers.x]` is recorded
 * as that provider plus its own id, so discovery names it the same way next start;
 * a `[models.x]` entry is recorded by name.
 */
export const selectedModelTarget = (choice: ModelChoice, providers: readonly string[]): SelectedModelWrite => {
  const id = choice.info?.id;
  return providers.includes(choice.provider) && id !== undefined ? { provider: choice.provider, model: id } : { name: choice.name };
};

const HEADER = /^\[\s*selected_model\s*\]\s*$/;
const NEXT_TABLE = /^\s*\[/;
const INLINE = /^\s*selected_model\s*=/;

/** A TOML basic string; model ids may hold `/` and `.`, so quoting is not optional. */
const quote = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

const HEADER_LINE = '[selected_model]';

/** The managed keys of [selected_model]; everything else is left untouched. */
const MANAGED_KEYS = ['name', 'provider', 'model', 'reasoning_effort', 'context_window', 'trigger_ratio'] as const;
const managedKeyPattern = (key: string): RegExp => new RegExp(`^\\s*${key}\\s*=`);
const isManagedKeyLine = (line: string): boolean => MANAGED_KEYS.some((key) => managedKeyPattern(key).test(line));

/**
 * The key/value lines to write. Only a concrete effort string is emitted:
 * null is an explicit reset and undefined is a model switch that carried no
 * effort (the kernel clears its override in both cases), so neither leaves a
 * stale line.
 */
const assignmentLines = (
  target: SelectedModelWrite,
  effort?: string | null,
  contextWindow?: number,
  triggerRatio?: number,
): string[] => {
  const identity = 'name' in target
    ? [`name = ${quote(target.name)}`]
    : [`provider = ${quote(target.provider)}`, `model = ${quote(target.model)}`];
  const effortLine = typeof effort === 'string' && effort !== ''
    ? [`reasoning_effort = ${quote(effort)}`]
    : [];
  const contextLine = typeof contextWindow === 'number' && Number.isInteger(contextWindow) && contextWindow >= 1000
    ? [`context_window = ${contextWindow}`]
    : [];
  const ratioLine = typeof triggerRatio === 'number' && triggerRatio >= 0 && triggerRatio <= 1
    ? [`trigger_ratio = ${triggerRatio}`]
    : [];
  return [...identity, ...effortLine, ...contextLine, ...ratioLine];
};

/** The full replacement block (header + keys), used for the inline/append forms. */
const blockLines = (
  target: SelectedModelWrite,
  effort?: string | null,
  contextWindow?: number,
  triggerRatio?: number,
): string[] => [
  HEADER_LINE,
  ...assignmentLines(target, effort, contextWindow, triggerRatio),
];

/**
 * The same file with `[selected_model]` replaced in place. Everything else — the
 * comments, the key order, the other tables — is left exactly as the operator
 * wrote it, which a parse-and-print round trip would not manage. The selected
 * block itself is normalized to its identity keys plus, when given, effort.
 *
 * `effort`: a string sets `reasoning_effort`; null (explicit default) or omitted
 * (a model-only switch with no ladder choice) removes any existing effort line,
 * matching the session's cleared override so a restart cannot re-pin the old
 * model's level onto the new one.
 */
export const renderSelectedModel = (
  text: string,
  target: SelectedModelWrite,
  effort?: string | null,
  contextWindow?: number,
  triggerRatio?: number,
): string => {
  const next = rewrite(text, target, effort, contextWindow, triggerRatio);
  // A file that ended with a newline keeps ending with one, so the same choice is not written twice.
  return text.endsWith('\n') && !next.endsWith('\n') ? `${next}\n` : next;
};

const rewrite = (
  text: string,
  target: SelectedModelWrite,
  effort: string | null | undefined,
  contextWindow: number | undefined,
  triggerRatio: number | undefined,
): string => {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => HEADER.test(line));
  if (start >= 0) {
    let end = start + 1;
    while (end < lines.length && !NEXT_TABLE.test(lines[end] ?? '')) end += 1;
    const region = lines.slice(start + 1, end);
    const canonical = assignmentLines(target, effort, contextWindow, triggerRatio);
    // Surgical key-level edit: replace the first managed key line with the
    // canonical key set and drop the other stale managed lines, while keeping
    // every comment, blank line and unknown key (including a trailing commented
    // reference appendix that has no uncommented table header) byte-for-byte.
    let inserted = false;
    const nextRegion: string[] = [];
    for (const line of region) {
      if (isManagedKeyLine(line)) {
        if (!inserted) {
          nextRegion.push(...canonical);
          inserted = true;
        }
      } else {
        nextRegion.push(line);
      }
    }
    if (!inserted) nextRegion.unshift(...canonical);
    return [...lines.slice(0, start + 1), ...nextRegion, ...lines.slice(end)].join('\n');
  }
  const inline = lines.findIndex((line) => INLINE.test(line));
  if (inline >= 0) {
    // The inline `selected_model = "x"` form has no block to preserve.
    return [...lines.slice(0, inline), ...blockLines(target, effort, contextWindow, triggerRatio), ...lines.slice(inline + 1)].join('\n');
  }
  const body = text.replace(/\s*$/, '');
  return `${body === '' ? '' : `${body}\n\n`}${blockLines(target, effort, contextWindow, triggerRatio).join('\n')}\n`;
};

/** Rewrites settings.toml so the next daemon start runs the model/effort/window this session chose. */
export const writeSelectedModel = (
  file: string,
  target: SelectedModelWrite,
  effort?: string | null,
  contextWindow?: number,
  triggerRatio?: number,
): Promise<void> =>
  editSettingsFile(file, (text) => renderSelectedModel(text, target, effort, contextWindow, triggerRatio));

/** Updates only `[selected_model].trigger_ratio`, preserving model identity and other keys. */
export const renderSelectedTriggerRatio = (text: string, ratio: number): string => {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => HEADER.test(line));
  const assignment = `trigger_ratio = ${ratio}`;
  if (start >= 0) {
    let end = start + 1;
    while (end < lines.length && !NEXT_TABLE.test(lines[end] ?? '')) end += 1;
    let inserted = false;
    const region = lines.slice(start + 1, end).map((line) => {
      if (managedKeyPattern('trigger_ratio').test(line)) {
        if (inserted) return '';
        inserted = true;
        return assignment;
      }
      return line;
    });
    if (!inserted) {
      let last = region.length - 1;
      while (last >= 0 && region[last]?.trim() === '') last -= 1;
      region.splice(last + 1, 0, assignment);
    }
    const next = [...lines.slice(0, start + 1), ...region, ...lines.slice(end)].join('\n');
    return text.endsWith('\n') && !next.endsWith('\n') ? `${next}\n` : next;
  }
  const body = text.replace(/\s*$/, '');
  return `${body === '' ? '' : `${body}\n\n`}[selected_model]\n${assignment}\n`;
};

/** Persists a panel-selected compaction ratio under [selected_model]. */
export const writeSelectedTriggerRatio = (file: string, ratio: number): Promise<void> =>
  editSettingsFile(file, (text) => renderSelectedTriggerRatio(text, ratio));

/**
 * Runs one read-modify-write edit of a settings file. Edits of the same file
 * wait for each other, so two commands (for example `/model` and `/autocompact`
 * at the same moment) cannot each overwrite the other's change.
 */
const editSettingsFile = async (file: string, render: (text: string) => string | Promise<string>): Promise<void> => {
  const previous = pending.get(file) ?? Promise.resolve();
  const edit = previous.catch(() => undefined).then(async () => {
    const text = await readFile(file, 'utf8');
    const next = await render(text);
    if (next !== text) await atomicWrite(file, next);
  });
  pending.set(file, edit);
  try {
    await edit;
  } finally {
    if (pending.get(file) === edit) pending.delete(file);
  }
};
const pending = new Map<string, Promise<void>>();
let tempCounter = 0;

const atomicWrite = async (file: string, content: string): Promise<void> => {
  // Written next to the file and renamed: a half-written settings.toml would stop the daemon.
  const temp = `${file}.tmp-${process.pid}-${++tempCounter}`;
  await writeFile(temp, content, { encoding: 'utf8', mode: 0o600 });
  await renameWithRetry(temp, file);
};

const AUTO_COMPACT_KEY = 'auto_compact';
const KEY_LINE = /^\s*auto_compact\s*=/;
const DOTTED_KEY_LINE = /^\s*agent\.auto_compact\s*=/;
const ANY_KEY_LINE = /^\s*[A-Za-z0-9_-]+\s*=/;
const TABLE_HEADER = /^\s*\[/;

/** Line after the table starting at `header`: its keys, and whatever comments or blank lines follow them. */
const tableEnd = (lines: readonly string[], header: number): number => {
  let end = header + 1;
  while (end < lines.length && !TABLE_HEADER.test(lines[end] ?? '')) end += 1;
  while (end > header + 1 && (lines[end - 1] ?? '').trim() === '') end -= 1;
  return end;
};

const OUTSIDE_STRINGS = /"(?:\\.|[^"\\])*"|'[^']*'/g;

/** How many brackets a line opens outside its strings; a multi-line array or inline table is one value. */
const openBrackets = (line: string): number => {
  const code = line.replace(OUTSIDE_STRINGS, '');
  return (code.match(/[[{]/g)?.length ?? 0) - (code.match(/[\]}]/g)?.length ?? 0);
};

/**
 * Where a new key belongs: after the whole value of the table's last key, so
 * trailing comments stay below it and a value written over several lines is
 * never split.
 */
const lastValueEnd = (lines: readonly string[], header: number, end: number): number => {
  let insertion = header + 1;
  let open = 0;
  for (let index = header + 1; index < end; index += 1) {
    const line = lines[index] ?? '';
    if (open === 0 && !ANY_KEY_LINE.test(line)) continue;
    open += openBrackets(line);
    insertion = index + 1;
    if (open <= 0) open = 0;
  }
  return insertion;
};

/** Whether the table holds nothing but blank lines, so removing it loses nothing. */
const tableIsEmpty = (lines: readonly string[], header: number, end: number): boolean =>
  lines.slice(header + 1, end).every((line) => line.trim() === '');

/**
 * The same file with `[agent] auto_compact` set to `tokens`, or removed for
 * null. Only that key changes: an existing table gains the key after its last
 * key, a file without the table gets one appended, and clearing the key drops
 * a table that this command created and nothing else uses.
 */
export const renderAutoCompactTokens = (text: string, tokens: number | null): string => {
  const lines = text.split('\n');
  // `agent.auto_compact = 400000` at the root names the same key as the table form.
  const dotted = lines.findIndex((line) => DOTTED_KEY_LINE.test(line));
  if (dotted !== -1) {
    if (tokens === null) {
      lines.splice(dotted, 1);
      return lines.join('\n');
    }
    lines[dotted] = `agent.${AUTO_COMPACT_KEY} = ${tokens}`;
    return lines.join('\n');
  }
  const header = findTableHeader(lines, ['agent']);
  if (header === -1) return tokens === null ? text : setTableKey(text, ['agent'], AUTO_COMPACT_KEY, String(tokens));
  const end = tableEnd(lines, header);
  const index = lines.findIndex((line, position) => position > header && position < end && KEY_LINE.test(line));
  if (tokens === null) {
    if (index === -1) return text;
    lines.splice(index, 1);
    // Drop the table only when this command created it: no other key and no comment would be lost.
    if (!tableIsEmpty(lines, header, tableEnd(lines, header))) return lines.join('\n');
    return removeTable(lines.join('\n'), ['agent']).replace(/([^\n]\n)\n$/, '$1');
  }
  if (index !== -1) {
    lines[index] = `${AUTO_COMPACT_KEY} = ${tokens}`;
    return lines.join('\n');
  }
  lines.splice(lastValueEnd(lines, header, end), 0, `${AUTO_COMPACT_KEY} = ${tokens}`);
  return lines.join('\n');
};

/** Rewrites settings.toml so the next daemon start keeps the `/autocompact` limit. */
export const writeAutoCompactTokens = (file: string, tokens: number | null): Promise<void> =>
  editSettingsFile(file, (text) => renderAutoCompactTokens(text, tokens));
