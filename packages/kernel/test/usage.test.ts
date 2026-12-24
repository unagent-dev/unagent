import { addUsage, cacheHitRate, emptyUsage, outputTokensPerSecond } from '@unagent/contracts';
import { FakeModel, eventsOfType, hang, testProfile } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, projectSnapshot, type Kernel } from '../src/index.ts';

let kernel: Kernel | undefined;
afterEach(async () => {
  await kernel?.dispose();
  kernel = undefined;
});

const usage = (input: number, output: number, cached?: number) =>
  ({ type: 'usage', input, output, ...(cached === undefined ? {} : { cached }) }) as const;

describe('token usage', () => {
  it('logs usage per request and folds totals, cache rate and context fill into the snapshot', async () => {
    const model = new FakeModel([
      { events: [{ type: 'text.delta', text: 'a' }, usage(1000, 40, 0), { type: 'finish', reason: 'stop' }] },
      { events: [{ type: 'text.delta', text: 'b' }, usage(1200, 60, 900), { type: 'finish', reason: 'stop' }] },
    ]);
    const { plugins } = testProfile({ model });
    kernel = await createKernel({ plugins });
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.submit('one', 'test');
    await session.whenIdle();
    await session.submit('two', 'test');
    await session.whenIdle();
    const usageEvents = eventsOfType(session.log.events, 'model/usage');
    expect(usageEvents.map((event) => event.usage)).toEqual([
      { input: 1000, output: 40, cached: 0 },
      { input: 1200, output: 60, cached: 900 },
    ]);
    // The kernel records a generation window on every usage event; its exact
    // value is wall-clock dependent, so only its shape is asserted here.
    for (const event of usageEvents) {
      expect(event.timing?.generationMs).toEqual(expect.any(Number));
      expect(event.timing?.generationMs).toBeGreaterThanOrEqual(0);
    }
    const totals = projectSnapshot(session.log.events, 'idle').usage;
    expect(model.requests.map((request) => request.sessionId)).toEqual([session.id, session.id]);
    expect(totals).toMatchObject({ requests: 2, input: 2200, output: 100, reasoning: 0, cached: 900, cacheBase: 2200, lastInput: 1200 });
    expect(totals.outputGenerationMs).toBeGreaterThanOrEqual(0);
    expect(totals.timedOutput).toBeGreaterThanOrEqual(0);
    expect(cacheHitRate(totals)).toBeCloseTo(900 / 2200);
  });

  it('records usage reported before an interrupt', async () => {
    const model = new FakeModel([hang([usage(500, 5)])]);
    const { plugins } = testProfile({ model });
    kernel = await createKernel({ plugins });
    const session = await kernel.sessions.create({ cwd: '/w' });
    const hanging = model.hanging();
    await session.submit('go', 'test');
    await hanging;
    session.interrupt();
    await session.whenIdle();
    expect(eventsOfType(session.log.events, 'model/usage')).toHaveLength(1);
  });

  it('reports the model and approval policy the session runs with', async () => {
    const { plugins } = testProfile({ model: new FakeModel(), approver: null });
    kernel = await createKernel({ plugins, session: { maxContextTokens: 64_000 } });
    const session = await kernel.sessions.create({ cwd: '/w' });
    expect(session.info()).toEqual({ model: 'fake', reasoning: null, approval: null, sessionApproval: null, contextLimit: 64_000, presentation: 'native' });
  });
});


describe('output throughput pairing', () => {
  it('pairs output with its generation window and computes tokens per second', () => {
    let totals = emptyUsage();
    totals = addUsage(totals, { input: 10, output: 100 }, { generationMs: 1000 });
    totals = addUsage(totals, { input: 20, output: 300 }, { generationMs: 3000 });
    // 400 tokens over 4.0s = 100 tok/s.
    expect(totals.timedOutput).toBe(400);
    expect(totals.outputGenerationMs).toBe(4000);
    expect(outputTokensPerSecond(totals)).toBeCloseTo(100);
  });

  it('excludes legacy events without timing from the speed numerator and denominator', () => {
    let totals = emptyUsage();
    // Old log event: output is still counted for the token total, but not timed.
    totals = addUsage(totals, { input: 9000, output: 9000 });
    totals = addUsage(totals, { input: 100, output: 100 }, { generationMs: 1000 });
    expect(totals.output).toBe(9100);
    expect(totals.timedOutput).toBe(100);
    expect(totals.outputGenerationMs).toBe(1000);
    expect(outputTokensPerSecond(totals)).toBeCloseTo(100);
  });

  it('returns null when no request has a measured window', () => {
    const totals = addUsage(emptyUsage(), { input: 10, output: 5 });
    expect(outputTokensPerSecond(totals)).toBeNull();
  });

  it('ignores a zero-length window so it cannot divide by zero or count output', () => {
    const totals = addUsage(emptyUsage(), { input: 10, output: 50 }, { generationMs: 0 });
    expect(totals.timedOutput).toBe(0);
    expect(outputTokensPerSecond(totals)).toBeNull();
  });
});
