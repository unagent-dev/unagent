import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionEvent } from '@unagent/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { createSandbox, startDaemonProcess, type DaemonProcess, type Sandbox } from '../support/daemon-process.ts';
import { startMockModel, type MockModel, type MockReply, type MockRequest } from '../support/mock-model.ts';

// The path a user takes: settings.toml, the daemon process, its socket, the
// default plugins and an HTTP model endpoint. Only the model's answers are scripted.

let model: MockModel | undefined;
let sandbox: Sandbox | undefined;
let daemon: DaemonProcess | undefined;

afterEach(async () => {
  await daemon?.kill('SIGTERM');
  await model?.stop();
  await sandbox?.remove();
  daemon = undefined;
  model = undefined;
  sandbox = undefined;
});

interface Options {
  approval?: 'allow-all' | 'read-only';
  /** Omitted leaves the choice of protocol to the daemon. */
  plugin?: 'model-openai-compat';
  /** `[agent] defer_tools = false`, for flows that call deferred tools without searching first. */
  deferTools?: false;
}

interface Running {
  model: MockModel;
  sandbox: Sandbox;
  daemon: DaemonProcess;
}

const start = async (answer: (index: number, request: MockRequest) => MockReply, options: Options = {}): Promise<Running> => {
  model = await startMockModel(answer);
  sandbox = await createSandbox([
    '[models.mock]',
    ...(options.plugin === undefined ? [] : [`plugin = "${options.plugin}"`]),
    `base_url = "${model.baseUrl}"`,
    'model = "mock-model"',
    'api_key = "not-a-real-key"',
    '[selected_model]',
    'name = "mock"',
    '[approval]',
    `mode = "${options.approval ?? 'allow-all'}"`,
    // The default sends only a core set of tool schemas; a flow written against the full list opts out.
    ...(options.deferTools === false ? ['[agent]', 'defer_tools = false'] : []),
    '',
  ].join('\n'));
  daemon = await startDaemonProcess(sandbox);
  return { model, sandbox, daemon };
};

const compat = { plugin: 'model-openai-compat' } as const;

/**
 * Waits until the finished turn is in the session log. Clients hear about an
 * event before it is written, so a crash test must not rely on the notification.
 */
const turnOnDisk = async (home: string, sessionId: string): Promise<void> => {
  const log = join(home, 'sessions', sessionId, 'events.jsonl');
  await expect.poll(() => readFile(log, 'utf8'), { timeout: 10_000 }).toContain('"type":"turn/completed"');
};

const outcomeOf = (event: SessionEvent): unknown => (event.type === 'turn/completed' ? event.outcome : undefined);

const texts = (request: MockRequest | undefined, role: string): string[] =>
  (request?.messages ?? []).filter((message) => message.role === role).map((message) => JSON.stringify(message.content));

