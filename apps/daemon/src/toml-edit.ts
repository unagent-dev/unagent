/*
 * Minimal comment-preserving TOML line editor for the flat/nested tables
 * unAgent writes to settings.toml. Unlike parse + stringify (smol-toml emits
 * no comments), operations touch only owned header/key lines.
 */

const BS = String.fromCharCode(92);
const QUOTE_CHAR = String.fromCharCode(34);
export const quoteTomlString = (value: string): string =>
  QUOTE_CHAR + value.split(BS).join(BS + BS).split(QUOTE_CHAR).join(BS + QUOTE_CHAR) + QUOTE_CHAR;

const split = (text: string): string[] => text.split('\n');

const headerRegex = (path: readonly string[]): RegExp =>
  new RegExp('^\\s*\\[\\s*' + path.join('\\.') + '\\s*\\]\\s*$');

const keyRegex = (key: string): RegExp => new RegExp('^\\s*' + key + '\\s*=');

export const findTableHeader = (lines: readonly string[], path: readonly string[]): number =>
  lines.findIndex((line) => headerRegex(path).test(line));

const nextTableHeader = (lines: readonly string[], from: number): number => {
  for (let i = from + 1; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i] ?? '')) return i;
  }
  return lines.length;
};

const ensureTrailingNewline = (text: string): string => (text.endsWith('\n') ? text : text + '\n');

export const setTableKey = (text: string, path: readonly string[], key: string, valueLine: string): string => {
  const lines = split(text);
  const header = findTableHeader(lines, path);
  if (header === -1) {
    const prefix = text.length === 0 ? '' : ensureTrailingNewline(text);
    const separator = prefix === '' || prefix.endsWith('\n\n') ? '' : '\n';
    return prefix + separator + '[' + path.join('.') + ']\n' + key + ' = ' + valueLine + '\n';
  }
  const end = nextTableHeader(lines, header);
  const keyIndex = lines.findIndex((line, index) => index > header && index < end && keyRegex(key).test(line));
  if (keyIndex !== -1) {
    lines[keyIndex] = key + ' = ' + valueLine;
    return lines.join('\n');
  }
  lines.splice(end, 0, key + ' = ' + valueLine);
  return lines.join('\n');
};

export const removeTableKey = (text: string, path: readonly string[], key: string): string => {
  const lines = split(text);
  const header = findTableHeader(lines, path);
  if (header === -1) return text;
  const end = nextTableHeader(lines, header);
  const index = lines.findIndex((line, i) => i > header && i < end && keyRegex(key).test(line));
  if (index === -1) return text;
  lines.splice(index, 1);
  return lines.join('\n');
};

export const removeTable = (text: string, path: readonly string[]): string => {
  const lines = split(text);
  const header = findTableHeader(lines, path);
  if (header === -1) return text;
  const end = nextTableHeader(lines, header);
  lines.splice(header, end - header);
  return lines.join('\n');
};

const firstTableHeader = (lines: readonly string[]): number => lines.findIndex((line) => /^\s*\[/.test(line));

export const setRootKey = (text: string, key: string, valueLine: string): string => {
  const lines = split(text);
  const firstTable = firstTableHeader(lines);
  const rootEnd = firstTable === -1 ? lines.length : firstTable;
  const existing = lines.findIndex((line, i) => i < rootEnd && keyRegex(key).test(line));
  if (existing !== -1) {
    lines[existing] = key + ' = ' + valueLine;
    return lines.join('\n');
  }
  lines.unshift(key + ' = ' + valueLine);
  return lines.join('\n');
};

export const setSelectedModelInline = (text: string, value: string): string => {
  const withoutTable = removeTable(text, ['selected_model']);
  return setRootKey(withoutTable, 'selected_model', quoteTomlString(value));
};
