import { FakeModel, blockingTool, callTool, echoTool, eventsOfType, hang, say, testProfile } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '../src/index.ts';

let kernel: Kernel | undefined;
afterEach(async () => {
  await kernel?.dispose();
  kernel = undefined;
});

const setup = async (options: Parameters<typeof testProfile>[0] & { model: FakeModel }) => {
  const { plugins } = testProfile({ tools: [echoTool], ...options });
  kernel = await createKernel({ plugins, session: { approvalTimeoutMs: 200 } });
  const session = await kernel.sessions.create({ cwd: '/work' });
  return session;
};

describe('steer', () => {
  it('injects a steer at the tool boundary into the same turn with an envelope', async () => {
    const block = blockingTool();
    const model = new FakeModel([callTool('block', {}, 'c1'), say('done')]);
    const session = await setup({ model, tools: [block] });

    await session.submit('go', 'test');
    await block.started;

    const steer = await session.steer('only run the auth package', 'test');
    expect(steer.disposition).toBe('pending');

    block.release();
    await session.whenIdle();

    const started = eventsOfType(session.log.events, 'turn/started');
    const steered = eventsOfType(session.log.events, 'turn/steered');
    expect(started).toHaveLength(1);
    expect(steered).toHaveLength(1);
    expect(steered[0]?.turnId).toBe(started[0]?.turnId);
    expect(steered[0]?.inputIds).toContain(steer.inputId);

    expect(model.requests).toHaveLength(2);
    const steerMessage = model.requests[1]?.messages.filter((m) => m.role === 'user').at(-1);
    expect(steerMessage?.content).toContain('only run the auth package');
    expect(steerMessage?.content).toContain('运行中补充');
  });

  it('renders steer verbatim when the envelope is disabled', async () => {
    const block = blockingTool();
    const model = new FakeModel([callTool('block', {}, 'c1'), say('done')]);
    const { plugins } = testProfile({ tools: [block], model });
    kernel = await createKernel({
      plugins,
      session: { approvalTimeoutMs: 200, steerEnvelope: false },
    });
    const session = await kernel.sessions.create({ cwd: '/work' });

    await session.submit('go', 'test');
    await block.started;
    await session.steer('plain correction', 'test');
    block.release();
    await session.whenIdle();

    const steerMessage = model.requests[1]?.messages.filter((m) => m.role === 'user').at(-1);
    expect(steerMessage?.content).toBe('plain correction');
  });

  it('deduplicates by clientMessageId even across an idempotent replay', async () => {
    const model = new FakeModel([hang()]);
    const session = await setup({ model });
    await session.submit('go', 'test');
    await model.hanging();

    const first = await session.steer('same correction', 'test', { clientMessageId: 'msg-1' });
    const second = await session.steer('same correction', 'test', { clientMessageId: 'msg-1' });
    expect(second.inputId).toBe(first.inputId);
    expect(second.disposition).toBe('pending');

    const accepted = session.log.events.filter((e) => e.type === 'input/accepted' && e.clientMessageId === 'msg-1');
    expect(accepted).toHaveLength(1);

    session.interrupt();
    await session.whenIdle();
  });

  it('moves an unclaimed steer into the next turn after interrupt (no loss)', async () => {
    const model = new FakeModel([hang(), say('after')]);
    const session = await setup({ model });
    await session.submit('go', 'test');
    await model.hanging();

    const steer = await session.steer('new direction', 'test');
    expect(steer.disposition).toBe('pending');

    session.interrupt();
    await session.whenIdle();

    const started = eventsOfType(session.log.events, 'turn/started');
    expect(started).toHaveLength(2);
    expect(eventsOfType(session.log.events, 'turn/steered')).toHaveLength(0);
    expect(started[1]?.inputIds).toContain(steer.inputId);
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]?.messages.at(-1)).toMatchObject({ role: 'user', content: 'new direction' });
  });
});
