import { multiagentDefault } from '@unagent/plugin-multiagent-default';
import { FakeModel, callTool, echoTool, say, testProfile } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '../src/index.ts';
import { WINDOW, fakeWorkspace } from './support/autocompact-helpers.ts';

let kernel: Kernel | undefined;
afterEach(async () => {
  await kernel?.dispose();
  kernel = undefined;
});

/** What `/autocompact` reports about a session: the limit in effect and whether its context is past it. */
const outlook = (session: { contextLimit: { value: number; isOverLimit(): boolean } }) =>
  ({ limit: session.contextLimit.value, overLimit: session.contextLimit.isOverLimit() });

describe('/autocompact: setting the cap', () => {
  it('caps every live and new session at the smaller of the cap and the model window, persisting first', async () => {
    const persisted: (number | null)[] = [];
    kernel = await createKernel({
      plugins: testProfile({ model: new FakeModel() }).plugins,
      session: { maxContextTokens: WINDOW },
      onAutoCompactChange: async (tokens) => {
        persisted.push(tokens);
      },
    });
    const first = await kernel.sessions.create({ cwd: '/w' });
    const second = await kernel.sessions.create({ cwd: '/w' });
    expect(first.contextLimit.value).toBe(WINDOW);

    await kernel.sessions.setAutoCompactTokens(400_000);
    expect(outlook(first)).toEqual({ limit: 400_000, overLimit: false });
    expect(second.contextLimit.value).toBe(400_000);
    expect((await kernel.sessions.create({ cwd: '/w' })).contextLimit.value).toBe(400_000);

    // Above the model's window the window stays the limit.
    await kernel.sessions.setAutoCompactTokens(WINDOW * 2);
    expect(first.contextLimit.value).toBe(WINDOW);

    await kernel.sessions.setAutoCompactTokens(null);
    expect(first.contextLimit.value).toBe(WINDOW);
    expect(second.contextLimit.value).toBe(WINDOW);
    expect((await kernel.sessions.create({ cwd: '/w' })).contextLimit.value).toBe(WINDOW);
    expect(persisted).toEqual([400_000, WINDOW * 2, null]);
  });
  it('changes no session when the cap cannot be persisted', async () => {
    kernel = await createKernel({
      plugins: testProfile({ model: new FakeModel() }).plugins,
      session: { maxContextTokens: WINDOW },
      onAutoCompactChange: async () => {
        throw new Error('settings.toml is read-only');
      },
    });
    const first = await kernel.sessions.create({ cwd: '/w' });
    const second = await kernel.sessions.create({ cwd: '/w' });
    await expect(kernel.sessions.setAutoCompactTokens(400_000)).rejects.toThrow('settings.toml is read-only');
    expect(first.contextLimit.value).toBe(WINDOW);
    expect(second.contextLimit.value).toBe(WINDOW);
  });
  it('lets a cleared cap replace the one a session was created with, on resume and in agents it starts', async () => {
    const { plugins, store } = testProfile({
      tools: [echoTool],
      model: new FakeModel([
        callTool('subagent', { task: 'child', tools: ['echo'] }, 'c1'), say('first child answered'), say('first done'),
        callTool('subagent', { task: 'child', tools: ['echo'] }, 'c2'), say('second child answered'), say('second done'),
      ]),
    });
    kernel = await createKernel({
      plugins: [...plugins.filter((entry) => entry.plugin.name !== 'test-workspace'), fakeWorkspace, { plugin: multiagentDefault }],
      session: { maxContextTokens: WINDOW },
    });
    const parent = await kernel.sessions.create({ cwd: '/w' });
    await kernel.sessions.setAutoCompactTokens(400_000);
    await parent.submit('start an agent', 'test');
    await parent.whenIdle();
    const manager = kernel.sessions;
    const limitsInLogOrder = (): (number | undefined)[] => manager.tree.descendants(parent.id)
      .map((ref) => manager.tree.session(ref.sessionId)?.contextLimit.value);
    const capped = limitsInLogOrder();
    expect(capped).toEqual([400_000]);

    // `/autocompact off` reaches the running agent and the one started afterwards, although the
    // parent's snapshot still records the cap: every session reads the cap instead of keeping a copy.
    await kernel.sessions.setAutoCompactTokens(null);
    expect(limitsInLogOrder()).toEqual([WINDOW]);
    await parent.submit('start another agent', 'test');
    await parent.whenIdle();
    expect(limitsInLogOrder()).toEqual([WINDOW, WINDOW]);

    // A daemon that starts with no cap resumes the session without the one its snapshot recorded.
    const id = parent.id;
    await kernel.dispose();
    kernel = undefined;
    kernel = await createKernel({ plugins: testProfile({ model: new FakeModel(), store }).plugins, session: { maxContextTokens: WINDOW } });
    const { session } = await kernel.sessions.resume(id);
    expect(session.contextLimit.value).toBe(WINDOW);
    expect(session.runtimeConfig.autoCompactTokens).toBeUndefined();
  });
  it('rejects a cap the kernel cannot apply, and says when a cap was not persisted', async () => {
    kernel = await createKernel({ plugins: testProfile({ model: new FakeModel() }).plugins, session: { maxContextTokens: WINDOW } });
    const session = await kernel.sessions.create({ cwd: '/w' });
    // There is no settings hook in this kernel: the cap applies, and the caller is told it was not saved.
    expect(await kernel.sessions.setAutoCompactTokens(400_000)).toEqual({ persisted: false });
    // A value that would silence compaction (NaN) or fail every request (0, a fraction) is refused before anything changes.
    for (const bad of [0, 999, 2.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      await expect(kernel.sessions.setAutoCompactTokens(bad)).rejects.toThrow(/auto-compaction limit must be a whole number/);
    }
    expect(session.contextLimit.cap).toBe(400_000);
    expect(await kernel.sessions.setAutoCompactTokens(null)).toEqual({ persisted: false });
    expect(session.contextLimit.cap).toBeUndefined();
  });
});
