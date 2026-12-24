import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface StoredProcessTask {
  uid: string;
  id: string;
  pid: number;
  command: string;
  cwd: string;
  logPath: string;
  startedAt: number;
}

const parseStoredRecord = (value: unknown): StoredProcessTask | undefined => {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Partial<StoredProcessTask>;
  const valid = typeof record.uid === 'string'
    && typeof record.id === 'string'
    && typeof record.pid === 'number'
    && Number.isInteger(record.pid)
    && typeof record.command === 'string'
    && typeof record.cwd === 'string'
    && typeof record.logPath === 'string'
    && typeof record.startedAt === 'number';
  return valid ? record as StoredProcessTask : undefined;
};

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Small JSON index of live background processes. The index is only used to
 * discover processes left by a crashed/restarted daemon; logs themselves are
 * append-only files and remain useful even if the index is lost.
 */
export class ProcessTaskJournal {
  private readonly filePath: string | null;
  private records = new Map<string, StoredProcessTask>();
  private claimed = new Set<string>();

  constructor(dir: string | undefined) {
    if (dir === undefined) {
      this.filePath = null;
      return;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.filePath = join(dir, 'processes.json');
    this.load();
  }

  private load(): void {
    if (this.filePath === null || !existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const value of parsed) {
        const record = parseStoredRecord(value);
        if (record !== undefined) this.records.set(record.uid, record);
      }
    } catch {
      // A corrupt index must not prevent the daemon from starting.
      this.records.clear();
    }
  }

  private persist(): void {
    if (this.filePath === null) return;
    try {
      const temporary = `${this.filePath}.tmp`;
      writeFileSync(temporary, JSON.stringify([...this.records.values()]), { mode: 0o600 });
      renameSync(temporary, this.filePath);
    } catch {
      // The journal is an observability/recovery index; log files and live tasks remain usable.
    }
  }

  upsert(record: StoredProcessTask): void {
    this.records.set(record.uid, record);
    this.persist();
  }

  remove(uid: string): void {
    if (!this.records.delete(uid)) return;
    this.persist();
  }

  /** Returns live processes from an earlier daemon generation for this workspace. */
  recover(cwd: string): StoredProcessTask[] {
    const alive: StoredProcessTask[] = [];
    const dead: string[] = [];
    for (const record of this.records.values()) {
      if (record.cwd !== cwd || this.claimed.has(record.uid)) continue;
      if (isPidAlive(record.pid)) {
        this.claimed.add(record.uid);
        alive.push(record);
      } else {
        dead.push(record.uid);
      }
    }
    for (const uid of dead) this.records.delete(uid);
    if (dead.length > 0) this.persist();
    return alive;
  }

  removePid(pid: number): void {
    for (const [uid, record] of this.records) {
      if (record.pid === pid) this.records.delete(uid);
    }
    this.persist();
  }
}

export const taskLogPath = (dir: string, id: string, pid: number, startedAt: number): string => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, `${startedAt}-${pid}-${id.replace(/[^A-Za-z0-9_.-]+/g, '_')}.log`);
};

export const readTail = (path: string, maxChars: number): string => {
  try {
    const content = readFileSync(path, 'utf8');
    return content.length > maxChars ? content.slice(-maxChars) : content;
  } catch {
    return '';
  }
};

export const ensureTaskDirectory = (dir: string | undefined): string | undefined => {
  if (dir === undefined) return undefined;
  mkdirSync(dirname(dir), { recursive: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};
