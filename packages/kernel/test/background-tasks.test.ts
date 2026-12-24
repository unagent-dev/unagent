import type { ModelRequest, SessionEvent, SessionId, ToolDefinition, ToolResult, Workspace } from '@unagent/contracts';
import { multiagentDefault } from '@unagent/plugin-multiagent-default';
import { FakeModel, MemorySessionStore, blockingTool, callTool, eventsOfType, fail, hang, say, servicePlugin, testProfile, type FakeReply } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type AgentCatalog, type Kernel } from '../src/index.ts';
import { BackgroundTaskRegistry } from '../src/session/background-tasks.ts';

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
        if (!target.startsWith(ROOT)) throw new Error(`workspace escape: ${path}`);
        return target;
      },
      readText: async () => '',
      writeText: async () => undefined,
      glob: async () => [],
    },
    shell: { exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) },
  }),
});

const boot = async (model: FakeModel, tools: ToolDefinition[] = []) => {
  const store = new MemorySessionStore();
  const { plugins } = testProfile({ model, tools, store });
  kernel = await createKernel({ plugins: [...plugins.filter((entry) => entry.plugin.name !== 'test-workspace'), fakeWorkspace, { plugin: multiagentDefault }] });
  return { kernel, store };
};

const waitFor = async (predicate: () => boolean, timeoutMs = 4_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!predicate()) throw new Error('timed out waiting for condition');
};

const notifications = (events: readonly SessionEvent[]) =>
  eventsOfType(events, 'input/accepted').filter((event) => event.intent === 'notification');

const lastUserText = (request: ModelRequest): string => {
  const users = request.messages.filter((message) => message.role === 'user');
  const last = users.at(-1);
  return typeof last?.content === 'string' ? last.content : '';
};

/**
 * A model whose replies are routed by request content, so concurrent parent/child
 * requests never consume a scripted answer meant for the other. Extra router
 * copies are shifted one per request; the first reply is the launch tool call.
 */
const routedModel = (first: FakeReply, route: (request: ModelRequest) => FakeReply): FakeModel => {
  const router = (request: ModelRequest): FakeReply => route(request);
  return new FakeModel([first, ...Array.from({ length: 16 }, () => router)]);
};

const toolResults = (events: readonly SessionEvent[]): ToolResult[] =>
  eventsOfType(events, 'tool/result').map((event) => event.result);

const toolResultByCall = (events: readonly SessionEvent[]): Map<string, ToolResult> => {
  const map = new Map<string, ToolResult>();
  for (const event of eventsOfType(events, 'tool/result')) map.set(event.callId, event.result);
  return map;
};

