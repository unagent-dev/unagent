/**
 * Retry an idempotent read with exponential backoff and full jitter.
 *
 * `retries` is the number of retries *after* the first attempt (so `retries: 3`
 * means up to four attempts). Delays grow as `base * factor ** attempt`, capped
 * by `maxDelay`, with random jitter so many providers do not reconnect in lockstep.
 */
export interface RetryOptions<T = unknown> {
  /** Retries after the initial attempt. Defaults to 3. */
  retries?: number;
  /** Delay before the first retry, in ms. Defaults to 250. */
  baseDelayMs?: number;
  /** Upper bound for a backoff delay, in ms. Defaults to 4000. */
  maxDelayMs?: number;
  /** Backoff multiplier. Defaults to 2. */
  factor?: number;
  /** Add full jitter (`random * delay`). Defaults to true. */
  jitter?: boolean;
  /** Override the wait (tests pass an immediate/no-op sleeper). */
  sleep?: (ms: number) => Promise<void> | void;
  /** Abort the wait/retries. */
  signal?: AbortSignal;
  /** Decide whether a failure is worth retrying. Defaults to transient errors. */
  shouldRetry?: (error: T, attempt: number) => boolean;
  /** Called before each retry with the attempt number and computed delay. */
  onRetry?: (info: { attempt: number; delayMs: number; error: T }) => void;
  /** Clock for jitter; tests may stub. Defaults to Math.random. */
  random?: () => number;
}

export const defaultShouldRetry = (error: unknown): boolean => {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500;
  // Network failures / timeouts carry no HTTP status and are transient.
  return true;
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const wait = async (delayMs: number, signal: AbortSignal | undefined, customSleep: RetryOptions['sleep']): Promise<void> => {
  if (signal === undefined) {
    await (customSleep ?? sleep)(delayMs);
    return;
  }
  if (signal.aborted) throw signal.reason ?? new Error('aborted');
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason ?? new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
  });
};

const backoffDelay = (attempt: number, options: Required<Pick<RetryOptions, 'baseDelayMs' | 'maxDelayMs' | 'factor' | 'jitter' | 'random'>>): number => {
  const exponential = Math.min(options.maxDelayMs, options.baseDelayMs * options.factor ** attempt);
  return options.jitter ? Math.round(options.random() * exponential) : exponential;
};

interface ResolvedRetry {
  retries: number;
  timing: { baseDelayMs: number; maxDelayMs: number; factor: number; jitter: boolean; random: () => number };
  shouldRetry: (error: unknown, attempt: number) => boolean;
  sleep?: RetryOptions['sleep'];
  signal?: AbortSignal;
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
}

const resolveOptions = (options: RetryOptions): ResolvedRetry => ({
  retries: options.retries ?? 3,
  timing: {
    baseDelayMs: options.baseDelayMs ?? 250,
    maxDelayMs: options.maxDelayMs ?? 4000,
    factor: options.factor ?? 2,
    jitter: options.jitter ?? true,
    random: options.random ?? Math.random,
  },
  shouldRetry: options.shouldRetry ?? defaultShouldRetry,
  sleep: options.sleep,
  signal: options.signal,
  onRetry: options.onRetry as ResolvedRetry['onRetry'],
});

const giveUp = (error: unknown, attempt: number, resolved: ResolvedRetry): boolean =>
  resolved.signal?.aborted === true
  || attempt >= resolved.retries
  || !resolved.shouldRetry(error, attempt);

export const retryWithBackoff = async <T>(fn: (attempt: number) => Promise<T>, options: RetryOptions = {}): Promise<T> => {
  const resolved = resolveOptions(options);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (giveUp(error, attempt, resolved)) throw error;
      const delayMs = backoffDelay(attempt, resolved.timing);
      resolved.onRetry?.({ attempt: attempt + 1, delayMs, error });
      await wait(delayMs, resolved.signal, resolved.sleep);
    }
  }
};
