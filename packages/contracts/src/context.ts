import type { SessionEvent } from './events.ts';
import type { ChatMessage } from './messages.ts';
import type { JsonValue } from './ids.ts';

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

/** Live progress of an automatic compaction, surfaced to clients; never logged. */
export interface CompactProgress {
  phase: 'start' | 'summarizing' | 'done' | 'skipped' | 'failed';
  text: string;
}

/** What the kernel hands a compactor when a request estimate is over the limit. */
export interface SalvageContext {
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
 * Optional service the guard calls once, before failing an over-limit request.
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
