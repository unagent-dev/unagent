import { HarnessError, MAX_AGENT_DEPTH, type SessionId, type Workspace } from '@unagent/contracts';
import { multiagentDefault } from '@unagent/plugin-multiagent-default';
import { FakeModel, MemorySessionStore, callTool, echoTool, eventsOfType, hang, say, servicePlugin, testProfile } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '../src/index.ts';
import { planChild } from '../src/session/agent-tree.ts';

let kernel: Kernel | undefined;
afterEach(async () => {
  await kernel?.dispose();
  kernel = undefined;
});

const ROOT = '/w';

/** Paths resolve inside ROOT only, like workspace-local; nothing touches the disk. */
const fakeWorkspace = servicePlugin('workspace', {
  contract: 'workspace@1',
  open: async (cwd): Promise<Workspace> => ({
    root: cwd,
    fs: {
      resolve: async (path) => {
        const target = path === '.' ? cwd : path.startsWith('/') ? path : `${cwd}/${path}`;
        if (!target.startsWith(ROOT)) throw new HarnessError('workspace_escape', `path "${path}" resolves outside the workspace`);
        return target;
      },
      readText: async () => '',
      writeText: async () => undefined,
      glob: async () => [],
    },
    shell: { exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) },
  }),
});

const boot = async (model: FakeModel) => {
  const store = new MemorySessionStore();
  const { plugins } = testProfile({ model, tools: [echoTool], store });
  kernel = await createKernel({ plugins: [...plugins.filter((entry) => entry.plugin.name !== 'test-workspace'), fakeWorkspace, { plugin: multiagentDefault }] });
  return { kernel, store };
};

const children = async (store: MemorySessionStore, parent: SessionId): Promise<SessionId[]> =>
  (await store.list()).filter((id) => id !== parent && store.events(id).some((event) => event.type === 'session/created' && event.parent !== undefined));