describe('background agents', () => {
  it('returns a running receipt immediately, keeps the parent turn unblocked, and serves output/list', async () => {
    const model = routedModel(
      callTool('subagent', { task: 'slow work', name: 'slow', background: true }, 'c1'),
      (request) => {
        const text = lastUserText(request);
        if (text === 'slow work') return hang();
        return say('parent finished early');
      },
    );
    const { kernel: k } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    const hanging = model.hanging();
    await parent.submit('go', 'test');
    await hanging;

    await waitFor(() =>
      toolResults(parent.log.events).some((result) => result.status === 'ok' && (result.output as { status?: string })?.status === 'running'),
    );
    // The parent's own turn completes while the child is still hanging.
    await parent.whenIdle();
    const receiptResult = toolResults(parent.log.events).find(
      (result): result is Extract<ToolResult, { status: 'ok' }> =>
        result.status === 'ok' && typeof (result.output as { taskId?: unknown } | null)?.taskId === 'string',
    );
    expect(receiptResult).toBeDefined();
    expect(receiptResult?.output).toMatchObject({ status: 'running', taskId: 'bg-1', agent: 'slow', name: 'slow' });

    const records = k.sessions.tree.backgroundTasks.listFor(parent.id);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ id: 'bg-1', agentName: 'slow', status: 'running' });

    // The detached child is still in the shared agent tree, marked for the TUI badge.
    const refs = k.sessions.tree.descendants(parent.id);
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ name: 'slow', background: true });

    const handle = k.sessions.tree.handle(parent, 'c9' as never, new AbortController().signal);
    expect(handle.backgroundTasks()).toEqual([
      expect.objectContaining({ id: 'bg-1', name: 'slow', status: 'running', hasResult: false }),
    ]);
    expect(handle.backgroundTaskOutput('bg-1')).toMatchObject({ id: 'bg-1', status: 'running' });
  });

  it('kills a running task: interrupts the child turn, marks killed and notifies the parent', async () => {
    const model = routedModel(
      callTool('subagent', { task: 'slow work', name: 'slow', background: true }, 'c1'),
      (request) => {
        const text = lastUserText(request);
        if (text === 'slow work') return hang();
        return say('parent done');
      },
    );
    const { kernel: k } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    const hanging = model.hanging();
    await parent.submit('go', 'test');
    await hanging;
    await waitFor(() => k.sessions.tree.backgroundTasks.listFor(parent.id)[0]?.status === 'running');

    const record = k.sessions.tree.backgroundTasks.listFor(parent.id)[0];
    expect(record).toBeDefined();
    const child = k.sessions.tree.session(record!.childSessionId);
    expect(child).toBeDefined();
    const handle = k.sessions.tree.handle(parent, 'c9' as never, new AbortController().signal);
    const killed = await handle.killBackgroundTask('bg-1');
    expect(killed).toMatchObject({ id: 'bg-1', status: 'killed' });

    await child?.whenIdle();
    const outcome = eventsOfType(child?.log.events ?? [], 'turn/completed')[0]?.outcome;
    expect(outcome?.status).toBe('interrupted');
    await waitFor(() => notifications(parent.log.events).length > 0);
    expect(notifications(parent.log.events)).toMatchObject([{ notification: { taskId: 'bg-1', agentName: 'slow', status: 'killed' } }]);

    // Unknown ids are a typed tool error at the handle boundary.
    expect(() => handle.backgroundTaskOutput('bg-404')).toThrow(/unknown background task "bg-404"/);
    await expect(handle.killBackgroundTask('bg-404')).rejects.toThrow(/unknown background task "bg-404"/);
  });

  it('wakes an idle parent with a completed task notification and stores the answer', async () => {
    const childGate = blockingTool('child_gate');
    const model = routedModel(
      callTool('subagent', { task: 'background work', name: 'bg', background: true }, 'c1'),
      (request) => {
        const text = lastUserText(request);
        if (text === 'background work') return request.messages.some((m) => m.role === 'tool')
          ? say('BG_ANSWER_42') : callTool('child_gate', {}, 'c-child');
        return say('PARENT_FINAL');
      },
    );
    const { kernel: k } = await boot(model, [childGate]);
    const parent = await k.sessions.create({ cwd: ROOT });
    await parent.submit('go', 'test');
    await childGate.started;
    await parent.whenIdle();
    childGate.release();
    await waitFor(() => notifications(parent.log.events).length > 0);
    expect(notifications(parent.log.events)).toMatchObject([{
      source: 'peer', text: 'BG_ANSWER_42', notification: { taskId: 'bg-1', agentName: 'bg', status: 'completed' },
    }]);
    await waitFor(() => k.sessions.tree.backgroundTasks.listFor(parent.id)[0]?.status === 'completed');

    const handle = k.sessions.tree.handle(parent, 'c9' as never, new AbortController().signal);
    expect(handle.backgroundTaskOutput('bg-1')).toMatchObject({ id: 'bg-1', status: 'completed', answer: 'BG_ANSWER_42' });

    // The parent's next turn actually saw the completion text in its model request.
    await waitFor(() =>
      model.requests.some((request) => request.messages.some((message) => typeof message.content === 'string' && message.content.includes('BG_ANSWER_42'))),
    );
    await parent.whenIdle();
    const peerTurns = eventsOfType(parent.log.events, 'turn/completed');
    expect(peerTurns).toHaveLength(2);
  });

  it('reconciles running tasks from durable lifecycle events after a daemon restart', async () => {
    const store = new MemorySessionStore();
    const model = routedModel(
      callTool('subagent', { task: 'slow work', name: 'restart', background: true }, 'c1'),
      (request) => (lastUserText(request) === 'slow work' ? hang() : say('parent done')),
    );
    const { plugins } = testProfile({ model, tools: [], store });
    kernel = await createKernel({ plugins: [...plugins.filter((entry) => entry.plugin.name !== 'test-workspace'), fakeWorkspace, { plugin: multiagentDefault }] });
    const parent = await kernel.sessions.create({ cwd: ROOT });
    await parent.submit('go', 'test');
    await waitFor(() => kernel!.sessions.tree.backgroundTasks.listFor(parent.id)[0]?.status === 'running');

    const restartModel = new FakeModel([say('after restart')]);
    const restartProfile = testProfile({ model: restartModel, tools: [], store });
    const restartKernel = await createKernel({
      plugins: [...restartProfile.plugins.filter((entry) => entry.plugin.name !== 'test-workspace'), fakeWorkspace, { plugin: multiagentDefault }],
    });
    const resumed = await restartKernel.sessions.resume(parent.id);
    await waitFor(() => restartKernel.sessions.tree.backgroundTasks.listFor(parent.id)[0]?.status === 'failed');
    expect(store.events(parent.id).some((event) => event.type === 'background/task' && event.status === 'failed' && event.error?.includes('daemon restarted'))).toBe(true);
    await resumed.session.whenIdle();
    expect(restartModel.requests.some((request) => request.messages.some((message) => typeof message.content === 'string' && message.content.includes('daemon restarted')))).toBe(true);
    await restartKernel.dispose();
  });

  it('safely discards completion when the parent session is closed and cleans up the child', async () => {
    const model = routedModel(
      callTool('subagent', { task: 'slow work', name: 'orphan', background: true }, 'c1'),
      (request) => (lastUserText(request) === 'slow work' ? hang() : say('parent')),
    );
    const { kernel: k } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    const hanging = model.hanging();
    await parent.submit('go', 'test');
    await hanging;
    await waitFor(() => k.sessions.tree.backgroundTasks.listFor(parent.id)[0]?.status === 'running');
    const record = k.sessions.tree.backgroundTasks.listFor(parent.id)[0];
    expect(record).toBeDefined();
    const childId = record!.childSessionId;
    const taskId = record!.id;

    await k.sessions.close(parent.id, 'user', 'closing test');
    await waitFor(() => k.sessions.get(childId) === undefined);
    // The detached run is settled by the close path; it never tries to open a turn on the dead parent.
    await waitFor(() => {
      const status = k.sessions.tree.backgroundTasks.get(taskId)?.status;
      return status === 'failed' || status === 'killed';
    });
    expect(notifications(parent.log.events)).toHaveLength(0);
  });

  it('starts a composed catalog agent in the background and delivers its answer', async () => {
    const cheap = new FakeModel([say('CAT_ANSWER')]);
    const catalog: AgentCatalog = {
      models: [{ name: 'cheap', description: 'Cheap model.', plugin: servicePlugin('model', cheap, 'cheap-model') }],
      capabilities: [],
      presets: [{ name: 'reader', description: 'Reads.', model: 'cheap', add: [], prompt: 'You only read.', trusted: true }],
    };
    const parentModel = routedModel(
      callTool('start_agent', { task: 'catalog work', name: 'cat', profile: { preset: 'reader' }, background: true }, 'c1'),
      () => say('PARENT_FINAL'),
    );
    const store = new MemorySessionStore();
    const { plugins } = testProfile({ model: parentModel, store });
    kernel = await createKernel({
      plugins: [...plugins.filter((entry) => entry.plugin.name !== 'test-workspace'), fakeWorkspace, { plugin: multiagentDefault }],
      subagents: catalog,
    });
    const parent = await kernel.sessions.create({ cwd: ROOT });
    await parent.submit('go', 'test');

    await waitFor(() => notifications(parent.log.events).length > 0);
    expect(notifications(parent.log.events)).toMatchObject([{ text: 'CAT_ANSWER', notification: { agentName: 'cat', status: 'completed' } }]);
    const record = kernel.sessions.tree.backgroundTasks.listFor(parent.id)[0];
    expect(record).toMatchObject({ agentName: 'cat', status: 'completed' });
    expect(kernel.sessions.tree.descendants(parent.id).find((ref) => ref.name === 'cat')?.kind).toBe('agent');
    await parent.whenIdle();
  });

  it('delivers a failed result and records the error', async () => {
    const model = routedModel(
      callTool('subagent', { task: 'failing work', name: 'boom', background: true }, 'c1'),
      (request) => {
        const text = lastUserText(request);
        if (text === 'failing work') return fail('model blew up');
        return say('PARENT_FINAL');
      },
    );
    const { kernel: k } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    await parent.submit('go', 'test');

    await waitFor(() => k.sessions.tree.backgroundTasks.listFor(parent.id)[0]?.status === 'failed');
    const handle = k.sessions.tree.handle(parent, 'c9' as never, new AbortController().signal);
    expect(handle.backgroundTaskOutput('bg-1')).toMatchObject({ status: 'failed', error: expect.stringContaining('model blew up') });
    await waitFor(() => notifications(parent.log.events).length > 0);
    expect(notifications(parent.log.events)).toMatchObject([{ text: expect.stringContaining('model blew up'), notification: { status: 'failed' } }]);
    await parent.whenIdle();
  });

  it('drives list/output/kill and the unknown_task error through the registered tools', async () => {
    let parentStep = 0;
    const steps = [
      callTool('background_tasks', {}, 'c2'),
      callTool('background_task_output', { id: 'bg-1' }, 'c3'),
      callTool('background_task_output', { id: 'bg-missing' }, 'c4'),
      callTool('background_task_kill', { id: 'bg-1' }, 'c5'),
      say('all background tools done'),
    ];
    const model = routedModel(
      callTool('subagent', { task: 'tool work', name: 'toolbg', background: true }, 'c1'),
      (request) => {
        const text = lastUserText(request);
        if (text === 'tool work') return hang();
        return steps[Math.min(parentStep++, steps.length - 1)] ?? say('done');
      },
    );
    const { kernel: k } = await boot(model);
    const parent = await k.sessions.create({ cwd: ROOT });
    const hanging = model.hanging();
    await parent.submit('go', 'test');
    await hanging;
    await parent.whenIdle();

    const byCall = toolResultByCall(parent.log.events);
    expect(byCall.get('c2')).toMatchObject({ status: 'ok', output: [expect.objectContaining({ id: 'bg-1', status: 'running' })] });
    expect(byCall.get('c3')).toMatchObject({ status: 'ok', output: expect.objectContaining({ id: 'bg-1', status: 'running' }) });
    expect(byCall.get('c4')).toMatchObject({ status: 'error', code: 'unknown_task' });
    expect(byCall.get('c5')).toMatchObject({ status: 'ok', output: { id: 'bg-1', status: 'killed' } });
    expect(k.sessions.tree.backgroundTasks.listFor(parent.id)[0]?.status).toBe('killed');
  });

  it('enforces the per-session running cap in the registry', () => {
    const registry = new BackgroundTaskRegistry(() => 1_000);
    const parent = 'p1' as SessionId;
    const slots = Array.from({ length: 8 }, () => registry.reserve(parent));
    const controller = new AbortController();
    for (let i = 0; i < 8; i += 1) {
      registry.begin(parent, `c${i}` as SessionId, `a${i}`, controller);
      slots[i]?.release();
    }
    expect(() => registry.reserve(parent)).toThrow(/at most 8 background tasks/);
    // Finished tasks free the running slot.
    registry.finish('bg-1', 'completed', { result: 'done' });
    expect(() => registry.reserve(parent)).not.toThrow();
  });
});
