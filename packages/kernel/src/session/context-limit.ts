import { CONTEXT_COMPACTOR_CONTRACTS, HarnessError, type ContextCompactor, type SessionId } from '@unagent/contracts';
import { requireContract } from '../host/contracts.ts';
import { appendPluginEvent } from '../host/plugin-events.ts';
import type { PluginEventRegistry } from '../host/profile-check.ts';
import type { Scope } from '../host/scope.ts';
import type { EventLog } from '../log/event-log.ts';
import { latestObservedInput } from './context-pressure.ts';
import { INTERRUPT_GRACE_MS } from './turn.ts';
import type { ModelSwitcher } from './model-switch.ts';
import type { Session } from './session.ts';
import type { SessionUpdate } from './session-update.ts';

/** The session's context compactor, when the profile provides one that may log its own events. */
export const compactorFor = (scope: Scope, pluginEvents: PluginEventRegistry | undefined): ContextCompactor | undefined => {
  const service = scope.tryGet('contextCompactor');
  if (service === undefined || pluginEvents === undefined) return undefined;
  // Only `salvage` is a method; `owner` is a string checked separately below.
  const compactor = requireContract('contextCompactor', service, CONTEXT_COMPACTOR_CONTRACTS, ['salvage'], '') as ContextCompactor;
  if (typeof compactor.owner !== 'string' || compactor.owner === '') {
    throw new HarnessError('contract_violation', 'contextCompactor must declare its owning plugin name in `owner`');
  }
  return compactor;
};

/** What one session's context limit is judged against. */
export interface SessionContextLimitOptions {
  sessionId: SessionId;
  log: EventLog;
  scope: Scope;
  pluginEvents?: PluginEventRegistry;
  /** Reports the limit in effect and the operator's cap, both read when asked. */
  modelSwitch: ModelSwitcher;
  /** Session override for the compaction trigger ratio, read when idle/resume pressure is judged. */
  compactionTriggerRatio?: () => number | undefined;
  /** True while a turn runs; a running turn checks the limit before each of its own requests. */
  isTurnActive: () => boolean;
  /** True once the session stopped accepting work. */
  isClosed: () => boolean;
  publish: (update: SessionUpdate) => void;
}

/**
 * The context limit of one session, and the compaction it needs when that
 * limit drops below the context already in use.
 *
 * The limit itself is not stored here: it is read from the model switcher each
 * time, so a cap changed anywhere applies to this session at once. Outside a
 * turn the session is judged by the prompt count the model reported for its
 * last request. A count from before the session's latest compaction is
 * ignored, because it measured history that is gone; a session that has not
 * made a request yet is never over the limit.
 */
export class SessionContextLimit {
  /** The compaction running for this session, if any, and the limit it was started under. */
  private settling: { run: Promise<boolean>; abort: AbortController; limit: number } | undefined;
  /** The state at the last compaction attempt that left the session over the limit. */
  private unsuccessfulAttempt: { limit: number; pressure: number } | undefined;

  private readonly options: SessionContextLimitOptions;

  constructor(options: SessionContextLimitOptions) {
    this.options = options;
  }

  /** The limit in effect for this session's model requests: its context window, or the cap when smaller. */
  get value(): number {
    return this.options.modelSwitch.contextLimit();
  }

  /** The operator's `/autocompact` cap, or undefined when none is set. */
  get cap(): number | undefined {
    return this.options.modelSwitch.autoCompact();
  }

  /** The cap while it is below the model's window and so decides the limit; undefined otherwise. */
  get bindingCap(): number | undefined {
    const cap = this.cap;
    return cap !== undefined && cap < this.options.modelSwitch.contextWindow() ? cap : undefined;
  }

  /** Whether the context in use is already past where auto-compaction runs under the current limit. */
  isOverLimit(): boolean {
    return this.overLimitBy() !== undefined;
  }

  /**
   * Compacts the session when it is idle and already over the limit: the state
   * `/autocompact` leaves a session in, or a resume finds one in. A running
   * turn checks the same threshold before each of its own requests, so it is
   * left alone.
   *
   * A request that arrives while a compaction runs joins it, unless the limit
   * changed meanwhile: one that no longer leaves the session over the limit
   * stops the running compaction, and a lower one queues a deeper attempt
   * after it. A request that would leave the session over the same limit at
   * the same prompt size as an earlier attempt is not repeated, because
   * summarizing the same history again would end the same way. Resolves to
   * whether a compaction ran; the compactor's `report` tells the client when
   * it found nothing to do.
   */
  async compactIfOverLimit(): Promise<boolean> {
    const running = this.settling;
    if (running !== undefined) {
      if (!this.isOverLimit()) {
        await this.stop();
        return false;
      }
      return running.limit === this.value ? running.run : running.run.then((ran) => (ran ? this.compactIfOverLimit() : false));
    }
    if (this.options.isTurnActive() || this.options.isClosed()) return false;
    const over = this.overLimitBy();
    if (over === undefined) return false;
    const tried = this.unsuccessfulAttempt;
    if (tried !== undefined && tried.limit === this.value && tried.pressure === over.pressure) return false;
    return this.run(over.compactor, over.pressure);
  }

