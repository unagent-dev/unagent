import { createHash } from 'node:crypto';
import {
  HarnessError,
  asSessionId,
  summarizeEvents,
  type LoadedLog,
  type LogHeader,
  type SessionEvent,
  type SessionId,
  type SessionLogHandle,
  type SessionStore,
  type SessionSummary,
} from '@unagent/contracts';

interface Entry {
  header: LogHeader;
  events: SessionEvent[];
  /** Number of events covered by the last fsync. */
  durableCount: number;
  blobs: Map<string, string>;
  byteBlobs: Map<string, Uint8Array>;
  updatedAt: number;
}

/**
 * In-memory store. `simulateCrash()` drops everything written after the last
 * durable append, which is what a SIGKILL does to a batched log.
 */
export class MemorySessionStore implements SessionStore {
  readonly entries = new Map<string, Entry>();

  async create(header: LogHeader): Promise<SessionLogHandle> {
    this.entries.set(header.sessionId, { header, events: [], durableCount: 0, blobs: new Map(), byteBlobs: new Map(), updatedAt: header.createdAt });
    return this.handle(header.sessionId);
  }

  async open(sessionId: SessionId): Promise<SessionLogHandle> {
    if (!this.entries.has(sessionId)) throw new HarnessError('session_not_found', `session ${sessionId} does not exist`);
    return this.handle(sessionId);
  }

  async exists(sessionId: SessionId): Promise<boolean> {
    return this.entries.has(sessionId);
  }

  async list(): Promise<SessionId[]> {
    return [...this.entries.keys()].map(asSessionId);
  }

  async summaries(): Promise<SessionSummary[]> {
    return [...this.entries.values()]
      .map((entry) => summarizeEvents(entry.header, entry.events, entry.updatedAt))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  simulateCrash(): void {
    for (const entry of this.entries.values()) entry.events.length = entry.durableCount;
  }

  /**
   * Independent copy of what would survive a crash. `process` (SIGKILL) keeps
   * everything already written; `power` keeps only fsynced events.
   */
  crashedCopy(mode: 'process' | 'power'): MemorySessionStore {
    const copy = new MemorySessionStore();
    for (const [id, entry] of this.entries) {
      const kept = mode === 'power' ? entry.events.slice(0, entry.durableCount) : entry.events;
      copy.entries.set(id, {
        header: structuredClone(entry.header),
        events: structuredClone(kept),
        durableCount: kept.length,
        blobs: new Map(entry.blobs),
        byteBlobs: new Map(entry.byteBlobs),
        updatedAt: entry.updatedAt,
      });
    }
    return copy;
  }

  events(sessionId: SessionId): SessionEvent[] {
    return [...(this.entries.get(sessionId)?.events ?? [])];
  }

  private handle(sessionId: SessionId): SessionLogHandle {
    const entry = (): Entry => {
      const found = this.entries.get(sessionId);
      if (found === undefined) throw new HarnessError('session_not_found', `session ${sessionId} does not exist`);
      return found;
    };
    return {
      async load(): Promise<LoadedLog> {
        const { header, events } = entry();
        return { header, events: [...events], droppedBytes: 0 };
      },
      async append(events, options) {
        const target = entry();
        target.events.push(...events.map((event) => structuredClone(event)));
        if (events.length > 0) target.updatedAt = Date.now();
        if (options.durable) target.durableCount = target.events.length;
      },
      async putBlob(text) {
        const locator = `blob:mem-${entry().blobs.size}`;
        entry().blobs.set(locator, text);
        return locator;
      },
      async getBlob(locator) {
        const text = entry().blobs.get(locator);
        if (text === undefined) throw new HarnessError('log_corrupt', `unknown blob ${locator}`);
        return text;
      },
      async putBlobBytes(data) {
        const sha256 = createHash('sha256').update(data).digest('hex');
        const locator = `blob:${sha256}`;
        entry().byteBlobs.set(locator, new Uint8Array(data));
        return { locator, sha256 };
      },
      async getBlobBytes(locator) {
        const bytes = entry().byteBlobs.get(locator);
        if (bytes === undefined) throw new HarnessError('log_corrupt', `unknown binary blob ${locator}`);
        return bytes;
      },
      async close() {},
    };
  }
}
