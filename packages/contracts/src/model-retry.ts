import { ModelRequestError } from './model-error.ts';

/** Retries of one model request; with the delays below they span about a minute. */
export const MAX_MODEL_RETRIES = 6;
const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 30_000;
/** A longer wait asked for by the endpoint fails the request at once, so the user learns about it. */
const MAX_RETRY_AFTER_MS = 60_000;
/** Lower bound when the endpoint asks for (almost) no wait; doubles per retry so the retries are not used up in an instant. */
const MIN_DELAY_MS = 100;

/**
 * Wait before retrying a request that failed `retries` times already, or null
 * when it must not be retried. Jittered, because parallel agents hit a rate
 * limit together.
 */
export const modelRetryDelay = (error: unknown, retries: number, random: () => number = Math.random): number | null => {
  if (!(error instanceof ModelRequestError) || !error.transient || retries >= MAX_MODEL_RETRIES) return null;
  const { retryAfterMs } = error;
  if (retryAfterMs !== undefined) {
    return retryAfterMs > MAX_RETRY_AFTER_MS ? null : Math.max(retryAfterMs, MIN_DELAY_MS * 2 ** retries);
  }
  return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** retries) * (0.75 + random() * 0.5);
};

/** Resolves true after `ms`, or false as soon as the signal aborts. */
export const waitUnlessAborted = (ms: number, signal: AbortSignal): Promise<boolean> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

/** Failure text for the log and the user, with what happens next. */
export const describeRetry = (error: string, delayMs: number, retries: number): string =>
  `${error}; retrying in ${delayMs < 1_000 ? '<1' : Math.round(delayMs / 1_000)}s (${retries + 1}/${MAX_MODEL_RETRIES})`;
