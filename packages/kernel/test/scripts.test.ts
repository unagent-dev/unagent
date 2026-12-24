import { existsSync } from 'node:fs';
import type { ApprovalRequest, SessionEvent, ToolDefinition } from '@unagent/contracts';
import { multiagentDefault } from '@unagent/plugin-multiagent-default';
import { createNodeRunner } from '@unagent/plugin-plugin-runner-node';
import { FakeModel, callTool, echoTool, eventsOfType, say, servicePlugin, testProfile, MemorySessionStore } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '../src/index.ts';

const sandboxed = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
const kernels: Kernel[] = [];
afterEach(async () => {
  for (const kernel of kernels.splice(0)) await kernel.dispose();
});

const written: string[] = [];
const writeTool: ToolDefinition = {
  name: 'note', description: 'Writes a note.', input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, annotations: {},
  execute: async (input) => {
    written.push((input as { text: string }).text);
    return { status: 'ok', output: 'noted' };
  },
};

const boot = async (model: FakeModel, options: { deny?: (request: ApprovalRequest) => boolean; maxScriptCalls?: number; store?: MemorySessionStore; agents?: boolean; hintEvery?: number } = {}) => {
  const asked: ApprovalRequest[] = [];
  const { plugins, store } = testProfile({ model, tools: [echoTool, writeTool], ...(options.store === undefined ? {} : { store: options.store }), approver: async (request) => {
    asked.push(request);
    return { decision: options.deny?.(request) === true ? 'deny' : 'allow', scope: 'once', by: 'test' };
  } });
  const runner = servicePlugin('pluginRunner', createNodeRunner({ memoryMb: 64, startTimeoutMs: 5_000, callTimeoutMs: 5_000 }));
  const workspace = servicePlugin('workspace', { contract: 'workspace@1', open: async (cwd: string) => ({
    root: cwd, fs: { resolve: async () => cwd, readText: async () => '', writeText: async () => undefined, glob: async () => [] },
    shell: { exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) },
  }) });
  const extra = options.agents === true ? [workspace, { plugin: multiagentDefault }] : [];
  const base = options.agents === true ? plugins.filter((entry) => entry.plugin.name !== 'test-workspace') : plugins;
  const kernel = await createKernel({ plugins: [...base, ...extra, runner], session: { ...(options.maxScriptCalls === undefined ? {} : { maxScriptCalls: options.maxScriptCalls }), scriptHintEvery: options.hintEvery ?? 0 } });
  kernels.push(kernel);
  return { kernel, asked, store: store as MemorySessionStore };
};

const run = async (kernel: Kernel, workflow = false) => {
  const session = await kernel.sessions.create({ cwd: '/w' });
  await session.submit('go', 'test', workflow ? 'workflow' : undefined);
  await session.whenIdle();
  return session;
};

const script = (source: string, tools: string[]) => callTool('run_script', { purpose: 'test', tools, source }, 's1');
const resultOf = (events: readonly SessionEvent[], callId: string) => eventsOfType(events, 'tool/result').find((event) => event.callId === callId)?.result;

