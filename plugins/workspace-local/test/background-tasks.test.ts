import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BackgroundTable } from '../src/background.ts';
import { localShell } from '../src/shell.ts';
import { ProcessTaskJournal } from '../src/task-journal.ts';
import { DEFAULT_SANDBOX } from '../src/sandbox.ts';

const tables: BackgroundTable[] = [];

const makeTable = () => {
  const root = mkdtempSync(join(tmpdir(), 'unagent-bg-'));
  const table = new BackgroundTable(root, { ...DEFAULT_SANDBOX, mode: 'off' });
  tables.push(table);
  return table;
};

const waitFor = async (predicate: () => boolean): Promise<void> => {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for background task');
};

afterEach(() => {
  for (const table of tables.splice(0)) table.killAll();
});

describe('BackgroundTable process tasks', () => {
  it('projects completed commands as process tasks', async () => {
    const table = makeTable();
    const task = table.start('node -e "process.stdout.write(\'ok\')"', 'off');
    await waitFor(() => !task.running);

    const tasks = table.tasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: `shell:${task.id}`,
      kind: 'process',
      command: expect.stringContaining('node -e'),
      status: 'completed',
      exitCode: 0,
    });
    expect(tasks[0]?.startedAt).toBeGreaterThan(0);
    expect(tasks[0]?.finishedAt).not.toBeNull();
  });

  it('kills a running task through its unified id', async () => {
    const table = makeTable();
    const task = table.start('sleep 30', 'off');
    await waitFor(() => task.running);

    table.killTask(`shell:${task.id}`);
    await waitFor(() => !task.running);
    expect(table.tasks()[0]?.status).toBe('killed');
  });

  it('notifies subscribers on start and exit', async () => {
    const table = makeTable();
    const events: number[] = [];
    const unsubscribe = table.subscribe(() => events.push(table.tasks().length));
    table.start('sleep 0.1', 'off');
    await waitFor(() => table.tasks()[0]?.status === 'completed');
    unsubscribe();
    expect(events.length).toBeGreaterThanOrEqual(2);
  });

  it('streams output to a durable log file and reports its path', async () => {
    const root = mkdtempSync(join(tmpdir(), 'unagent-bg-log-'));
    const taskDir = mkdtempSync(join(tmpdir(), 'unagent-task-dir-'));
    const table = new BackgroundTable(root, { ...DEFAULT_SANDBOX, mode: 'off' }, { logDir: taskDir });
    tables.push(table);
    const task = table.start("printf 'durable-log-line\\n'", 'off');
    await waitFor(() => !task.running);
    const info = table.tasks().find((entry) => entry.id === `shell:${task.id}`);
    expect(info?.logPath).toBeTruthy();
    await waitFor(() => Boolean(info?.logPath && existsSync(info.logPath) && readFileSync(info.logPath, 'utf8').includes('durable-log-line')));
  });

  it('promotes a timed-out foreground command to a tracked background task', async () => {
    const root = mkdtempSync(join(tmpdir(), 'unagent-bg-timeout-'));
    const shell = localShell(root, { ...DEFAULT_SANDBOX, mode: 'off' });
    const result = await shell.exec('sleep 30', { timeoutMs: 50, signal: new AbortController().signal, sandbox: 'off' });
    expect(result.timedOut).toBe(true);
    expect(result.backgroundTask?.id).toMatch(/^shell:bg\d+$/);
    expect(shell.tasks?.()[0]?.status).toBe('running');
    shell.killAll?.();
  });

  it('recovers live processes from a previous daemon journal as orphans', async () => {
    const root = mkdtempSync(join(tmpdir(), 'unagent-bg-orphan-'));
    const taskDir = mkdtempSync(join(tmpdir(), 'unagent-task-journal-'));
    const journal = new ProcessTaskJournal(taskDir);
    const first = new BackgroundTable(root, { ...DEFAULT_SANDBOX, mode: 'off' }, { journal, logDir: join(taskDir, 'logs') });
    tables.push(first);
    const task = first.start('sleep 30', 'off');
    await waitFor(() => task.running);

    const second = new BackgroundTable(root, { ...DEFAULT_SANDBOX, mode: 'off' }, { journal, logDir: join(taskDir, 'logs') });
    tables.push(second);
    const orphan = second.tasks().find((entry) => entry.orphaned);
    expect(orphan).toMatchObject({ pid: task.pid, command: 'sleep 30', status: 'running' });
    expect(orphan?.logPath).toBeTruthy();

    second.killTask(orphan!.id);
    // The first table represents the old daemon generation and did not set its
    // own killed flag; cross-generation SIGKILL surfaces as a non-zero/null exit.
    await waitFor(() => first.tasks()[0]?.status !== 'running');
  });
});
