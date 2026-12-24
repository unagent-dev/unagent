export interface ModelRequestErrorOptions {
  /** HTTP status, when the endpoint answered with one. */
  status?: number;
  /** How long the endpoint asked to wait before the next request. */
  retryAfterMs?: number;
  /** The same request may succeed later: rate limits, overload, a dropped connection. */
  transient: boolean;
  cause?: unknown;
}

/** A failed model request, classified by the provider that knows the protocol. */
export class ModelRequestError extends Error {
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;
  readonly transient: boolean;

  constructor(message: string, options: ModelRequestErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ModelRequestError';
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.transient = options.transient;
  }
}

/** The connection could not be opened or broke off. */
export class ModelNetworkError extends ModelRequestError {
  constructor(cause: unknown) {
    const error = cause as { message?: unknown; cause?: { code?: unknown } } | undefined;
    const code = typeof error?.cause?.code === 'string' ? ` (${error.cause.code})` : '';
    super(`connection to the model endpoint failed: ${typeof error?.message === 'string' ? error.message : String(cause)}${code}`, { transient: true, cause });
    this.name = 'ModelNetworkError';
  }
}

/** Marks a rejection of `work`, a fetch or a body read, as a connection failure. */
export const asModelNetwork = <T>(work: Promise<T>): Promise<T> =>
  work.catch((cause: unknown) => {
    throw new ModelNetworkError(cause);
  });

/** An exhausted quota is reported as 429 too, but waiting a minute does not refill it. */
const QUOTA_USED_UP = /insufficient_quota|exceeded your current quota/i;

export const isTransientStatus = (status: number, detail = ''): boolean =>
  status === 408 || (status === 429 && !QUOTA_USED_UP.test(detail)) || status === 529 || (status >= 500 && status !== 501);

/** Error codes of a failure reported inside a stream that already started with HTTP 200. */
export const isTransientCode = (code: unknown): boolean =>
  code === 'server_error' || code === 'rate_limit_exceeded' || code === 'overloaded_error' || code === 'api_error' || code === 'rate_limit_error';

interface HeadersLike {
  get(name: string): string | null;
}

/** `Retry-After` in milliseconds: seconds or an HTTP date. */
export const retryAfterMs = (headers: HeadersLike | undefined, now = Date.now()): number | undefined => {
  const value = headers?.get('retry-after');
  if (value === null || value === undefined || value.trim() === '') return undefined;
  const seconds = Number(value);
  const wait = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(wait) ? Math.max(0, wait) : undefined;
};

/** Options for an error answer with an HTTP status. */
export const httpErrorOptions = (response: { status: number; headers?: HeadersLike }, detail: string): ModelRequestErrorOptions => {
  const wait = retryAfterMs(response.headers);
  return { status: response.status, transient: isTransientStatus(response.status, detail), ...(wait === undefined ? {} : { retryAfterMs: wait }) };
};