describe.skipIf(!sandboxed)('run_script', () => {
  it('runs calls in parallel, returns only its value to the model, and logs each call with its parent', async () => {
    const model = new FakeModel([
      script(`export default async ({ call }) => {
        const results = await Promise.all(['a', 'b', 'c'].map((text) => call('echo', { text })));
        return results.map((r) => r.output.text).join('');
      };`, ['echo']),
      say('done'),
    ]);
    const { kernel, asked } = await boot(model);
    const session = await run(kernel);
    expect(resultOf(session.log.events, 's1')).toEqual({ status: 'ok', output: { result: 'abc', note: expect.stringContaining('3 tool calls ran inside this script') } });
    const children = eventsOfType(session.log.events, 'tool/requested').filter((event) => event.parent === 's1');
    expect(children.map((event) => (event.args as { text: string }).text)).toEqual(['a', 'b', 'c']);
    // Child results are written in issue order, before the script's own result.
    const results = eventsOfType(session.log.events, 'tool/result').map((event) => event.callId);
    expect(results).toEqual([...children.map((event) => event.callId), 's1']);
    // The script asked once (high risk, with its source); the read-only echo calls did not ask.
    expect(asked.map((request) => `${request.toolName} ${request.risk}`)).toEqual(['run_script high']);
    expect(asked[0]?.args).toMatchObject({ source: expect.stringContaining("call('echo'") });
    // Outside workflow mode the model only has the tool; the prompt does not push it.
    expect(model.requests[0]?.system ?? '').not.toContain('Workflow mode');
    // The model saw the script's result, not the three echo results.
    const history = model.requests[1]?.messages ?? [];
    expect(history.filter((message) => message.role === 'tool')).toEqual([{ role: 'tool', callId: 's1', content: expect.stringContaining('"result":"abc"') }]);
  });

  it('asks per call for tools that change things, and refuses undeclared tools and nesting', async () => {
    written.length = 0;
    const model = new FakeModel([
      script(`export default async ({ call }) => [
        (await call('note', { text: 'one' })).status,
        (await call('note', { text: 'two' })).status,
        (await call('shell', { command: 'ls' })).message,
        (await call('run_script', { purpose: 'x', tools: ['echo'], source: 'export default async () => 1' })).message,
      ];`, ['note', 'run_script']),
      say('done'),
    ]);
    const { kernel, asked } = await boot(model, { deny: (request) => (request.args as { text?: string }).text === 'two' });
    const session = await run(kernel);
    const output = (resultOf(session.log.events, 's1') as unknown as { output: { result: string[] } }).output.result;
    expect(output[0]).toBe('ok');
    expect(output[1]).toBe('error');
    expect(output[2]).toContain('not in the script\'s declared tools');
    expect(output[3]).toContain('cannot start another script');
    expect(written).toEqual(['one']);
    expect(asked.map((request) => request.toolName)).toEqual(['run_script', 'note', 'note']);
  });

  it('runs nothing when the script is denied', async () => {
    const model = new FakeModel([script(`export default async ({ call }) => call('note', { text: 'x' })`, ['note']), say('ok')]);
    written.length = 0;
    const { kernel } = await boot(model, { deny: (request) => request.toolName === 'run_script' });
    const session = await run(kernel);
    expect(resultOf(session.log.events, 's1')).toMatchObject({ status: 'error', code: 'denied' });
    expect(written).toEqual([]);
  });

  it('reports a script error and enforces max_script_calls when set', async () => {
    const model = new FakeModel([
      script(`export default async ({ call }) => { for (let i = 0; i < 5; i += 1) { const r = await call('echo', { text: String(i) }); if (r.status === 'error') return r.message; } return 'all'; }`, ['echo']),
      callTool('run_script', { purpose: 'boom', tools: ['echo'], source: 'export default async () => { throw new Error("boom"); }' }, 's2'),
      say('done'),
    ]);
    const { kernel } = await boot(model, { maxScriptCalls: 2 });
    const session = await run(kernel);
    expect(resultOf(session.log.events, 's1')).toMatchObject({ status: 'ok', output: { result: expect.stringContaining('limit of 2 calls') } });
    expect(resultOf(session.log.events, 's2')).toMatchObject({ status: 'error', message: expect.stringContaining('boom') });
  });

  it('closes a script and its open calls as interrupted after a crash, without running it again', async () => {
    const store = new MemorySessionStore();
    const model = new FakeModel([script(`export default async ({ call }) => { await call('echo', { text: 'a' }); return new Promise(() => {}); }`, ['echo'])]);
    const first = await boot(model, { store });
    const session = await first.kernel.sessions.create({ cwd: '/w' });
    await session.submit('go', 'test');
    while (!session.log.events.some((event) => event.type === 'tool/result' && event.callId !== 's1')) await new Promise((r) => setTimeout(r, 20));
    const crashed = store.crashedCopy('power');
    const second = await boot(new FakeModel([]), { store: crashed });
    const { session: resumed } = await second.kernel.sessions.resume(session.id);
    expect(resultOf(resumed.log.events, 's1')).toMatchObject({ status: 'error', code: 'interrupted' });
    const requested = eventsOfType(resumed.log.events, 'tool/requested').length;
    const results = eventsOfType(resumed.log.events, 'tool/result').length;
    expect(results).toBe(requested);
  });

  it('fans work out to subagents in parallel; only the combined answer reaches the model', async () => {
    const model = new FakeModel([
      script(`export default async ({ call }) => {
        const parts = await Promise.all(['north', 'south'].map((name) => call('subagent', { task: 'count ' + name, name, tools: [], background: false })));
        return parts.map((part) => part.output.answer).join(' + ');
      };`, ['subagent']),
      (request) => say(request.messages[0]?.role === 'user' && String(request.messages[0].content).includes('north') ? '3' : '4'),
      (request) => say(request.messages[0]?.role === 'user' && String(request.messages[0].content).includes('north') ? '3' : '4'),
      say('7 in total'),
    ]);
    const { kernel } = await boot(model, { agents: true });
    const session = await run(kernel);
    const output = (resultOf(session.log.events, 's1') as unknown as { output: { result: string } }).output.result;
    expect(output.split(' + ').sort()).toEqual(['3', '4']);
    expect(model.requests.at(-1)?.messages.filter((message) => message.role === 'tool')).toEqual([{ role: 'tool', callId: 's1', content: expect.stringContaining(output) }]);
  });

  it('hints at run_script after every Nth direct read-only call of a turn, and stops once a script ran', async () => {
    const calls = Array.from({ length: 5 }, (_, n) => callTool('echo', { text: String(n) }, `e${n}`));
    const model = new FakeModel([...calls, say('done')]);
    const { kernel } = await boot(model, { hintEvery: 2 });
    const session = await run(kernel, true);
    const hinted = eventsOfType(session.log.events, 'tool/result').filter((event) => JSON.stringify(event.result).includes('do the rest in one run_script')).map((event) => event.callId);
    expect(hinted).toEqual(['e1', 'e3']);
    // The hint is in the logged result, so the model reads exactly what a replay gives it.
    expect(model.requests[2]?.messages.at(-1)).toMatchObject({ role: 'tool', callId: 'e1', content: expect.stringContaining('2 direct tool calls') });
  });

  it('does not hint when the setting is 0 or workflow mode is off', async () => {
    const calls = () => [...Array.from({ length: 3 }, (_, n) => callTool('echo', { text: String(n) }, `e${n}`)), say('done')];
    const zero = await run((await boot(new FakeModel(calls()), { hintEvery: 0 })).kernel, true);
    expect(JSON.stringify(eventsOfType(zero.log.events, 'tool/result'))).not.toContain('run_script');
    const off = await run((await boot(new FakeModel(calls()), { hintEvery: 1 })).kernel, false);
    expect(JSON.stringify(eventsOfType(off.log.events, 'tool/result'))).not.toContain('run_script');
  });

  it('a workflow input adds the note to that turn only, and its agents get the mode with their task', async () => {
    const store = new MemorySessionStore();
    const model = new FakeModel([callTool('subagent', { task: 'look', name: 'scout', tools: ['echo'] }, 'c1'), say('seen'), say('done'), say('plain')]);
    const { kernel } = await boot(model, { agents: true, store });
    const session = await run(kernel, true);
    expect(model.requests[0]?.system).toContain('# Workflow mode');
    expect(eventsOfType(session.log.events, 'input/accepted')).toMatchObject([{ mode: 'workflow' }]);
    const childId = (await store.list()).find((id) => id !== session.id);
    expect(eventsOfType(store.events(childId as never), 'input/accepted')).toMatchObject([{ source: 'parent', mode: 'workflow' }]);
    expect(model.requests[1]?.system).toContain('# Workflow mode');
    // The next plain prompt is a normal turn again.
    await session.submit('again', 'test');
    await session.whenIdle();
    expect(model.requests[3]?.system ?? '').not.toContain('# Workflow mode');
  });

  it('gives a child started in workflow mode run_script even when its launcher listed only other tools', async () => {
    const store = new MemorySessionStore();
    const model = new FakeModel([callTool('subagent', { task: 'look', name: 'scout', tools: ['echo'] }, 'c1'), say('seen'), say('done')]);
    const { kernel } = await boot(model, { agents: true, store });
    const session = await run(kernel, true);
    const childId = (await store.list()).find((id) => id !== session.id);
    const created = store.events(childId as never).find((event) => event.type === 'session/created');
    expect(created).toMatchObject({ tools: ['echo', 'run_script'] });
    expect(model.requests[1]?.tools.map((tool) => tool.name)).toEqual(['echo', 'run_script']);
    expect(model.requests[1]?.system).toContain('# Workflow mode');
  });

  it('does not add run_script to a child outside workflow mode', async () => {
    const store = new MemorySessionStore();
    const model = new FakeModel([callTool('subagent', { task: 'look', name: 'scout', tools: ['echo'] }, 'c1'), say('seen'), say('done')]);
    const { kernel } = await boot(model, { agents: true, store });
    const session = await run(kernel, false);
    const childId = (await store.list()).find((id) => id !== session.id);
    expect(store.events(childId as never).find((event) => event.type === 'session/created')).toMatchObject({ tools: ['echo'] });
  });
});

describe('workflow note variants', () => {
  it('mentions start_agent only when a collaborator catalog exists', async () => {
    const { workflowNoteFor } = await import('../src/scripts/workflow.ts');
    const full = workflowNoteFor(true);
    const solo = workflowNoteFor(false);
    expect(full).toContain('start_agent for a collaborator from the catalog');
    expect(solo).not.toContain('start_agent for a collaborator from the catalog');
    expect(solo).toContain('subagent is a copy of you');
    // Both still teach parallel subagent orchestration.
    expect(full).toContain('Promise.all');
    expect(solo).toContain('Promise.all');
  });
});
