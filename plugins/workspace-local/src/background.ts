import { spawn } from 'node:child_process';
import { createWriteStream, type WriteStream } from 'node:fs';
import type { BackgroundProcess, ProcessTaskInfo, ProcessTaskStatus } from '@unagent/contracts';
import { launchFor, type SandboxConfig } from './sandbox.ts';
import { killProcessTree } from './shell-platform.ts';
import { readTail, taskLogPath } from './task-journal.ts';
import type { ProcessTaskJournal, StoredProcessTask } from './task-journal.ts';

/** Output kept per process between reads; older bytes are dropped first. */
export const BACKGROUND_BUFFER = 200_000;
/** Foreground result buffers are larger because they are returned in one tool result. */
export const FOREGROUND_OUTPUT_BUFFER = 1_000_000;
/** Default number of live background commands one workspace table tracks. */
export const DEFAULT_MAX_BACKGROUND_PROCESSES = 16;
const FINISHED_RETENTION_MS = 30 * 60_000;

export interface BackgroundTableOptions {
  maxTasks?: number;
  journal?: ProcessTaskJournal;
  logDir?: string;
}

interface ProcessEntry extends BackgroundProcess {
  uid: string;
  pid: number;
  logPath: string | null;
  logStream: WriteStream | null;
  counted: boolean;
  startedAt: number;
  finishedAt: number | null;
  killed: boolean;
  runningValue: boolean;
  exitCodeValue: number | null | undefined;
  stdoutBuffer: string;
  stderrBuffer: string;
  appendStdout(chunk: string): void;
  appendStderr(chunk: string): void;
  readonly done: Promise<void>;
  taskInfo(): ProcessTaskInfo;
}

interface OrphanEntry {
  id: string;
  record: StoredProcessTask;
}

/**
 * Background commands of one workspace: started in the same OS sandbox as
 * exec, each in its own process group so kill reaches its children.
 */
export class BackgroundTable {
  private readonly root: string;
  private readonly sandbox: SandboxConfig;
  private readonly maxTasks: number;
  private readonly journal: ProcessTaskJournal | undefined;
  private readonly logDir: string | undefined;
  private readonly processes = new Map<string, ProcessEntry>();
  private readonly orphans = new Map<string, OrphanEntry>();
  private readonly listeners = new Set<() => void>();
  private next = 0;

  constructor(root: string, sandbox: SandboxConfig, options: BackgroundTableOptions = {}) {
    this.root = root;
    this.sandbox = sandbox;
    this.maxTasks = options.maxTasks ?? DEFAULT_MAX_BACKGROUND_PROCESSES;
    this.journal = options.journal;
    this.logDir = options.logDir;
    for (const record of this.journal?.recover(root) ?? []) {
      this.orphans.set(this.orphanId(record.pid), { id: this.orphanId(record.pid), record });
    }
  }

  private orphanId(pid: number): string { return `orphan-${pid}`; }

  private pruneFinished(now = Date.now()): void {
    for (const [id, entry] of this.processes) {
      if (!entry.running && entry.finishedAt !== null && now - entry.finishedAt > FINISHED_RETENTION_MS) {
        this.processes.delete(id);
      }
    }
  }

