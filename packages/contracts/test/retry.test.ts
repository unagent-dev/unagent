import { describe, expect, it, vi } from 'vitest';
import { retryWithBackoff } from '../src/retry.ts';

describe('retryWithBackoff', () => {
  it('returns the first successful result', async () => {
    const fn = vi.fn(async () => 'ok');
    await expect(retryWithBackoff(fn, { sleep: vi.fn() })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries transient failures with exponential backoff and succeeds', async () => {
    const sleeps: number[] = [];
    const fn = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 503 }))
      .mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }))
      .mockResolvedValueOnce('done');
    const result = await retryWithBackoff(fn, {
      retries: 3,
      baseDelayMs: 100,
      factor: 2,
      jitter: false,
      sleep: async (ms) => { sleeps.push(ms); },
    });
    expect(result).toBe('done');
    expect(fn).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([100, 200]);
  });

  it('stops after the configured retries and surfaces the last error', async () => {
    const fn = vi.fn(async () => { throw Object.assign(new Error('down'), { status: 500 }); });
    await expect(retryWithBackoff(fn, { retries: 2, jitter: false, sleep: vi.fn() })).rejects.toThrow('down');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('does not retry non-transient 4xx responses', async () => {
    const fn = vi.fn(async () => { throw Object.assign(new Error('nope'), { status: 401 }); });
    await expect(retryWithBackoff(fn, { retries: 3, sleep: vi.fn() })).rejects.toThrow('nope');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries network errors without a status', async () => {
    const fn = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce('ok');
    await expect(retryWithBackoff(fn, { jitter: false, sleep: vi.fn() })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('aborts waiting when the signal aborts', async () => {
    const controller = new AbortController();
    const fn = vi.fn(async () => { throw new Error('down'); });
    const pending = retryWithBackoff(fn, { retries: 5, baseDelayMs: 10_000, signal: controller.signal, sleep: () => new Promise(() => {}) });
    controller.abort();
    await expect(pending).rejects.toThrow();
  });
});
