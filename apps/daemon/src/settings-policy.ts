import { readFile } from 'node:fs/promises';
import { parse } from 'smol-toml';
import { hashText } from '@unagent/protocol';

/**
 * Settings keys re-read when a new session is created and captured in its
 * session/created event. Changing them must not restart a shared daemon.
 */
export const SESSION_RELOADABLE_SETTING_PATHS = [
  ['agent', 'max_script_calls'],
  ['agent', 'script_hint_after'],
  ['agent', 'max_steps'],
  ['agent', 'default_presentation'],
  ['agent', 'disabled_tools'],
  ['agent', 'defer_tools'],
  ['agent', 'always_loaded_tools'],
  ['agent', 'auto_compact'],
] as const;

/** Whole tables whose every key is resolved per session. */
export const SESSION_RELOADABLE_SECTIONS = [
  'approval',
  'mcp',
  'presets',
  'capabilities',
  'model',
  'models',
  'providers',
] as const;

/** Top-level keys resolved per session (the value may be a scalar or table). */
export const SESSION_RELOADABLE_TOP_KEYS = ['selected_model'] as const;

const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${entries.join(',')}}`;
};

/** Parses settings and removes keys whose new value only has to apply to future sessions. */
export const restartRequiredSettingsText = (text: string): string => {
  const parsed = parse(text) as Record<string, unknown>;
  for (const section of SESSION_RELOADABLE_SECTIONS) delete parsed[section];
  for (const key of SESSION_RELOADABLE_TOP_KEYS) delete parsed[key];
  for (const [section, key] of SESSION_RELOADABLE_SETTING_PATHS) {
    const table = parsed[section];
    if (table !== null && typeof table === 'object' && !Array.isArray(table)) {
      const record = table as Record<string, unknown>;
      delete record[key];
      if (Object.keys(record).length === 0) delete parsed[section];
    }
  }
  return stableStringify(parsed);
};

/** Hash compared by launchers. Returns null when the current file cannot be parsed/read. */
export const restartRequiredSettingsHash = async (path: string): Promise<string | null> => {
  try {
    return hashText(restartRequiredSettingsText(await readFile(path, 'utf8')));
  } catch {
    return null;
  }
};