describe('daemon end to end', () => {
  it('runs a tool call against the workspace and returns its result to the model', async () => {
    const run = await start((index) => (index === 0
      ? { tool: 'write_file', args: { path: 'hello.txt', content: 'written by the agent' } }
      : { text: 'done' }), compat);
    const { client } = run.daemon;
    const { sessionId } = await client.client.call('session.create', { cwd: run.sandbox.workspace });
    await client.client.call('turn.submit', { sessionId, text: 'create hello.txt' });

    expect(outcomeOf(await client.waitFor('turn/completed'))).toEqual({ status: 'completed' });
    expect(await readFile(join(run.sandbox.workspace, 'hello.txt'), 'utf8')).toBe('written by the agent');
    // Deferred loading is the default: the core tools and tool_search are there, the rest is not.
    expect(run.model.requests[0]?.tools).toEqual(expect.arrayContaining(['read_file', 'edit_file', 'shell', 'tool_search']));
    expect(run.model.requests[0]?.tools).not.toContain('start_agent');
    expect(JSON.stringify(run.model.requests[0]?.messages[0])).toContain('Deferred tools: ');
    expect(texts(run.model.requests[1], 'tool').join()).toContain('wrote 20 bytes to hello.txt');
    expect(client.events.find((event) => event.type === 'model/usage')).toMatchObject({ usage: { input: 100, output: 5, cached: 40 } });
  });

  it('reads the omitted part of a long command output without running the command again', async () => {
    const script = "require('fs').appendFileSync('runs.txt', 'x'); for (let i = 0; i < 4000; i += 1) console.log('line ' + i + (i === 2000 ? ' NEEDLE' : ''))";
    const idIn = (request: MockRequest): number => Number(/read_output id (\d+)/.exec(JSON.stringify(request.messages))?.[1]);
    const run = await start((index, request) => {
      if (index === 0) return { tool: 'shell', args: { command: `"${process.execPath}" -e "${script}"` } };
      // read_output is deferred: the model loads it with tool_search before it can be called.
      if (index === 1) return { tool: 'tool_search', args: { query: 'read_output' } };
      return index === 2 ? { tool: 'read_output', args: { id: idIn(request), find: 'NEEDLE' } } : { text: 'done' };
    }, compat);
    const { client } = run.daemon;
    const { sessionId } = await client.client.call('session.create', { cwd: run.sandbox.workspace });
    await client.client.call('turn.submit', { sessionId, text: 'find the needle' });

    expect(outcomeOf(await client.waitFor('turn/completed'))).toEqual({ status: 'completed' });
    const [cut, , found] = texts(run.model.requests.at(-1), 'tool');
    expect(cut).toContain('omitted; read_output id');
    expect(cut).not.toContain('NEEDLE');
    expect(found).toContain('line 2000 NEEDLE');
    expect(await readFile(join(run.sandbox.workspace, 'runs.txt'), 'utf8')).toBe('x');
  });

  it('does not run a tool the user denies, and lets the model go on', async () => {
    const run = await start((index) => (index === 0
      ? { tool: 'shell', args: { command: 'echo leaked > denied.txt' } }
      : { text: 'understood' }), { ...compat, approval: 'read-only' });
    const { client } = run.daemon;
    const { sessionId } = await client.client.call('session.create', { cwd: run.sandbox.workspace });
    await client.client.call('turn.submit', { sessionId, text: 'run it' });
    const asked = await client.waitFor('approval/requested');
    if (asked.type !== 'approval/requested') throw new Error('expected an approval request');
    await client.client.call('approval.respond', { sessionId, requestId: asked.requestId, decision: 'deny', scope: 'once' });

    expect(outcomeOf(await client.waitFor('turn/completed'))).toEqual({ status: 'completed' });
    await expect(readFile(join(run.sandbox.workspace, 'denied.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(texts(run.model.requests[1], 'tool').join()).toContain('[error:denied]');
  });

  it('reports a model endpoint error and stays usable for the next turn', async () => {
    const run = await start((index) => (index === 0 ? { status: 401, error: 'bad key' } : { text: 'recovered' }), compat);
    const { client } = run.daemon;
    const { sessionId } = await client.client.call('session.create', { cwd: run.sandbox.workspace });
    await client.client.call('turn.submit', { sessionId, text: 'first' });
    expect(outcomeOf(await client.waitFor('turn/completed'))).toMatchObject({ status: 'failed', error: expect.stringContaining('HTTP 401') as string });

    await client.client.call('turn.submit', { sessionId, text: 'second' });
    expect(outcomeOf(await client.waitFor('turn/completed', 2))).toEqual({ status: 'completed' });
  });

  it('resumes a session with its history after the daemon is killed', async () => {
    const run = await start((index) => ({ text: `answer ${index}` }), compat);
    const { sessionId } = await run.daemon.client.client.call('session.create', { cwd: run.sandbox.workspace });
    await run.daemon.client.client.call('turn.submit', { sessionId, text: 'remember the number 42' });
    await turnOnDisk(run.sandbox.home, sessionId);
    await run.daemon.kill('SIGKILL');

    daemon = await startDaemonProcess(run.sandbox);
    const { client } = daemon;
    await client.client.call('session.resume', { sessionId, afterSeq: 0 });
    await client.client.call('turn.submit', { sessionId, text: 'which number?' });
    expect(outcomeOf(await client.waitFor('turn/completed'))).toEqual({ status: 'completed' });
    expect(texts(run.model.requests.at(-1), 'user')).toEqual(['"remember the number 42"', '"which number?"']);
    expect(texts(run.model.requests.at(-1), 'assistant')).toEqual(['"answer 0"']);
  });

  it('finishes the turn after a passing endpoint failure, without running the finished command again', async () => {
    const script = "require('fs').appendFileSync('runs.txt', 'x')";
    const run = await start((index) => {
      if (index === 0) return { tool: 'shell', args: { command: `"${process.execPath}" -e "${script}"` } };
      return index < 3 ? { status: 503, error: 'overloaded', headers: { 'retry-after': '0' } } : { text: 'done' };
    }, compat);
    const { client } = run.daemon;
    const { sessionId } = await client.client.call('session.create', { cwd: run.sandbox.workspace });
    await client.client.call('turn.submit', { sessionId, text: 'go' });

    expect(outcomeOf(await client.waitFor('turn/completed'))).toEqual({ status: 'completed' });
    expect(run.model.requests).toHaveLength(4);
    expect(client.events.filter((event) => event.type === 'model/attempt')).toHaveLength(2);
    expect(await readFile(join(run.sandbox.workspace, 'runs.txt'), 'utf8')).toBe('x');
  });

  it('falls back to Chat Completions when the endpoint has no Responses API', async () => {
    const run = await start(() => ({ text: 'hello' }));
    const { client } = run.daemon;
    const { sessionId } = await client.client.call('session.create', { cwd: run.sandbox.workspace });
    await client.client.call('turn.submit', { sessionId, text: 'hi' });
    expect(outcomeOf(await client.waitFor('turn/completed'))).toEqual({ status: 'completed' });
    expect(run.model.requests.map((request) => request.path)).toEqual(['/v1/responses', '/v1/chat/completions']);
  });

  it('keeps the system prompt unchanged when the model saves a memory, and drops a forgotten one at once', async () => {
    const memoryId = (request: MockRequest): string => /mem_[A-Za-z0-9_-]{6,}/.exec(JSON.stringify(request.messages[0]))?.[0] ?? 'none';
    const answers: ((request: MockRequest) => MockReply)[] = [
      () => ({ tool: 'memory_save', args: { text: 'deploys run on Fridays', scope: 'user' } }),
      () => ({ text: 'saved' }),
      (request) => ({ tool: 'memory_forget', args: { id: memoryId(request) } }),
      () => ({ text: 'forgotten' }),
    ];
    // A tool_search step would change the prompt under test (it shortens the deferred tools list).
    const run = await start((index, request) => answers[index]?.(request) ?? { text: 'done' }, { ...compat, deferTools: false });
    const { client } = run.daemon;
    const ask = async (text: string): Promise<void> => {
      const { sessionId } = await client.client.call('session.create', { cwd: run.sandbox.workspace });
      const answered = run.model.requests.length + 2;
      await client.client.call('turn.submit', { sessionId, text });
      await expect.poll(() => run.model.requests.length, { timeout: 10_000 }).toBe(answered);
    };
    await ask('remember when we deploy');
    await ask('forget when we deploy');

    const [before, saved, next, forgotten] = run.model.requests.map((request) => JSON.stringify(request.messages[0]));
    expect(before).toContain('<local-memory>');
    expect(saved).toBe(before);
    expect(next).toContain('deploys run on Fridays');
    expect(forgotten).not.toContain('deploys run on Fridays');
  });
});
