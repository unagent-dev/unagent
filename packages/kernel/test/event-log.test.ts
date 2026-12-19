import { SESSION_FORMAT_VERSION, asInputId, asSessionId, isHarnessError, type LoadedLog, type SessionLogHandle } from '@unagent/contracts';
import { MemorySessionStore, eventTypes } from '@unagent/testkit';
import { describe, expect, it } from 'vitest';
import { EventLog, upgradeLog } from '../src/index.ts';

const sessionId = asSessionId('s1');
const header = { formatVersion: SESSION_FORMAT_VERSION, sessionId, createdAt: 0 };
const input = (n: number) => ({ type: 'input/accepted', inputId: asInputId(`i${n}`), text: `hi ${n}`, source: 'test' }) as const;
const step = (n: number) => ({ type: 'step/started', turnId: 't1', step: n }) as never;

describe('EventLog', () => {
  it('assigns monotonic seq and notifies subscribers in order', async () => {
    const store = new MemorySessionStore();
    const log = new EventLog(sessionId, await store.create(header), []);
    const seen: number[] = [];
    log.subscribe((event) => seen.push(event.seq));
    await log.append(input(1));
    await log.append(step(0));
    await log.flush();
    expect(seen).toEqual([1, 2]);
    expect(store.events(sessionId).map((event) => event.seq)).toEqual([1, 2]);
  });

  it('keeps every durable event across a crash and may lose only later batched events', async () => {
    const store = new MemorySessionStore();
    const log = new EventLog(sessionId, await store.create(header), []);
    await log.append(step(0));
    await log.append(input(1));
    void log.append(step(1));
    store.simulateCrash();
    expect(eventTypes(store.events(sessionId))).toEqual(['step/started', 'input/accepted']);
  });

  it('poisons the log after a write failure', async () => {
    const store = new MemorySessionStore();
    const handle: SessionLogHandle = { ...(await store.create(header)), append: async () => Promise.reject(new Error('disk full')) };
    const log = new EventLog(sessionId, handle, []);
    await expect(log.append(input(1))).rejects.toThrow('log write failed');
    await expect(log.append(input(2))).rejects.toSatisfy((error) => isHarnessError(error, 'log_corrupt'));
  });

  it('rejects logs written by a newer format', () => {
    const newer = { header: { ...header, formatVersion: SESSION_FORMAT_VERSION + 1 }, events: [], droppedBytes: 0 };
    expect(() => upgradeLog(newer)).toThrow(/reads up to/);
  });

  it('migrates a v1 log to v2 without rewriting events', () => {
    const v1 = { header: { formatVersion: 1, sessionId, createdAt: 0 }, events: [input(1)], droppedBytes: 0 } as unknown as LoadedLog;
    const upgraded = upgradeLog(v1);
    expect(upgraded.header.formatVersion).toBe(SESSION_FORMAT_VERSION);
    expect(upgraded.events).toHaveLength(1);
    expect(upgraded.events[0]).toMatchObject({ type: 'input/accepted', text: 'hi 1' });
  });
});
