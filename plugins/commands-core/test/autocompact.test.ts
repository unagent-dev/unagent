import type { CommandContext, ModelChoice } from '@unagent/contracts';
import { describe, expect, it, vi } from 'vitest';
import { autocompactCommand, formatTokenLimit, parseAutoCompactArgs } from '../src/autocompact.ts';

const choice: ModelChoice = { name: 'p/m1', provider: 'p', description: '', contextWindow: 1_000_000 };

const texts = (result: Awaited<ReturnType<typeof autocompactCommand.run>>): string[] =>
  result.actions.flatMap((action) => (action.type === 'print' ? [action.text] : []));

const run = async (args: string, state: { cap: number | null; limit: number; overLimit?: boolean; window?: number; persisted?: boolean }) => {
  const window = state.window ?? choice.contextWindow;
  // Like the kernel: the limit is the model's window or the cap, whichever is smaller.
  const setAutoCompactTokens = vi.fn(async (tokens: number | null) => ({
    persisted: state.persisted ?? true,
    limit: tokens === null ? state.limit : Math.min(tokens, window),
    overLimit: state.overLimit ?? false,
  }));
  const session = {
    models: () => [{ ...choice, contextWindow: state.window ?? choice.contextWindow }],
    model: () => choice.name,
    autoCompactTokens: () => state.cap,
    contextLimit: () => state.limit,
    setAutoCompactTokens,
  };
  const result = await autocompactCommand.run({ args, session } as unknown as CommandContext);
  return { lines: texts(result), setAutoCompactTokens };
};

describe('parseAutoCompactArgs', () => {
  it.each([
    ['400k', 400_000],
    ['1m', 1_000_000],
    ['1M', 1_000_000],
    [' 0.5m ', 500_000],
    ['1000000', 1_000_000],
    ['2000', 2_000],
  ])('parses "%s" as %d tokens', (args, tokens) => {
    expect(parseAutoCompactArgs(args)).toEqual({ kind: 'limit', tokens });
  });

  it.each(['400', '0', '-1k', '1.0000001m', '400k extra', 'abc', '1t'])('rejects "%s"', (args) => {
    expect(parseAutoCompactArgs(args)).toEqual({ kind: 'invalid' });
  });

  it('treats a missing argument as a request to show the setting and "off" as a reset', () => {
    expect(parseAutoCompactArgs('')).toEqual({ kind: 'show' });
    expect(parseAutoCompactArgs(' OFF ')).toEqual({ kind: 'off' });
  });
});

describe('formatTokenLimit', () => {
  it('keeps round numbers readable', () => {
    // A value shown can be typed back as the same cap.
    expect([400_000, 1_000_000, 500_000, 1_100_000, 2_000, 999, 10_499, 1_049_999].map(formatTokenLimit))
      .toEqual(['400k', '1M', '500k', '1.1M', '2k', '999', '10499', '1049999']);
    for (const shown of [10_499, 1_049_999, 2_000]) expect(parseAutoCompactArgs(formatTokenLimit(shown))).toEqual({ kind: 'limit', tokens: shown });
  });
});

describe('/autocompact', () => {
  it('shows the limit and the model window it is applied to', async () => {
    const off = await run('', { cap: null, limit: 1_000_000 });
    expect(off.lines[0]).toBe('auto-compact limit: not set');
    expect(off.lines[1]).toBe('limit in effect: 1M (model context window: 1M)');

    const on = await run('', { cap: 400_000, limit: 400_000 });
    expect(on.lines[0]).toBe('auto-compact limit: 400k');
    expect(on.lines[1]).toBe('limit in effect: 400k (model context window: 1M)');
  });

  it('sets the limit, reports when the model window is smaller, and when this session is already past it', async () => {
    const { lines, setAutoCompactTokens } = await run('400k', { cap: null, limit: 400_000, overLimit: true });
    expect(setAutoCompactTokens).toHaveBeenCalledWith(400_000);
    expect(lines[0]).toBe('auto-compact limit set to 400k and saved to settings.toml; it applies to every session');
    expect(lines[1]).toBe('limit in effect: 400k (model context window: 1M)');
    expect(lines[2]).toMatch(/this session is already past the limit/);

    const smaller = await run('1m', { cap: null, limit: 200_000, window: 200_000 });
    expect(smaller.lines[1]).toBe("the model's context window (200k) is smaller, so the window stays the limit for this model");
    expect(smaller.lines[2]).toBe('limit in effect: 200k (model context window: 200k)');
  });

  it('clears the limit with off and rejects anything that is not a token count', async () => {
    const cleared = await run('off', { cap: 400_000, limit: 1_000_000 });
    expect(cleared.setAutoCompactTokens).toHaveBeenCalledWith(null);
    expect(cleared.lines[0]).toBe("auto-compact limit cleared and saved to settings.toml; it applies to every session; the model's context window is the limit again");

    // A host without a settings file applies the cap without claiming it was saved.
    const ephemeral = await run('400k', { cap: null, limit: 400_000, persisted: false });
    expect(ephemeral.lines[0]).toBe('auto-compact limit set to 400k for this daemon run only (it has no settings file to save to)');

    const invalid = await run('400', { cap: null, limit: 1_000_000 });
    expect(invalid.setAutoCompactTokens).not.toHaveBeenCalled();
    expect(invalid.lines[0]).toMatch(/"400" is not a token limit/);
  });
});
