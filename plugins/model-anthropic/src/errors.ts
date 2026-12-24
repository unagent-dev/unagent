import Anthropic from '@anthropic-ai/sdk';
import { httpErrorOptions, isTransientCode, ModelNetworkError, ModelRequestError } from '@unagent/contracts';

/** Classifies what the SDK throws, so the kernel knows which failures may pass. */
export const toModelError = (error: unknown): unknown => {
  if (error instanceof Anthropic.APIUserAbortError) return error;
  if (error instanceof Anthropic.APIConnectionError) return new ModelNetworkError(error);
  if (error instanceof Anthropic.APIError) {
    if (typeof error.status === 'number') return new ModelRequestError(error.message, { ...httpErrorOptions({ status: error.status, headers: error.headers }, error.message), cause: error });
    // An `error` event inside a stream that started with HTTP 200.
    return new ModelRequestError(error.message, { transient: isTransientCode(error.type), cause: error });
  }
  // The stream helper wraps a connection that broke off, a TypeError from fetch, in a plain SDK error.
  if (error instanceof Anthropic.AnthropicError && error.cause instanceof TypeError) return new ModelNetworkError(error.cause);
  return error;
};