  start(command: string, wanted: 'on' | 'off' | undefined, options: { counted?: boolean } = {}): ProcessEntry {
    this.pruneFinished();
    const counted = options.counted ?? true;
    this.reserveCapacity(counted);
    const launch = launchFor(this.root, command, wanted === 'off' ? { ...this.sandbox, mode: 'off' } : this.sandbox);
    const child = spawn(launch.file, launch.args, {
      cwd: this.root,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const id = `bg${(this.next += 1)}`;
    const startedAt = Date.now();
    const pid = child.pid ?? 0;
    const { logPath, logStream } = this.openLog(id, pid, startedAt);
    let buffer = '';
    let dropped = 0;
    let resolveDone: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const append = (chunk: Buffer): void => {
      const text = chunk.toString('utf8');
      buffer += text;
      if (buffer.length > BACKGROUND_BUFFER) {
        dropped += buffer.length - BACKGROUND_BUFFER;
        buffer = buffer.slice(-BACKGROUND_BUFFER);
      }
      logStream?.write(text);
    };
    const appendStdout = (chunk: string): void => {
      entry.stdoutBuffer = appendCap(entry.stdoutBuffer, chunk);
    };
    const appendStderr = (chunk: string): void => {
      entry.stderrBuffer = appendCap(entry.stderrBuffer, chunk);
    };
    const entry: ProcessEntry = {
      id,
      uid: `${startedAt}-${pid}-${id}-${Math.random().toString(36).slice(2, 10)}`,
      command,
      pid,
      logPath,
      logStream,
      counted,
      startedAt,
      finishedAt: null,
      killed: false,
      runningValue: true,
      exitCodeValue: undefined,
      stdoutBuffer: '',
      stderrBuffer: '',
      appendStdout,
      appendStderr,
      done,
      read: () => {
        const out = { output: buffer, dropped };
        buffer = '';
        dropped = 0;
        return out;
      },
      peek: () => buffer,
      exitCode: () => entry.exitCodeValue,
      get running() {
        return entry.runningValue;
      },
      kill: () => {
        entry.killed = true;
        if (child.pid !== undefined) killProcessTree(child.pid);
      },
      taskInfo: () => this.taskInfo(entry),
    };

    this.attachChild(child, entry, { append, appendStdout, appendStderr, resolveDone });
    this.processes.set(id, entry);
    if (pid > 0) {
      this.journal?.upsert({
        uid: entry.uid,
        id,
        pid,
        command,
        cwd: this.root,
        logPath: logPath ?? '',
        startedAt,
      });
    }
    this.emit();
    return entry;
  }

  private reserveCapacity(counted: boolean): void {
    if (!counted) return;
    const active = [...this.processes.values()].filter((entry) => entry.running && entry.counted).length;
    if (active >= this.maxTasks) {
      throw new Error(`at most ${this.maxTasks} background commands; stop one with shell_kill first`);
    }
  }

  private openLog(id: string, pid: number, startedAt: number): { logPath: string | null; logStream: WriteStream | null } {
    if (this.logDir === undefined || pid === 0) return { logPath: null, logStream: null };
    const logPath = taskLogPath(this.logDir, id, pid, startedAt);
    const logStream = createWriteStream(logPath, { flags: 'a' });
    logStream.on('error', () => {
      // Logging is best-effort; the ring buffer and lifecycle must survive disk errors.
    });
    return { logPath, logStream };
  }

  private attachChild(
    child: ReturnType<typeof spawn>,
    entry: ProcessEntry,
    controls: {
      append: (chunk: Buffer) => void;
      appendStdout: (chunk: string) => void;
      appendStderr: (chunk: string) => void;
      resolveDone: () => void;
    },
  ): void {
    child.stdout?.on('data', (chunk: Buffer) => {
      controls.append(chunk);
      controls.appendStdout(chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      controls.append(chunk);
      controls.appendStderr(chunk.toString('utf8'));
    });
    child.on('error', (error) => {
      controls.append(Buffer.from(`\n[failed to start: ${error.message}]\n`));
      this.completeEntry(entry, null, controls.resolveDone);
    });
    child.on('close', (code) => {
      this.completeEntry(entry, code, controls.resolveDone);
    });
  }

  private completeEntry(entry: ProcessEntry, code: number | null, resolveDone: () => void): void {
    entry.runningValue = false;
    entry.exitCodeValue = code;
    entry.finishedAt = Date.now();
    this.finishEntry(entry);
    resolveDone();
    this.emit();
  }

  private finishEntry(entry: ProcessEntry): void {
    entry.logStream?.end();
    this.journal?.remove(entry.uid);
  }

  list(): BackgroundProcess[] { return [...this.processes.values()]; }

  tasks(): ProcessTaskInfo[] {
    return [
      ...[...this.processes.values()].map((entry) => this.taskInfo(entry)),
      ...[...this.orphans.values()].map((orphan) => this.orphanTaskInfo(orphan)),
    ];
  }

  private taskInfo(entry: ProcessEntry): ProcessTaskInfo {
    return {
      id: `shell:${entry.id}`,
      kind: 'process',
      command: entry.command,
      status: this.status(entry),
      exitCode: entry.exitCode() ?? null,
      startedAt: entry.startedAt,
      finishedAt: entry.finishedAt,
      pid: entry.pid || null,
      logPath: entry.logPath,
      orphaned: false,
    };
  }

  private orphanTaskInfo(orphan: OrphanEntry): ProcessTaskInfo {
    return {
      id: `shell:${orphan.id}`,
      kind: 'process',
      command: orphan.record.command,
      status: 'running',
      exitCode: null,
      startedAt: orphan.record.startedAt,
      finishedAt: null,
      pid: orphan.record.pid,
      logPath: orphan.record.logPath || null,
      orphaned: true,
    };
  }

  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }


  peekTask(id: string): string {
    const rawId = id.startsWith('shell:') ? id.slice('shell:'.length) : id;
    if (rawId.startsWith('orphan-')) {
      const orphan = this.orphans.get(rawId);
      return orphan ? readTail(orphan.record.logPath, BACKGROUND_BUFFER) : '';
    }
    return this.processes.get(rawId)?.peek?.() ?? '';
  }

  readTaskLog(id: string): { output: string; logPath: string | null } {
    const rawId = id.startsWith('shell:') ? id.slice('shell:'.length) : id;
    if (rawId.startsWith('orphan-')) {
      const orphan = this.orphans.get(rawId);
      return { output: orphan ? readTail(orphan.record.logPath, BACKGROUND_BUFFER) : '', logPath: orphan?.record.logPath ?? null };
    }
    const entry = this.processes.get(rawId);
    return { output: entry?.peek?.() ?? '', logPath: entry?.logPath ?? null };
  }

  killTask(id: string): void {
    const rawId = id.startsWith('shell:') ? id.slice('shell:'.length) : id;
    if (rawId.startsWith('orphan-')) {
      const orphan = this.orphans.get(rawId);
      if (orphan) {
        killProcessTree(orphan.record.pid);
        this.journal?.removePid(orphan.record.pid);
        this.orphans.delete(rawId);
        this.emit();
      }
      return;
    }
    const entry = this.processes.get(rawId);
    if (entry?.running) entry.kill();
  }

  killAll(): void {
    for (const entry of this.processes.values()) entry.kill();
    for (const orphan of this.orphans.values()) {
      killProcessTree(orphan.record.pid);
      this.journal?.removePid(orphan.record.pid);
    }
    this.processes.clear();
    this.orphans.clear();
    this.emit();
  }

  private status(entry: ProcessEntry): ProcessTaskStatus {
    if (entry.running) return 'running';
    if (entry.killed) return 'killed';
    const code = entry.exitCode();
    if (code === 0) return 'completed';
    if (code === null || code === undefined) return 'failed';
    return 'failed';
  }

  private emit(): void { for (const listener of this.listeners) listener(); }
}

const appendCap = (current: string, chunk: string): string => {
  const next = current + chunk;
  return next.length > FOREGROUND_OUTPUT_BUFFER ? next.slice(-FOREGROUND_OUTPUT_BUFFER) : next;
};
