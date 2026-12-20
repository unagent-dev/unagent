import {
  DURABLE_EVENTS,
  HarnessError,
  type SessionEvent,
  type SessionEventDraft,
  type SessionId,
  type SessionLogHandle,
} from '@unagent/contracts';

export type EventListener = (event: SessionEvent) => void;

/**
 * Single writer for one session. Assigns seq, notifies listeners in order and
 * persists in batches. `append` of a durable event resolves only after the
 * batch containing it is fsynced; any write failure poisons the log.
 */
export class EventLog {
  readonly sessionId: SessionId;
  private readonly handle: SessionLogHandle;
  private readonly committed: SessionEvent[];
  private readonly pending: SessionEvent[] = [];
  private readonly listeners = new Set<EventListener>();
  private chain: Promise<void> = Promise.resolve();
  private flushScheduled = false;
  private failure: unknown = undefined;
  private readonly now: () => number;

  constructor(sessionId: SessionId, handle: SessionLogHandle, existing: readonly SessionEvent[], now: () => number = Date.now) {
    this.sessionId = sessionId;
    this.handle = handle;
    this.committed = [...existing];
    this.now = now;
  }

  get events(): readonly SessionEvent[] {
    return this.committed;
  }

  get lastSeq(): number {
    return this.committed.at(-1)?.seq ?? 0;
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async append(draft: SessionEventDraft): Promise<SessionEvent> {
    if (this.failure !== undefined) {
      throw new HarnessError('log_corrupt', `session ${this.sessionId} log is not writable`, { cause: this.failure });
    }
    const event = { ...draft, seq: this.lastSeq + 1, at: this.now(), sessionId: this.sessionId } as SessionEvent;
    this.committed.push(event);
    this.pending.push(event);
    for (const listener of this.listeners) listener(event);
    if (DURABLE_EVENTS.has(event.type)) await this.flush();
    else this.scheduleFlush();
    return event;
  }

  /** Writes everything pending; fsyncs when the batch contains a durable event. */
  flush(): Promise<void> {
    this.chain = this.chain.then(async () => {
      const batch = this.pending.splice(0);
      if (batch.length === 0 || this.failure !== undefined) return;
      const durable = batch.some((event) => DURABLE_EVENTS.has(event.type));
      try {
        await this.handle.append(batch, { durable });
      } catch (error) {
        this.failure = error;
      }
    });
    return this.chain.then(() => {
      if (this.failure !== undefined) {
        throw new HarnessError('log_corrupt', `session ${this.sessionId} log write failed`, { cause: this.failure });
      }
    });
  }

  async close(): Promise<void> {
    await this.flush();
    await this.handle.close();
  }

  putBlob(text: string): Promise<string> {
    return this.handle.putBlob(text);
  }

  putBlobBytes(data: Uint8Array): Promise<{ locator: string; sha256: string }> {
    return this.handle.putBlobBytes(data);
  }

  getBlobBytes(locator: string): Promise<Uint8Array> {
    return this.handle.getBlobBytes(locator);
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    setImmediate(() => {
      this.flushScheduled = false;
      // Errors surface on the next append or durable flush via `failure`.
      this.flush().catch(() => undefined);
    });
  }
}
