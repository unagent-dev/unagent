import type { InputId } from '@unagent/contracts';
import { SteerQueue } from './steer-inbox.ts';
import type { SessionState, SessionUpdate } from './session-update.ts';

export interface SessionLoopOptions {
  /** Runs one turn to its end over the inputs claimed for it; the signal is that turn's interrupt. */
  runTurn: (inputIds: InputId[], signal: AbortSignal) => Promise<void>;
  /** Runs at each turn boundary, after a finished turn and before the next one starts. */
  afterTurn?: () => void | Promise<void>;
}

/**
 * Turn scheduling of one session. Accepted inputs wait in the inbox; while the
 * session is idle the next turn claims all of them. Interrupting is
 * cooperative: each turn gets its own AbortController, and the session is
 * only idle again once the inbox is empty and no turn is running.
 *
 * The session that owns the loop decides what a turn does; the loop only
 * decides when one runs, and tells listeners what happens along the way.
 */
export class SessionLoop {
  private readonly inbox: InputId[] = [];
  private readonly steersValue = new SteerQueue();
  private readonly listeners = new Set<(update: SessionUpdate) => void>();
  private stateValue: SessionState = 'idle';
  private turnAbort: AbortController | undefined;
  private loop: Promise<void> = Promise.resolve();
  private failureValue: unknown = undefined;

  private readonly options: SessionLoopOptions;

  constructor(options: SessionLoopOptions) {
    this.options = options;
  }

  get state(): SessionState {
    return this.stateValue;
  }

  /** Why a turn failed so badly that the session stopped accepting work; undefined otherwise. */
  get failure(): unknown {
    return this.failureValue;
  }

  /** Steers that arrived while a turn runs; the turn claims them at safe boundaries. */
  get steers(): SteerQueue {
    return this.steersValue;
  }

  /** True while a turn is active and its abort controller has not fired. */
  isTurnActive(): boolean {
    return this.stateValue === 'running' && this.turnAbort !== undefined && !this.turnAbort.signal.aborted;
  }

  /** Queues inputs for the next turn, and starts one when the session is idle. */
  enqueue(inputIds: readonly InputId[]): void {
    this.inbox.push(...inputIds);
    if (this.stateValue === 'idle' && this.inbox.length > 0) this.start();
  }

  /** Asks the running turn to stop; returns false when there is none, or it was already asked. */
  interrupt(): boolean {
    if (this.turnAbort === undefined || this.turnAbort.signal.aborted) return false;
    this.turnAbort.abort();
    return true;
  }

  /** Resolves when the inbox is empty and no turn is running. */
  whenIdle(): Promise<void> {
    return this.loop;
  }

  subscribe(listener: (update: SessionUpdate) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish(update: SessionUpdate): void {
    for (const listener of this.listeners) {
      try {
        listener(update);
      } catch {
        // A broken subscriber must not stop the session; transports handle their own errors.
      }
    }
  }

  /** Stops the running turn, waits for it to end, and makes the session refuse further work. */
  async close(): Promise<void> {
    if (this.stateValue === 'closed') return;
    this.interrupt();
    await this.loop;
    this.stateValue = 'closed';
  }

  private start(): void {
    this.stateValue = 'running';
    this.loop = this.drain().catch((error: unknown) => {
      // A turn that throws left history in an unknown state: stop accepting work and surface it.
      this.failureValue = error;
      this.stateValue = 'closed';
    });
  }

  private async drain(): Promise<void> {
    while (this.inbox.length > 0) {
      const inputIds = this.inbox.splice(0);
      this.turnAbort = new AbortController();
      try {
        await this.options.runTurn(inputIds, this.turnAbort.signal);
      } finally {
        this.turnAbort = undefined;
      }
      // Steers that came too late for this turn are parked for the next one (D1: never silently drop a steer).
      this.steersValue.flushInto(this.inbox);
      await this.options.afterTurn?.();
    }
    // The last inbox check and the idle transition are synchronous, so an input
    // accepted during the preceding await is already visible to the loop check.
    this.stateValue = 'idle';
  }
}