describe('multiagent@1', () => {
  it('runs a delegated task as a child session and returns its answer as the tool result', async () => {
    const model = new FakeModel([callTool('subagent', { task: 'count files', tools: ['echo'] }, 'c1'), say('42 files'), say('the child said 42')]);
    const { kernel: k, store } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    await parent.submit('delegate it', 'test');
    await parent.whenIdle();
    expect(eventsOfType(parent.log.events, 'tool/result')[0]?.result).toMatchObject({ status: 'ok', output: { agent: 'agent-1', answer: '42 files', open: true } });
    expect((eventsOfType(parent.log.events, 'tool/result')[0]?.result as { output?: { cleanup?: string } }).output?.cleanup).toContain('agent_close');
    const [childId] = await children(store, parent.id);
    expect(childId).toBeDefined();
    const created = store.events(childId as SessionId).find((event) => event.type === 'session/created');
    expect(created).toMatchObject({ profile: 'subagent', cwd: ROOT, parent: { sessionId: parent.id, callId: 'c1' }, name: 'agent-1', depth: 1, tools: ['echo'] });
    // The child saw only its own task and only the tools it was given.
    expect(model.requests[1]?.messages).toEqual([{ role: 'user', content: 'count files' }]);
    expect(model.requests[1]?.tools.map((tool) => tool.name)).toEqual(['echo']);
    expect(model.requests[0]?.tools.map((tool) => tool.name).sort()).toEqual(['agent_close', 'agent_list', 'agent_send', 'background_task_kill', 'background_task_output', 'background_tasks', 'channel_close', 'channel_list', 'channel_open', 'channel_post', 'channel_read', 'echo', 'subagent', 'task_add', 'task_list', 'task_update', 'team']);
  });

  it('refuses tools the parent cannot use and directories outside the parent', async () => {
    const model = new FakeModel([
      callTool('subagent', { task: 't', tools: ['shell'] }, 'c1'),
      callTool('subagent', { task: 't', cwd: '/etc' }, 'c2'),
      say('done'),
    ]);
    const { kernel: k, store } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    await parent.submit('go', 'test');
    await parent.whenIdle();
    const results = eventsOfType(parent.log.events, 'tool/result').map((event) => event.result);
    expect(results[0]).toMatchObject({ status: 'error', message: expect.stringContaining('cannot use tools that neither its parent nor its profile has: shell') });
    expect(results[1]).toMatchObject({ status: 'error', message: expect.stringContaining('outside the workspace') });
    expect(await children(store, parent.id)).toEqual([]);
  });

  it('caps nesting depth', async () => {
    const deep = { depth: MAX_AGENT_DEPTH, toolNames: () => ['echo'], resolvePath: async (path: string) => path } as never;
    await expect(planChild(deep, { task: 't' }, new Set())).rejects.toThrow(`at most ${MAX_AGENT_DEPTH} levels`);
    const shallow = { depth: 0, toolNames: () => ['echo', 'agent'], resolvePath: async () => ROOT } as never;
    await expect(planChild(shallow, { task: 't' }, new Set(['agent-1']))).resolves.toEqual({ task: 't', name: 'agent-2', tools: ['echo', 'agent'], cwd: ROOT, depth: 1, kind: 'subagent', composition: null });
    await expect(planChild(shallow, { task: 't', name: 'agent-1' }, new Set(['agent-1']))).rejects.toThrow(/already used in this team/);
  });

  it('passes agent-launch tools to a default child so nested agents are supported', async () => {
    const model = new FakeModel([
      callTool('subagent', { task: 'child' }, 'c1'),
      say('child done'),
      say('parent done'),
    ]);
    const { kernel: k, store } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    await parent.submit('go', 'test');
    await parent.whenIdle();

    const [childId] = await children(store, parent.id);
    const created = store.events(childId as SessionId).find((event) => event.type === 'session/created');
    expect(created?.tools).toContain('subagent');
    expect(model.requests[1]?.tools.map((tool) => tool.name)).toContain('subagent');
  });

  it('withholds launch tools from the deepest allowed tier while keeping them above it', async () => {
    const launcherTools = () => ['echo', 'subagent', 'start_agent'];
    const leafParent = {
      depth: MAX_AGENT_DEPTH - 1,
      toolNames: launcherTools,
      resolvePath: async (path: string) => path,
    } as never;
    await expect(planChild(leafParent, { task: 't', tools: launcherTools() }, new Set())).resolves.toMatchObject({
      depth: MAX_AGENT_DEPTH,
      tools: ['echo'],
    });

    const middleParent = { depth: 1, toolNames: launcherTools, resolvePath: async (path: string) => path } as never;
    await expect(planChild(middleParent, { task: 't' }, new Set())).resolves.toMatchObject({
      depth: 2,
      tools: launcherTools(),
    });
  });

  it('hides launch tools from a depth-cap session in a real nested chain', async () => {
    const model = new FakeModel([
      callTool('subagent', { task: 'one', name: 'one' }, 'c1'),
      callTool('subagent', { task: 'two', name: 'two' }, 'c2'),
      callTool('subagent', { task: 'three', name: 'three' }, 'c3'),
      say('leaf done'),
      say('two done'),
      say('one done'),
      say('parent done'),
    ]);
    const { kernel: k, store } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    await parent.submit('go', 'test');
    await parent.whenIdle();

    const requestTools = (index: number) => model.requests[index]?.tools.map((tool) => tool.name) ?? [];
    expect(requestTools(1)).toContain('subagent');
    expect(requestTools(2)).toContain('subagent');
    expect(requestTools(3)).not.toContain('subagent');
    expect(requestTools(3)).not.toContain('start_agent');
    expect(requestTools(3)).toContain('echo');

    const created = (await store.list())
      .flatMap((id) => store.events(id))
      .find((event) => event.type === 'session/created' && event.depth === MAX_AGENT_DEPTH);
    expect(created?.type).toBe('session/created');
    if (created?.type === 'session/created') {
      expect(created.tools).not.toContain('subagent');
      expect(created.tools).not.toContain('start_agent');
    }
  });

  it('gives the child its parent approval override, which the child cannot loosen', async () => {
    const model = new FakeModel([callTool('subagent', { task: 't' }, 'c1'), say('child'), say('parent')]);
    const { kernel: k, store } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    await parent.setApprovalPolicy({ allowTools: [], denyTools: ['echo'] }, 'user');
    await parent.submit('go', 'test');
    await parent.whenIdle();
    const [childId] = await children(store, parent.id);
    const child = k.sessions.get(childId as SessionId);
    expect(child?.approvalPolicy()).toEqual({ allowTools: [], denyTools: ['echo'] });
    await expect(child?.setApprovalPolicy(null, 'user')).rejects.toThrow(/follows its parent/);
  });

  it('interrupts the child when the parent turn is interrupted', async () => {
    const model = new FakeModel([callTool('subagent', { task: 't' }, 'c1'), hang()]);
    const { kernel: k, store } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    const hanging = model.hanging();
    await parent.submit('go', 'test');
    await hanging;
    parent.interrupt();
    await parent.whenIdle();
    const [childId] = await children(store, parent.id);
    const child = k.sessions.get(childId as SessionId);
    await child?.whenIdle();
    expect(eventsOfType(child?.log.events ?? [], 'turn/completed')[0]?.outcome).toEqual({ status: 'interrupted', reason: 'user' });
    expect(eventsOfType(parent.log.events, 'turn/completed')[0]?.outcome).toEqual({ status: 'interrupted', reason: 'user' });
  });

  it('keeps a subagent open after its answer so the parent can send more work, then close it', async () => {
    const model = new FakeModel([
      callTool('subagent', { task: 'first', name: 'helper', tools: ['echo'] }, 'c1'),
      say('first answer'),
      callTool('agent_send', { name: 'helper', task: 'second' }, 'c2'),
      say('second answer'),
      callTool('agent_list', {}, 'c3'),
      callTool('agent_close', { name: 'helper', reason: 'done' }, 'c4'),
      callTool('agent_send', { name: 'helper', task: 'third' }, 'c5'),
      say('parent done'),
    ]);
    const { kernel: k, store } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    await parent.submit('go', 'test');
    await parent.whenIdle();
    const results = eventsOfType(parent.log.events, 'tool/result').map((event) => event.result);
    expect(results[0]).toMatchObject({ status: 'ok', output: { agent: 'helper', answer: 'first answer', open: true } });
    expect(results[1]).toEqual({ status: 'ok', output: { agent: 'helper', answer: 'second answer' } });
    expect(results[2]).toEqual({ status: 'ok', output: [{ name: 'helper', kind: 'subagent', state: 'idle' }] });
    expect(results[3]).toEqual({ status: 'ok', output: 'closed helper' });
    expect(results[4]).toMatchObject({ status: 'error', message: expect.stringContaining('you have no open agent "helper"') });
    const [childId] = await children(store, parent.id);
    // The second task saw the first: one child session, two user turns.
    expect(model.requests[3]?.messages.filter((message) => message.role === 'user').map((message) => message.content)).toEqual(['first', 'second']);
    expect(store.events(childId as SessionId).at(-1)).toMatchObject({ type: 'session/closed', by: 'parent', reason: 'done' });
    expect(k.sessions.get(childId as SessionId)).toBeUndefined();
  });

  it('announces a closing agent while it is still under its parent, so observers can deliver the close', async () => {
    const model = new FakeModel([
      callTool('subagent', { task: 'first', name: 'helper', tools: ['echo'] }, 'c1'),
      say('answer'),
      callTool('agent_close', { name: 'helper', reason: 'done' }, 'c2'),
      say('parent done'),
    ]);
    const { kernel: k } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    const tree = k.sessions.tree;
    // The check the daemon's relay makes when a change arrives: does this agent belong to an attached session?
    const underWhileClosing: boolean[] = [];
    let closedId: SessionId | undefined;
    const stop = tree.onChange((change) => {
      if (change.type !== 'closed') return;
      closedId = change.ref.sessionId;
      underWhileClosing.push(tree.isUnder(change.ref.sessionId, parent.id));
    });
    await parent.submit('go', 'test');
    await parent.whenIdle();
    stop();
    expect(underWhileClosing).toEqual([true]);
    expect(tree.descendants(parent.id)).toEqual([]);
    expect(tree.session(closedId as SessionId)).toBeUndefined();
  });

  it('closes nested subagents with their parent subagent, and all of them when the daemon stops', async () => {
    const model = new FakeModel([
      callTool('subagent', { task: 'outer', name: 'outer' }, 'c1'),
      callTool('subagent', { task: 'inner', name: 'inner' }, 'c2'),
      say('inner done'),
      say('outer done'),
      callTool('agent_close', { name: 'outer' }, 'c3'),
      say('parent done'),
    ]);
    const { kernel: k, store } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    await parent.submit('go', 'test');
    await parent.whenIdle();
    const closed = (await store.list()).filter((id) => store.events(id).some((event) => event.type === 'session/closed'));
    expect(closed).toHaveLength(2);
    expect(k.sessions.tree.descendants(parent.id)).toEqual([]);
  });

  it('rejects a second task while a subagent is still working', async () => {
    const model = new FakeModel([callTool('subagent', { task: 't', name: 'slow' }, 'c1'), hang()]);
    const { kernel: k } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    const hanging = model.hanging();
    await parent.submit('go', 'test');
    await hanging;
    const [ref] = k.sessions.tree.descendants(parent.id);
    const handle = k.sessions.tree.handle(parent, 'c9' as never, new AbortController().signal);
    await expect(handle.get(ref?.name ?? '').send('again')).rejects.toThrow(/still working on your previous task/);
    parent.interrupt();
    await parent.whenIdle();
  });

  it('rejects an operator message to an agent that is not an open descendant', async () => {
    const model = new FakeModel([say('ok')]);
    const { kernel: k } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    const principal = { id: 'tui', grants: new Set(['session.command']) } as never;
    await expect(k.bus.submitToAgent(principal, parent.id, 'missing-agent' as SessionId, 'hi')).rejects.toThrow(/not an open descendant/);
  });
});
