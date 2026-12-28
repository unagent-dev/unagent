import { definePlugin, deriveMessages } from '@unagent/contracts';
import type { ContextCompactor, PluginEntry, SalvageContext } from '@unagent/contracts';
import { FakeModel, blockingTool, say, testProfile, type MemorySessionStore } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '../src/index.ts';
import { measurePressure } from '../src/session/context-pressure.ts';
import { WINDOW, compactorPlugin, recordingCompactor, usedReply } from './support/autocompact-helpers.ts';

let kernel: Kernel | undefined;
afterEach(async () => {
  await kernel?.dispose();
  kernel = undefined;
});

/** What `/autocompact` reports about a session: the limit in effect and whether its context is past it. */
const outlook = (session: { contextLimit: { value: number; isOverLimit(): boolean } }) =>
  ({ limit: session.contextLimit.value, overLimit: session.contextLimit.isOverLimit() });

describe('/autocompact: compaction', () => {
  it('compacts an idle session that a lowered cap leaves over the limit, once per unchanged state', async () => {
    const calls: SalvageContext[] = [];
    const salvage = recordingCompactor(calls);
    kernel = await createKernel({
      plugins: [...testProfile({ model: new FakeModel([usedReply(50_000)]) }).plugins, compactorPlugin(salvage.compactor)],
      session: { maxContextTokens: WINDOW },
    });
    const used = await kernel.sessions.create({ cwd: '/w' });
    const unused = await kernel.sessions.create({ cwd: '/w' });
    await used.submit('build up context', 'test');
    await used.whenIdle();

    // Applying the cap kicks the compaction off; asking again joins the run in flight.
    await kernel.sessions.setAutoCompactTokens(50_000);
    expect(outlook(used)).toEqual({ limit: 50_000, overLimit: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ sessionId: used.id, estimate: 50_000, limit: 50_000 });
    const joined = used.contextLimit.compactIfOverLimit();
    salvage.release();
    expect(await joined).toBe(true);
    expect(calls).toHaveLength(1);

    // The compactor logged nothing, so the session is still over the limit: the same state is not summarized again.
    await kernel.sessions.setAutoCompactTokens(50_000);
    expect(await used.contextLimit.compactIfOverLimit()).toBe(false);
    expect(calls).toHaveLength(1);
    // A lower limit asks for a deeper cut, which is a new attempt.
    await kernel.sessions.setAutoCompactTokens(20_000);
    expect(await used.contextLimit.compactIfOverLimit()).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ limit: 20_000 });

    // Under the trigger ratio, or never used, a session is left alone.
    await kernel.sessions.setAutoCompactTokens(70_000);
    expect(outlook(used)).toEqual({ limit: 70_000, overLimit: false });
    expect(outlook(unused)).toEqual({ limit: 70_000, overLimit: false });
    expect(await unused.contextLimit.compactIfOverLimit()).toBe(false);
    expect(calls).toHaveLength(2);
  });
  it('uses the session compaction trigger ratio when judging idle pressure', async () => {
    const calls: SalvageContext[] = [];
    const salvage = recordingCompactor(calls);
    kernel = await createKernel({
      plugins: [...testProfile({ model: new FakeModel([usedReply(70_000)]) }).plugins, compactorPlugin(salvage.compactor)],
      session: { maxContextTokens: WINDOW, compactionTriggerRatio: 0.6 },
    });
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.submit('build up context', 'test');
    await session.whenIdle();

    await kernel.sessions.setAutoCompactTokens(100_000);
    const running = session.contextLimit.compactIfOverLimit();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ estimate: 70_000, limit: 100_000 });
    salvage.release();
    await running;
  });

  it('compacts a resumed session that sits above the current cap', async () => {
    const calls: SalvageContext[] = [];
    const salvage = recordingCompactor(calls);
    const { plugins, store } = testProfile({ model: new FakeModel([usedReply(50_000)]) });
    kernel = await createKernel({
      plugins: [...plugins, compactorPlugin(salvage.compactor)],
      session: { maxContextTokens: WINDOW },
    });
    const before = await kernel.sessions.create({ cwd: '/w' });
    await before.submit('build up context', 'test');
    await before.whenIdle();
    const id = before.id;
    await kernel.dispose();
    kernel = undefined;

    // A later daemon start: the operator lowered the cap while the session was closed.
    kernel = await createKernel({
      plugins: [...testProfile({ model: new FakeModel([say('ok')]), store: store as MemorySessionStore }).plugins, compactorPlugin(salvage.compactor)],
      session: { maxContextTokens: WINDOW, autoCompactTokens: 10_000 },
    });
    const { session } = await kernel.sessions.resume(id);
    expect(session.contextLimit.value).toBe(10_000);
    expect(calls).toHaveLength(1);
    salvage.release();
    expect(await session.contextLimit.compactIfOverLimit()).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ sessionId: id, estimate: 50_000, limit: 10_000 });
  });
  it('enforces a cap lowered while a turn runs before that turn asks the model again', async () => {
    const calls: SalvageContext[] = [];
    const block = blockingTool();
    const state = { shrunk: false };
    const model = new FakeModel([usedReply(50_000, [{ type: 'tool.call', id: 'c1', name: 'block', args: {} }]), say('continued')]);
    // The compactor "shrinks" history, as a real one does by logging a checkpoint; the projection then shows less.
    const shrinkable: PluginEntry = {
      plugin: definePlugin({
        name: 'shrink-context',
        provides: ['context'],
        resolveConfig: () => undefined,
        apply: (ctx) => {
          ctx.provide('context', {
            contract: 'context@1',
            project: (events) => (state.shrunk ? [{ role: 'user', content: 'checkpoint' }] : deriveMessages(events)),
          });
        },
      }),
    };
    const compactor: ContextCompactor = {
      contract: 'context-compactor@1',
      owner: 'probe-compactor',
      triggerRatio: 0.85,
      async salvage(ctx) {
        calls.push(ctx);
        state.shrunk = true;
        return true;
      },
    };
    kernel = await createKernel({
      plugins: [
        ...testProfile({ model, tools: [block] }).plugins.filter((entry) => entry.plugin.name !== 'context-default'),
        shrinkable,
        compactorPlugin(compactor),
      ],
      session: { maxContextTokens: WINDOW },
    });
    const session = await kernel.sessions.create({ cwd: '/w' });
    const turn = session.submit('use the blocking tool', 'test');
    await block.started;
    await expect(session.contextLimit.compactIfOverLimit()).resolves.toBe(false);

    // The turn is running: nothing compacts yet, and the cap reaches its next model request.
    await kernel.sessions.setAutoCompactTokens(10_000);
    expect(calls).toHaveLength(0);
    block.release();
    await turn;
    await session.whenIdle();

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ sessionId: session.id, limit: 10_000 });
    // The request after the salvage sees the shrunk history and the turn completes on it.
    expect(model.requests.at(-1)?.messages).toEqual([{ role: 'user', content: 'checkpoint' }]);
    const lastTurn = session.log.events.filter((event) => event.type === 'turn/completed').at(-1);
    expect(lastTurn).toMatchObject({ type: 'turn/completed', outcome: { status: 'completed' } });
  });
  it('lets a turn start during an idle compaction without a second summarizer running at the same time', async () => {
    const calls: SalvageContext[] = [];
    const gates: (() => void)[] = [];
    // The compaction plugin serializes the salvages of one session; the stand-in does the same, and each run waits for its own gate.
    let tail: Promise<unknown> = Promise.resolve();
    const serializing: ContextCompactor = {
      contract: 'context-compactor@1',
      owner: 'probe-compactor',
      triggerRatio: 0.85,
      salvage(ctx) {
        const run = tail.then(async () => {
          calls.push(ctx);
          await new Promise<void>((resolve) => {
            gates.push(resolve);
          });
          return true;
        });
        tail = run.catch(() => undefined);
        return run;
      },
    };
    kernel = await createKernel({
      plugins: [...testProfile({ model: new FakeModel([usedReply(50_000), say('done')]) }).plugins, compactorPlugin(serializing)],
      session: { maxContextTokens: WINDOW },
    });
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.submit('build up context', 'test');
    await session.whenIdle();

    // The cap kicks off an idle compaction, which stays in flight while a new turn starts.
    await kernel.sessions.setAutoCompactTokens(50_000);
    expect(calls).toHaveLength(1);
    const turn = session.submit('keep going', 'test');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    // The turn's own request is over the limit too, but it queues behind the running compaction instead of summarizing concurrently.
    expect(session.isTurnActive()).toBe(true);
    expect(calls).toHaveLength(1);

    gates[0]?.();
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ sessionId: session.id, limit: 50_000 });
    gates[1]?.();
    await turn;
    await session.whenIdle();
    const lastTurn = session.log.events.filter((event) => event.type === 'turn/completed').at(-1);
    expect(lastTurn).toMatchObject({ type: 'turn/completed', outcome: { status: 'completed' } });
  });
  it('asks a running turn for one more salvage when the limit drops below what the last one aimed at', () => {
    const compactor = { triggerRatio: 0.85 } as ContextCompactor;
    const state = { settledAt: 900, settledLimit: 1_000 };
    const at = (maxContextTokens: number) => measurePressure({ events: () => [], maxContextTokens }, 900, compactor, state);
    // After a salvage the same request is not summarized again under the same limit.
    expect(at(1_000).salvageDue).toBe(false);
    // A lower cap changes what "over the limit" means, so the request gets one more attempt.
    expect(at(500).salvageDue).toBe(true);
    state.settledAt = 900;
    state.settledLimit = 500;
    expect(at(500).salvageDue).toBe(false);
  });
  it('closes promptly while an idle compaction is in flight, without writing after the log closes', async () => {
    const calls: SalvageContext[] = [];
    let appendAfterClose = 0;
    const compactor: ContextCompactor = {
      contract: 'context-compactor@1',
      owner: 'probe-compactor',
      triggerRatio: 0.85,
      salvage: async (ctx) => {
        calls.push(ctx);
        // Like a real summary that outlasts its abort signal, commit only once released.
        await new Promise<void>((resolve) => setTimeout(resolve, 30));
        try {
          await ctx.appendEvent('probe', { version: 1 });
        } catch {
          return true; // the session refused the commit: the expected outcome
        }
        appendAfterClose += 1;
        return true;
      },
    };
    kernel = await createKernel({
      plugins: [...testProfile({ model: new FakeModel([usedReply(50_000), say('later')]) }).plugins, compactorPlugin(compactor)],
      session: { maxContextTokens: WINDOW },
    });
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.submit('build up context', 'test');
    await session.whenIdle();
    await kernel.sessions.setAutoCompactTokens(50_000);
    // A turn that queues behind the running compaction would hold up an ordinary shutdown.
    void session.submit('keep going', 'test');
    await new Promise((resolve) => setImmediate(resolve));

    const started = Date.now();
    await session.close();
    // Closing is asked for again by whoever holds the session; the teardown itself runs once.
    await expect(session.close()).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
    await new Promise((resolve) => setTimeout(resolve, 80));
    // The idle compaction was aborted; a salvage the queued turn asked for afterwards was aborted with that turn.
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.every((call) => call.signal.aborted)).toBe(true);
    expect(appendAfterClose).toBe(0);
    const tail = session.log.events.at(-1)?.type;
    expect(tail).not.toBe('plugin/event');
  });
});
