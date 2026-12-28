import { readFile, writeFile } from 'node:fs/promises';
import { renameWithRetry, type ModelChoice } from '@unagent/contracts';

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
export const writeSelectedModel = async (
  file: string,
  target: SelectedModelWrite,
  effort?: string | null,
  contextWindow?: number,
  triggerRatio?: number,
): Promise<void> => {
  const text = await readFile(file, 'utf8');
  const next = renderSelectedModel(text, target, effort, contextWindow, triggerRatio);
  if (next === text) return;
  await atomicWrite(file, next);
};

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
export const writeSelectedTriggerRatio = async (file: string, ratio: number): Promise<void> => {
  const text = await readFile(file, 'utf8');
  const next = renderSelectedTriggerRatio(text, ratio);
  if (next === text) return;
  await atomicWrite(file, next);
};

const atomicWrite = async (file: string, content: string): Promise<void> => {
  // Written next to the file and renamed: a half-written settings.toml would stop the daemon.
  const temp = `${file}.tmp-${process.pid}`;
  await writeFile(temp, content, { encoding: 'utf8', mode: 0o600 });
  await renameWithRetry(temp, file);
};