  /**
   * Stops a compaction that is still summarizing and waits for it to end, so
   * nothing is written to the session's log after this returns.
   */
  async stop(): Promise<void> {
    const running = this.settling;
    if (running === undefined) return;
    running.abort.abort();
    // The compactor is asked, not required, to honor its signal (see `ContextCompactor`); a summary
    // that outlasts the interrupt grace of a turn cannot commit anything once aborted, so waiting ends there.
    await Promise.race([running.run.catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, INTERRUPT_GRACE_MS))]);
  }

  /** `estimate` and `limit` as the compactor sees them, or undefined when the session is not over the limit. */
  private overLimitBy(): { compactor: ContextCompactor; pressure: number } | undefined {
    const { scope, pluginEvents, log } = this.options;
    const compactor = compactorFor(scope, pluginEvents);
    if (compactor === undefined) return undefined;
    const pressure = latestObservedInput(log.events, compactor.owner);
    if (pressure === undefined) return undefined;
    const limit = this.value;
    const ratio = this.options.compactionTriggerRatio?.() ?? compactor.triggerRatio ?? 1;
    const threshold = ratio >= 0 && ratio <= 1 ? limit * ratio : limit;
    return pressure > threshold ? { compactor, pressure } : undefined;
  }

  /** One compaction for this session; only one runs at a time. */
  private async run(compactor: ContextCompactor, pressure: number): Promise<boolean> {
    const { sessionId, log, scope, publish } = this.options;
    const pluginEvents = this.options.pluginEvents as PluginEventRegistry;
    const abort = new AbortController();
    const limit = this.value;
    const run = (async (): Promise<boolean> => {
      try {
        await compactor.salvage({
          sessionId,
          estimate: pressure,
          limit,
          events: log.events,
          signal: abort.signal,
          report: (progress) => publish({ kind: 'compact', progress }),
          // A compaction aborted with its session must not commit what it summarized.
          appendEvent: async (name, payload) => {
            if (abort.signal.aborted) throw new Error('compaction aborted: the session closed');
            await appendPluginEvent(log, scope, pluginEvents, compactor.owner, name, payload);
          },
        });
      } catch (error) {
        // Unlike a turn's own salvage, nothing else reports a failure here: on resume nobody is listening for the turn to tell.
        if (!abort.signal.aborted) {
          publish({ kind: 'compact', progress: { phase: 'failed', text: `compaction failed: ${error instanceof Error ? error.message : String(error)}` } });
        }
        throw error;
      }
      return true;
    })();
    this.settling = { run, abort, limit };
    try {
      // Only a salvage that ran and still left the session over the limit would end the same way if repeated.
      if (this.overLimitBy() !== undefined) this.unsuccessfulAttempt = { limit, pressure };
      return await run;
    } catch (error) {
      // A failed summary (a network error, a provider error) says nothing about whether a retry would help.
      this.unsuccessfulAttempt = undefined;
      throw error;
    } finally {
      this.settling = undefined;
    }
  }
}

/**
 * The kernel-wide `/autocompact` setting. It is the only place the cap is
 * kept: every session reads it, so a change reaches live sessions, new ones
 * and resumed ones alike. The daemon persists it separately for the next start.
 */
export class AutoCompactControl {
  /** Absent until `/autocompact` runs in this process; then `tokens` is the cap, undefined meaning cleared. */
  private current: { tokens: number | undefined } | undefined;
  /** The cap the operator settings named when they were last read; it applies until `/autocompact` runs here. */
  private configured: number | undefined;
  private readonly sessions: () => Iterable<Session>;

  constructor(sessions: () => Iterable<Session>) {
    this.sessions = sessions;
  }

  /** Records the cap the operator settings name now; a cap set with `/autocompact` in this process still wins. */
  configure(tokens: number | undefined): void {
    this.configured = tokens;
  }

  /** The cap in effect: the one set with `/autocompact` in this process, else the configured one. */
  currentCap(): number | undefined {
    return this.current === undefined ? this.configured : this.current.tokens;
  }

  /** Sets or clears the cap and compacts every live session it leaves over the limit. */
  set(tokens: number | undefined): void {
    this.current = { tokens };
    for (const session of this.sessions()) {
      if (session.state === 'closed') continue;
      // A failure was reported to the session's clients as a failed compaction.
      void session.contextLimit.compactIfOverLimit().catch(() => undefined);
    }
  }
}
