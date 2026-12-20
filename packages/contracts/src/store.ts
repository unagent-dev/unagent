import type { SessionEvent } from './events.ts';
import type { SessionId } from './ids.ts';

export interface LogHeader {
  formatVersion: number;
  sessionId: SessionId;
  createdAt: number;
}

export interface LoadedLog {
  header: LogHeader;
  events: SessionEvent[];
  /** Bytes dropped from an incomplete trailing record during recovery. */
  droppedBytes: number;
}

export interface SessionLogHandle {
  load(): Promise<LoadedLog>;
  /** Appends in order; when `durable` is true the call resolves only after fsync. */
  append(events: readonly SessionEvent[], options: { durable: boolean }): Promise<void>;
  putBlob(text: string): Promise<string>;
  getBlob(locator: string): Promise<string>;
  /** Stores raw bytes (e.g. decoded image bytes) under `<sha256>.bin`. */
  putBlobBytes(data: Uint8Array): Promise<{ locator: string; sha256: string }>;
  /** Reads raw bytes previously stored with {@link putBlobBytes}. */
  getBlobBytes(locator: string): Promise<Uint8Array>;
  close(): Promise<void>;
}

/** One historical session for resume pickers: identity, place and a first-message summary. */
export interface SessionSummary {
  id: SessionId;
  /** Working directory read from the session/created event; absent for corrupt/empty logs. */
  cwd?: string;
  /** First local user input, flattened to one line and length-capped. */
  preview?: string;
  createdAt: number;
  /** Last log write when the backend knows it; falls back to `createdAt`. */
  updatedAt: number;
}

export interface SessionStore {
  create(header: LogHeader): Promise<SessionLogHandle>;
  open(sessionId: SessionId): Promise<SessionLogHandle>;
  exists(sessionId: SessionId): Promise<boolean>;
  list(): Promise<SessionId[]>;
  /** Metadata for every session, newest activity first; powers `unagent resume` with no id. */
  summaries(): Promise<SessionSummary[]>;
}
