import {
  HarnessError,
  MAX_BACKGROUND_TASKS_PER_SESSION,
  type BackgroundTaskInfo,
  type BackgroundTaskOutput,
  type BackgroundTaskStatus,
  type SessionEvent,
  type SessionId,
} from '@unagent/contracts';

/** Internal record; the `controller` aborts the detached first turn on kill. */
export interface BackgroundTaskRecord {
  id: string;
  /** Team name of the child agent. */
  agentName: string;
  parentSessionId: SessionId;
  childSessionId: SessionId;
  status: BackgroundTaskStatus;
  startedAt: number;
  finishedAt: number | null;
  result: string | null;
  error: string | null;
  /** Absent for records reconstructed from a previous daemon process. */
  controller?: AbortController;
}

const notFound = (id: string): HarnessError =>
  new HarnessError('background_task_not_found', `unknown background task "${id}" in this session`);

/**
 * Process-local registry of detached background tasks, owned by one
 * {@link SessionManager} (so it lives for the daemon process, not a session).
 *
 * Persistence boundary: every child is still an independent persisted Session
 * with its own JSONL log, but running tasks are not tracked across a daemon
 * restart — their process and AbortControllers are gone. This class is the
 * seam for a future durable registry: keep all callers on these methods and a
 * later implementation can back the same views from disk without changing
 * `SpawnHandle` or the plugin tools.
 */
export class BackgroundTaskRegistry {
  private readonly tasks = new Map<string, BackgroundTaskRecord>();
  /** Starts in flight per parent, reserved synchronously before any await. */
  private readonly starting = new Map<SessionId, number>();
  private seq = 0;
  private readonly now: () => number;
  private readonly maxPerSession: number;

  constructor(now: () => number = Date.now, maxPerSession: number = MAX_BACKGROUND_TASKS_PER_SESSION) {
    this.now = now;
    this.maxPerSession = maxPerSession;
  }

  /** Synchronous concurrency slot; released once the record exists or the start fails. */
  reserve(parentSessionId: SessionId): { release: () => void } {
    const running = this.listFor(parentSessionId).filter((task) => task.status === 'running').length;
    const starting = this.starting.get(parentSessionId) ?? 0;
    if (running + starting >= this.maxPerSession) {
      throw new HarnessError(
        'contract_violation',
        `a session may run at most ${this.maxPerSession} background tasks at once; wait for one to finish or kill it with background_task_kill`,
      );
    }
    this.starting.set(parentSessionId, starting + 1);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.starting.set(parentSessionId, Math.max(0, (this.starting.get(parentSessionId) ?? 1) - 1));
      },
    };
  }

  begin(parentSessionId: SessionId, childSessionId: SessionId, agentName: string, controller: AbortController): BackgroundTaskRecord {
    const id = `bg-${++this.seq}`;
    const record: BackgroundTaskRecord = {
      id, agentName, parentSessionId, childSessionId, status: 'running',
      startedAt: this.now(), finishedAt: null, result: null, error: null, controller,
    };
    this.tasks.set(id, record);
    return record;
  }

  /** Rebuilds terminal/latest records from a parent log after daemon restart. */
  hydrate(parentSessionId: SessionId, events: readonly SessionEvent[]): void {
    for (const event of events) {
      if (event.type !== 'background/task' || event.sessionId !== parentSessionId) continue;
      const task = event;
      const numericId = Number(task.taskId.replace(/^bg-/, ''));
      if (Number.isInteger(numericId)) this.seq = Math.max(this.seq, numericId);
      this.tasks.set(task.taskId, {
        id: task.taskId,
        agentName: task.agentName,
        parentSessionId,
        childSessionId: task.childSessionId,
        status: task.status,
        startedAt: task.startedAt,
        finishedAt: task.finishedAt ?? null,
        result: task.result ?? null,
        error: task.error ?? null,
      });
    }
  }

  /** Marks a running record from a dead process as failed without an AbortController. */
  markInterrupted(id: string, error: string): BackgroundTaskRecord | undefined {
    const record = this.tasks.get(id);
    if (record === undefined || record.status !== 'running') return undefined;
    record.status = 'failed';
    record.finishedAt = this.now();
    record.error = error;
    return record;
  }

  get(id: string): BackgroundTaskRecord | undefined {
    return this.tasks.get(id);
  }

  /** Ownership-checked lookup: tasks are scoped to the session that started them. */
  getForParent(id: string, parentSessionId: SessionId): BackgroundTaskRecord {
    const record = this.tasks.get(id);
    if (record === undefined || record.parentSessionId !== parentSessionId) throw notFound(id);
    return record;
  }

  listFor(parentSessionId: SessionId): BackgroundTaskRecord[] {
    return [...this.tasks.values()].filter((task) => task.parentSessionId === parentSessionId);
  }

  /** Settles a running record; a record already terminal (e.g. killed) is left untouched. */
  finish(
    id: string,
    status: Extract<BackgroundTaskStatus, 'completed' | 'failed'>,
    outcome: { result?: string; error?: string },
  ): BackgroundTaskRecord | undefined {
    const record = this.tasks.get(id);
    if (record === undefined || record.status !== 'running') return undefined;
    record.status = status;
    record.finishedAt = this.now();
    if (status === 'completed') record.result = outcome.result ?? '';
    else record.error = outcome.error ?? 'background task failed';
    return record;
  }

  /** Marks a running task killed; idempotent for an already killed record. */
  markKilled(id: string, reason = 'killed by background_task_kill'): BackgroundTaskRecord | undefined {
    const record = this.tasks.get(id);
    if (record === undefined) return undefined;
    if (record.status === 'running') {
      record.status = 'killed';
      record.finishedAt = this.now();
      record.error = reason;
    }
    return record;
  }

  view(record: BackgroundTaskRecord): BackgroundTaskInfo {
    return {
      id: record.id,
      name: record.agentName,
      parentSessionId: record.parentSessionId,
      childSessionId: record.childSessionId,
      status: record.status,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      hasResult: record.result !== null || record.error !== null,
    };
  }

  outputForParent(id: string, parentSessionId: SessionId): BackgroundTaskOutput {
    const record = this.getForParent(id, parentSessionId);
    return {
      id: record.id,
      name: record.agentName,
      status: record.status,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      ...(record.result === null ? {} : { answer: record.result }),
      ...(record.error === null ? {} : { error: record.error }),
    };
  }
}
