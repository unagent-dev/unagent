import { MIN_AUTO_COMPACT_TOKENS, type CommandContext, type CommandDefinition, type CommandResult } from '@unagent/contracts';

const USAGE = 'usage: /autocompact [<limit> | off] — limit is a token count such as 400k, 1m or 1000000';

export type AutoCompactArgs =
  | { kind: 'show' }
  | { kind: 'off' }
  | { kind: 'invalid' }
  | { kind: 'limit'; tokens: number };

/**
 * Parses the `/autocompact` argument: an exact token count (`1000000`), a `k`
 * or `m` suffix (`400k`, `1m`, `0.5m`), case-insensitive, or `off` to clear
 * the limit. A missing argument asks for the current setting.
 */
export const parseAutoCompactArgs = (args: string): AutoCompactArgs => {
  const text = args.trim().toLowerCase();
  if (text === '') return { kind: 'show' };
  if (text === 'off') return { kind: 'off' };
  const match = /^(\d+(?:\.\d+)?)(k|m)?$/.exec(text);
  if (match === null) return { kind: 'invalid' };
  const scale = match[2] === 'k' ? 1_000 : match[2] === 'm' ? 1_000_000 : 1;
  const tokens = Number(match[1]) * scale;
  return Number.isSafeInteger(tokens) && tokens >= MIN_AUTO_COMPACT_TOKENS ? { kind: 'limit', tokens } : { kind: 'invalid' };
};

/** `400k`, `1M`: whole multiples of a unit stay readable; any other count is shown exactly, so it can be typed back. */
export const formatTokenLimit = (tokens: number): string => {
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  if (tokens >= 1_000_000 && tokens % 100_000 === 0) return `${Math.round(tokens / 100_000) / 10}M`;
  if (tokens % 1_000 === 0) return `${tokens / 1_000}k`;
  return String(tokens);
};

const print = (lines: string[]): CommandResult => ({ actions: lines.map((text) => ({ type: 'print' as const, text })) });

/** The context window of the model this session runs now, when the directory lists it. */
const modelWindow = (ctx: CommandContext): number | undefined =>
  ctx.session.models().find((choice) => choice.name === ctx.session.model())?.contextWindow;

/** `limit in effect: 400k`, with the model's context window for comparison. */
const effective = (limit: number, window: number | undefined): string => {
  const text = `limit in effect: ${formatTokenLimit(limit)}`;
  return window === undefined ? text : `${text} (model context window: ${formatTokenLimit(window)})`;
};

/**
 * `/autocompact`: shows or sets the context limit every session
 * auto-compacts at. The limit is the model's context window or the set value,
 * whichever is smaller, so a value above the window leaves the model's own
 * limit in place.
 */
export const autocompactCommand: CommandDefinition = {
  name: 'autocompact',
  description: 'Show or set the context limit every session auto-compacts at, e.g. /autocompact 400k',
  argumentHint: '[limit | off]',
  selection: 'run',
  async run(ctx) {
    const parsed = parseAutoCompactArgs(ctx.args);
    if (parsed.kind === 'invalid') return print([`"${ctx.args.trim()}" is not a token limit; use 400k, 1m or 1000000 (at least ${MIN_AUTO_COMPACT_TOKENS})`, USAGE]);
    const window = modelWindow(ctx);
    if (parsed.kind === 'show') {
      const cap = ctx.session.autoCompactTokens();
      const lines = cap === null
        ? ['auto-compact limit: not set', effective(ctx.session.contextLimit(), window)]
        : [`auto-compact limit: ${formatTokenLimit(cap)}`, effective(ctx.session.contextLimit(), window)];
      return print([...lines, 'set it with /autocompact 400k (k/m suffix or an exact token count); it applies to every session']);
    }
    const clearing = parsed.kind === 'off';
    const cap = clearing ? null : parsed.tokens;
    const result = await ctx.session.setAutoCompactTokens(cap);
    const scope = result.persisted
      ? 'and saved to settings.toml; it applies to every session'
      : 'for this daemon run only (it has no settings file to save to)';
    const lines = clearing
      ? [`auto-compact limit cleared ${scope}; the model's context window is the limit again`]
      : [`auto-compact limit set to ${formatTokenLimit(parsed.tokens)} ${scope}`];
    if (parsed.kind === 'limit' && window !== undefined && window < parsed.tokens) {
      lines.push(`the model's context window (${formatTokenLimit(window)}) is smaller, so the window stays the limit for this model`);
    }
    lines.push(effective(result.limit, window));
    if (result.overLimit) {
      lines.push('this session is already past the limit: it is compacted now, or before the next request of a running turn');
    }
    return print(lines);
  },
};
