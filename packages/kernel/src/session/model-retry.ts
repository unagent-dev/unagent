import { describeRetry, modelRetryDelay, waitUnlessAborted, type SessionEventDraft, type TurnId } from '@unagent/contracts';

type Failed = { kind: 'failed'; error: string; text: string; cause: unknown };
type Interrupted = { kind: 'interrupted'; text: string; reasoning: string };

/**
 * Sends one request again while it fails for a passing reason. Each failure is
 * logged as `model/attempt`. No tool can run twice: calls start only after a
 * stream has ended well.
 */
export const streamWithRetry = async <T extends { kind: string }>(
  env: { append: (draft: SessionEventDraft) => Promise<unknown>; turnId: TurnId },
  step: number,
  signal: AbortSignal,
  send: () => Promise<T | Failed | Interrupted>,
): Promise<T | Failed | Interrupted> => {
  for (let retries = 0; ; retries += 1) {
    const result = await send();
    if (result.kind !== 'failed') return result;
    const { cause, error, text } = result as Failed;
    const delay = modelRetryDelay(cause, retries);
    if (delay === null) return result;
    await env.append({ type: 'model/attempt', turnId: env.turnId, step, error: describeRetry(error, delay, retries), partialText: text });
    if (!(await waitUnlessAborted(delay, signal))) return { kind: 'interrupted', text: '', reasoning: '' };
  }
};
