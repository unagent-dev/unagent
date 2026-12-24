import { MAX_MODEL_RETRIES, ModelRequestError, modelRetryDelay } from '@unagent/contracts';
import { FakeModel, eventsOfType, fail, say, testProfile } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '../src/index.ts';

let kernel: Kernel | undefined;
afterEach(async () => {
  await kernel?.dispose();
  kernel = undefined;
});

const start = async (model: FakeModel) => {
  kernel = await createKernel({ plugins: testProfile({ model }).plugins });
  return kernel.sessions.create({ cwd: '/w' });
};

const overloaded = (retryAfterMs?: number): ModelRequestError =>
  new ModelRequestError('overloaded', { status: 503, transient: true, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });

describe('model request retries', () => {
  it('sends the same request again and keeps the failed attempts out of history', async () => {
    const model = new FakeModel([fail(overloaded(0), [{ type: 'text.delta', text: 'par' }]), fail(overloaded(0)), say('whole answer')]);
    const session = await start(model);
    await session.submit('go', 'test');
    await session.whenIdle();
    expect(eventsOfType(session.log.events, 'turn/completed')[0]?.outcome).toEqual({ status: 'completed' });
    expect(eventsOfType(session.log.events, 'model/attempt').map((event) => [event.error, event.partialText])).toEqual([
      ['overloaded; retrying in <1s (1/6)', 'par'],
      ['overloaded; retrying in <1s (2/6)', ''],
    ]);
    expect(model.requests[2]).toEqual(model.requests[0]);
    expect(eventsOfType(session.log.events, 'model/message').map((event) => event.message.text)).toEqual(['whole answer']);
  });

  it('stops waiting when the user interrupts', async () => {
    const model = new FakeModel([fail(overloaded(50_000)), say('never sent')]);
    const session = await start(model);
    await session.submit('go', 'test');
    await expect.poll(() => eventsOfType(session.log.events, 'model/attempt').length).toBe(1);
    session.interrupt();
    await session.whenIdle();
    expect(eventsOfType(session.log.events, 'turn/completed')[0]?.outcome).toMatchObject({ status: 'interrupted' });
    expect(model.requests).toHaveLength(1);
  });

  it('waits longer each time, and gives up on lasting failures, long waits and too many tries', () => {
    const delays = [0, 1, 2, 3, 4, 5].map((retries) => modelRetryDelay(overloaded(), retries, () => 0.5));
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
    expect(modelRetryDelay(overloaded(5_000), 0)).toBe(5_000);
    expect(modelRetryDelay(overloaded(61_000), 0)).toBeNull();
    expect(modelRetryDelay(overloaded(), MAX_MODEL_RETRIES)).toBeNull();
    expect(modelRetryDelay(new ModelRequestError('bad key', { status: 401, transient: false }), 0)).toBeNull();
    expect(modelRetryDelay(new TypeError('a bug in a plugin'), 0)).toBeNull();
  });
});
