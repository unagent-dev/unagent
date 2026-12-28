import type { ContextCompactor, SessionEvent } from '@unagent/contracts';

/**
 * Last provider-reported prompt size, i.e. the real tokenizer count of the
 * previous request. The char estimate can under-count dense code/CJK contexts
 * by ~10–15%, which would push the ratio trigger past the model's usable
 * window, so the observed count is the authoritative pressure signal. A count
 * from before the compactor's latest event measured history that is gone.
 */
export const latestObservedInput = (events: readonly SessionEvent[], compactorOwner?: string): number | undefined => {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type === 'plugin/event' && event.plugin === compactorOwner) return undefined;
    if (event?.type === 'model/usage' && typeof event.usage.input === 'number' && event.usage.input > 0) {
      return event.usage.input;
    }
  }
  return undefined;
};

/** Share of the limit the request must grow by after a salvage before the next one. */
const SALVAGE_REGROWTH = 0.1;

/**
 * Per-turn record of the last salvage. Another one waits until the request has
 * grown since, so a request that compaction cannot shrink is not summarized on
 * every step, while a turn that keeps working is compacted as often as needed.
 */
export interface SalvageState {
  /** Smallest estimated request since the last salvage; absent when a salvage may run. */
  settledAt?: number;
  /** The limit the last salvage aimed at; a different limit asks for one more attempt. */
  settledLimit?: number;
}

/**
 * The context limit of a turn: a fixed number, or a reader called for every
 * request so a cap changed while the turn runs (`/autocompact`) applies at once.
 */
export type ContextLimitSource = number | (() => number);

export const readContextLimit = (source: ContextLimitSource): number => (typeof source === 'function' ? source() : source);

export interface ContextPressure {
  /** Best available prompt size: the estimate, or the provider's own count when that is higher. */
  pressure: number;
  overLimit: boolean;
  /** Whether to run the compactor before sending this request. */
  salvageDue: boolean;
}

/**
 * Clears the record once the request has grown enough for another salvage.
 * Only estimates are compared: the provider's count can sit well above them and
 * would look like growth right after a salvage. Over the limit any new content
 * is worth one more try, because the alternative is to fail the turn.
 */
const rearm = (state: SalvageState, estimate: number, limit: number): void => {
  if (state.settledAt === undefined) return;
  // A cap lowered since the last salvage (`/autocompact`) asks for a deeper cut: the request is
  // over a new limit, whether or not it grew, and would otherwise fail without a second attempt.
  if (state.settledLimit !== undefined && state.settledLimit !== limit) {
    delete state.settledAt;
    delete state.settledLimit;
    return;
  }
  if (estimate > (estimate > limit ? state.settledAt : state.settledAt + limit * SALVAGE_REGROWTH)) delete state.settledAt;
  else state.settledAt = Math.min(state.settledAt, estimate);
};

/** Sizes one request against the limit and decides whether to run the compactor first. */
export const measurePressure = (
  env: {
    events: () => readonly SessionEvent[];
    maxContextTokens: ContextLimitSource;
    compactionTriggerRatio?: number;
  },
  estimate: number,
  compactor: ContextCompactor | undefined,
  state: SalvageState,
): ContextPressure => {
  // The char estimate under-counts dense contexts; never trigger later than the real last usage.
  const pressure = Math.max(estimate, latestObservedInput(env.events(), compactor?.owner) ?? 0);
  const limit = readContextLimit(env.maxContextTokens);
  const overLimit = estimate > limit;
  const ratio = env.compactionTriggerRatio ?? compactor?.triggerRatio ?? 1;
  const highWater = ratio >= 0 && ratio <= 1 ? limit * ratio : limit;
  rearm(state, estimate, limit);
  return { pressure, overLimit, salvageDue: state.settledAt === undefined && compactor !== undefined && (overLimit || pressure > highWater) };
};
