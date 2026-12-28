import type { SessionEvent } from './events.ts';
import type { ChatMessage } from './messages.ts';
import type { JsonValue, SessionId } from './ids.ts';

/** Contract versions this kernel accepts, newest first. */
export const CONTEXT_CONTRACTS = ['context@1'] as const;
export type ContextContract = (typeof CONTEXT_CONTRACTS)[number];

/**
 * Turns logged events into model history. Compaction belongs here.
 * `project` must be a pure function of the events: replaying a log gives the
 * same history, and nothing outside the log reaches the model.
 */
export interface ContextProvider {
  readonly contract: ContextContract;
  /**
   * Model-visible plugin events this provider puts into history; a profile with others it does not list is rejected.
   */
  readonly projects?: readonly string[];
  project(
    events: readonly SessionEvent[],
    options?: { steerEnvelope?: boolean },
  ): ChatMessage[];
}

/** Contract versions for the optional over-limit salvage service. */
export const CONTEXT_COMPACTOR_CONTRACTS = ['context-compactor@1'] as const;
export type ContextCompactorContract = (typeof CONTEXT_COMPACTOR_CONTRACTS)[number];

/** Live progress of a compaction, surfaced to clients; never logged. */
export interface CompactProgress {
  phase: 'start' | 'summarizing' | 'done' | 'skipped' | 'failed';
  text: string;
  /**
   * Estimated tokens of the messages sent to the summarizer (the kernel's
   * 4-chars-per-token heuristic). Present from `start` onwards when known.
   */
  sourceTokens?: number;
  /**
   * Summary tokens streamed so far, estimated from the accumulated deltas.
   * This is an observable lower bound, not the model's exact total: providers
   * report output usage only after the stream finishes.
   */
  outputTokens?: number;
}

/** The smallest context limit `/autocompact` and `[agent] auto_compact` accept: below it no prompt with tool schemas fits. */
export const MIN_AUTO_COMPACT_TOKENS = 1_000;

/** What the kernel hands a compactor when a request estimate is over the limit. */
export interface SalvageContext {
  /** Session the salvage runs for; keys the compactor's per-session lock. */
  sessionId: SessionId;
  estimate: number;
  limit: number;
  /** The session's committed log events. */
  events: readonly SessionEvent[];
  signal: AbortSignal;
  report(progress: CompactProgress): void;
  /** Appends one of the owning plugin's declared events; owner is kernel-bound. */
  appendEvent(name: string, payload: JsonValue): Promise<void>;
}

/**
 * Optional service the guard calls before failing an over-limit request. It is
 * not called again in the same turn until a request is well below the limit.
 * An implementation summarizes/trims history by appending its own compaction
 * event (which its ContextProvider projects); the kernel then rebuilds the
 * request and checks the estimate again. Returning false means nothing changed.
 */
export interface ContextCompactor {
  readonly contract: ContextCompactorContract;
  /** Plugin whose events `SalvageContext.appendEvent` may write. */
  readonly owner: string;
  /**
   * High-water ratio (0..1] of the guard limit at which the kernel calls
   * `salvage`, not only when the estimate is already over the limit. Absent
   * means 1: salvage only on the hard limit. A failed/empty salvage never
   * blocks a request that is still under the hard limit.
   */
  readonly triggerRatio?: number;
  salvage(context: SalvageContext): Promise<boolean>;
}
