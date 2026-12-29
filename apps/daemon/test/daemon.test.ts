import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import type { AgentRef, SessionId } from '@unagent/contracts';
import { multiagentDefault } from '@unagent/plugin-multiagent-default';
import { FakeModel, callTool, echoTool, hang, say } from '@unagent/testkit';
import { RemoteError } from '@unagent/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { startTestDaemon, type TestDaemon } from '../../../test/support/daemon.ts';

let daemon: TestDaemon | undefined;
// A real existing directory so workspace opening works on Windows (where
// `/tmp` is not a usable absolute path).
const testCwd = tmpdir();
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
});

/** Waits for a notification the server sends without a request to answer it. */
const until = async (check: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 200 && !check(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
};

const writeTool = { ...echoTool, name: 'write', annotations: { destructive: true } };

describe('daemon protocol', () => {
  it('creates the socket with mode 0600 and requires initialize first', async () => {
    daemon = await startTestDaemon({ model: new FakeModel() });
    // POSIX permission bits are enforced for the Unix socket file; Windows
    // uses a named pipe whose security is governed by the pipe ACL.
    if (process.platform !== 'win32') {
      expect((await stat(daemon.server.socketPath)).mode & 0o777).toBe(0o600);
    }
    const raw = await daemon.connect();
    const error = await raw.client.call('session.create', { cwd: testCwd }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(RemoteError);
    expect((error as RemoteError).data).toEqual({ kind: 'not_initialized', retryable: false });
  });

  it('rejects unsupported protocol versions and ignores unknown fields', async () => {
    daemon = await startTestDaemon({ model: new FakeModel([say('hi')]) });
    const raw = await daemon.connect();
    const bad = await raw.client.call('initialize', { protocolVersion: 99, client: { name: 't' }, capabilities: [] }).catch((cause: unknown) => cause);
    expect((bad as RemoteError).data?.kind).toBe('version_unsupported');
    const ok = await raw.peer.request('initialize', { protocolVersion: 1, client: { name: 't', future: true }, capabilities: ['x'], extra: 1 });
    expect(ok).toMatchObject({ protocolVersion: 1, capabilities: ['session.resume', 'session.resync', 'session.options', 'session.hostControls', 'turn.steer', 'turn.outputSchema', 'image-attachments', 'session.steer', 'approval.multi-client', 'user-input', 'daemon.control', 'commands', 'agent.send'] });
    const created = await raw.peer.request('session.create', { cwd: testCwd, someNewOption: 'ignored' });
    expect(created).toMatchObject({ state: 'idle', lastSeq: 1 });
  });

  it('counts attached clients, protects them from shutdown, and snapshots runtime config', async () => {
    daemon = await startTestDaemon({ model: new FakeModel() });
    const a = await daemon.connect();
    await a.initialize();
    await expect(a.client.call('daemon.status', {})).resolves.toMatchObject({ attachedClients: 0 });

    const created = await a.client.call('session.create', { cwd: testCwd });
    const sessionId = created.sessionId;
    expect(created.events[0]).toMatchObject({
      type: 'session/created',
      runtimeConfig: expect.objectContaining({
        maxContextTokens: 1_000_000,
        maxScriptCalls: null,
        scriptHintEvery: 8,
      }),
    });
    await expect(a.client.call('daemon.status', {})).resolves.toMatchObject({ attachedClients: 1 });

    const b = await daemon.connect();
    await b.initialize();
    await b.client.call('session.attach', { sessionId, afterSeq: 0 });
    await expect(b.client.call('daemon.status', {})).resolves.toMatchObject({ attachedClients: 2 });

    a.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(b.client.call('daemon.status', {})).resolves.toMatchObject({ attachedClients: 1 });
    await expect(b.client.call('daemon.shutdown', { reason: 'test' })).resolves.toMatchObject({
      accepted: false,
      attachedClients: 1,
    });
    b.close();
  });

  it('accepts a forced shutdown while a turn is running and still declines a plain one', async () => {
    const model = new FakeModel([hang([{ type: 'text.delta', text: 'thinking' }])]);
    daemon = await startTestDaemon({ model });
    const raw = await daemon.connect();
    await raw.initialize();
    const { sessionId } = await raw.client.call('session.create', { cwd: testCwd });
    const hanging = model.hanging();
    await raw.client.call('turn.submit', { sessionId, text: 'go' });
    await hanging;

    // A plain request still refuses to interrupt the running turn.
    await expect(raw.client.call('daemon.shutdown', { reason: 'test' })).resolves.toMatchObject({ accepted: false, activeTurns: 1 });
    // An operator's --force restart interrupts it; the session resumes as
    // interrupted on the next start, so the attached TUI reconnects to it.
    await expect(raw.client.call('daemon.shutdown', { reason: 'test', force: true })).resolves.toMatchObject({ accepted: true, activeTurns: 1 });
  });

  it('streams a turn to the client and interrupts it over the protocol (script 2)', async () => {
    const model = new FakeModel([hang([{ type: 'text.delta', text: 'thinking' }])]);
    daemon = await startTestDaemon({ model });
    const raw = await daemon.connect();
    await raw.initialize();
    const { sessionId } = await raw.client.call('session.create', { cwd: testCwd });
    const hanging = model.hanging();
    await raw.client.call('turn.submit', { sessionId, text: 'go' });
    await hanging;
    expect(raw.deltas).toEqual(['thinking']);
    expect(await raw.client.call('turn.interrupt', { sessionId })).toEqual({ interrupted: true });
    const done = await raw.waitFor('turn/completed');
    expect(done).toMatchObject({ outcome: { status: 'interrupted', reason: 'user' } });
  });

  it('exposes turn.steer, validates params and degrades an idle steer to queued', async () => {
    const model = new FakeModel([say('done')]);
    daemon = await startTestDaemon({ model });
    const raw = await daemon.connect();
    const init = (await raw.initialize()) as { capabilities?: string[] };
    expect(init.capabilities).toContain('turn.steer');
    expect(init.capabilities).toContain('session.steer');
    const { sessionId } = await raw.client.call('session.create', { cwd: testCwd });

    await expect(raw.client.call('turn.steer', { sessionId, text: '' })).rejects.toBeInstanceOf(RemoteError);
    await expect(raw.client.call('turn.steer', { sessionId, text: 'x', clientMessageId: 'bad id!' })).rejects.toBeInstanceOf(RemoteError);

    // No active turn: the steer is accepted as a normal next-turn input.
    const result = await raw.client.call('turn.steer', { sessionId, text: 'hello steer', clientMessageId: 'rpc-1' });
    expect(result).toMatchObject({ disposition: 'queued' });
    const replay = await raw.client.call('turn.steer', { sessionId, text: 'hello steer', clientMessageId: 'rpc-1' });
    expect(replay.inputId).toBe(result.inputId);
    await raw.waitFor('turn/completed');
  });

  it('accepts delivery on turn.submit (steer/followUp) and validates the enum', async () => {
    const model = new FakeModel([say('done')]);
    daemon = await startTestDaemon({ model });
    const raw = await daemon.connect();
    await raw.initialize();
    const { sessionId } = await raw.client.call('session.create', { cwd: testCwd });

    // Default delivery is followUp and the result echoes it.
    const followUp = await raw.client.call('turn.submit', { sessionId, text: 'ordinary' });
    expect(followUp).toMatchObject({ delivery: 'followUp' });
    await raw.waitFor('turn/completed');

    // Idle steer degrades to a normal turn but reports the steer delivery.
    const steer = await raw.client.call('turn.submit', {
      sessionId,
      text: 'redirect',
      delivery: 'steer',
      clientMessageId: 'delivery-1',
    });
    expect(steer).toMatchObject({ delivery: 'steer', disposition: 'queued' });
    const replay = await raw.client.call('turn.submit', {
      sessionId,
      text: 'redirect',
      delivery: 'steer',
      clientMessageId: 'delivery-1',
    });
    expect(replay.inputId).toBe(steer.inputId);
    await raw.waitFor('turn/completed');

    await expect(
      raw.client.call('turn.submit', { sessionId, text: 'bad', delivery: 'immediate' as 'steer' }),
    ).rejects.toBeInstanceOf(RemoteError);
  });

  it('keeps the turn running when the client disconnects and replays missed events on reattach', async () => {
    const model = new FakeModel([callTool('write', { text: 'x' }, 'c1'), say('finished')]);
    daemon = await startTestDaemon({ model, tools: [writeTool] });
    const first = await daemon.connect();
    await first.initialize();
    const { sessionId } = await first.client.call('session.create', { cwd: testCwd });
    await first.client.call('turn.submit', { sessionId, text: 'go' });
    const approval = await first.waitFor('approval/requested');
    const seenSeq = approval.seq;
    first.close();

    const second = await daemon.connect();
    await second.initialize();
    const attached = await second.client.call('session.attach', { sessionId, afterSeq: seenSeq });
    expect(attached.events).toEqual([]);
    expect(attached.state).toBe('running');
    if (approval.type !== 'approval/requested') throw new Error('unexpected event');
    await second.client.call('approval.respond', { sessionId, requestId: approval.requestId, decision: 'allow', scope: 'once' });
    await second.waitFor('turn/completed');
    const types = second.events.map((event) => event.type);
    expect(types).toEqual(['approval/resolved', 'tool/started', 'tool/result', 'step/started', 'model/message', 'turn/completed']);
    expect(second.events[0]?.seq).toBe(seenSeq + 1);
  });

  it('returns full tool events through session.tool for compact snapshots', async () => {
    const model = new FakeModel([callTool('echo', { text: 'DETAIL_MARKER' }, 'tool-1'), say('done')]);
    daemon = await startTestDaemon({ model, tools: [echoTool] });
    const raw = await daemon.connect();
    await raw.initialize();
    const { sessionId } = await raw.client.call('session.create', { cwd: testCwd });

    await raw.client.call('turn.submit', { sessionId, text: 'echo it' });
    await raw.waitFor('turn/completed');

    await expect(raw.client.call('session.tool', { sessionId, callId: 'tool-1' })).resolves.toMatchObject({
      requested: {
        type: 'tool/requested',
        callId: 'tool-1',
        name: 'echo',
        args: { text: 'DETAIL_MARKER' },
      },
      result: {
        type: 'tool/result',
        callId: 'tool-1',
        result: { status: 'ok', output: { text: 'DETAIL_MARKER' } },
      },
    });
  });

  it('accepts only the first of two concurrent approval responses', async () => {
    const model = new FakeModel([callTool('write', { text: 'x' }, 'c1'), say('done')]);
    daemon = await startTestDaemon({ model, tools: [writeTool] });
    const a = await daemon.connect();
    const b = await daemon.connect();
    await Promise.all([a.initialize(), b.initialize()]);
    const { sessionId } = await a.client.call('session.create', { cwd: testCwd });
    await b.client.call('session.attach', { sessionId, afterSeq: 0 });
    await a.client.call('turn.submit', { sessionId, text: 'go' });
    const approval = await b.waitFor('approval/requested');
    if (approval.type !== 'approval/requested') throw new Error('unexpected event');
    const answers = await Promise.allSettled([
      a.client.call('approval.respond', { sessionId, requestId: approval.requestId, decision: 'deny', scope: 'once' }),
      b.client.call('approval.respond', { sessionId, requestId: approval.requestId, decision: 'allow', scope: 'once' }),
    ]);
    expect(answers.map((answer) => answer.status)).toEqual(['fulfilled', 'rejected']);
    expect(((answers[1] as PromiseRejectedResult).reason as RemoteError).data?.kind).toBe('approval_not_pending');
    const resolved = await b.waitFor('approval/resolved');
    expect(resolved).toMatchObject({ decision: 'deny', by: 'local-1' });
    await b.waitFor('turn/completed');
    expect(b.events.filter((event) => event.type === 'approval/resolved')).toHaveLength(1);
  });

  it('tells a connected client when an agent closes so its panel row can go', async () => {
    const model = new FakeModel([
      callTool('subagent', { task: 'work', name: 'helper' }, 'c1'),
      say('child answer'),
      say('parent answer'),
      callTool('agent_close', { name: 'helper', reason: 'done' }, 'c2'),
      say('closed it'),
    ]);
    daemon = await startTestDaemon({ model, extra: [{ plugin: multiagentDefault }] });
    const raw = await daemon.connect();
    await raw.initialize();
    const changes: { change: 'opened' | 'closed'; subagent: AgentRef }[] = [];
    raw.client.on('agent.changed', (change) => changes.push(change));
    const { sessionId } = await raw.client.call('session.create', { cwd: testCwd });
    await raw.client.call('turn.submit', { sessionId, text: 'delegate it' });
    await raw.waitFor('turn/completed');
    await until(() => changes.length >= 1);
    expect(changes.map((entry) => entry.change)).toEqual(['opened']);
    const agent = daemon.kernel.sessions.tree.descendants(sessionId)[0];
    expect(agent).toMatchObject({ name: 'helper', parentId: sessionId });

    await raw.client.call('turn.submit', { sessionId, text: 'close it' });
    await raw.waitFor('turn/completed', 2);
    await until(() => changes.length >= 2);
    expect(changes.map((entry) => entry.change)).toEqual(['opened', 'closed']);
    expect(changes[1]?.subagent).toEqual(agent);
    expect(daemon.kernel.sessions.tree.descendants(sessionId)).toEqual([]);
  });

  it('sends an operator message directly to an open agent via agent.send', async () => {
    const model = new FakeModel([
      callTool('subagent', { task: 'work', name: 'helper' }, 'c1'),
      say('child answer'),
      say('parent answer'),
      say('child follow-up'),
    ]);
    daemon = await startTestDaemon({ model, extra: [{ plugin: multiagentDefault }] });
    const raw = await daemon.connect();
    await raw.initialize();
    const { sessionId } = await raw.client.call('session.create', { cwd: testCwd });
    await raw.client.call('turn.submit', { sessionId, text: 'delegate it' });
    await raw.waitFor('turn/completed');
    const agent = daemon.kernel.sessions.tree.descendants(sessionId)[0];
    expect(agent?.sessionId).toBeDefined();

    const result = await raw.client.call('agent.send', {
      sessionId,
      agentId: agent!.sessionId,
      text: 'follow up directly',
    });
    expect(result).toMatchObject({ inputId: expect.any(String) });

    const child = daemon.kernel.sessions.tree.session(agent!.sessionId);
    const direct = child?.log.events
      .filter((event) => event.type === 'input/accepted')
      .at(-1);
    expect(direct).toMatchObject({ text: 'follow up directly', source: 'local' });

    await expect(
      raw.client.call('agent.send', { sessionId, agentId: 'not-an-agent' as SessionId, text: 'x' }),
    ).rejects.toBeDefined();
  });

  it('resumes a stored session after a daemon restart and serves a snapshot on resync', async () => {
    const model = new FakeModel([say('first answer')]);
    daemon = await startTestDaemon({ model });
    const raw = await daemon.connect();
    await raw.initialize();
    const { sessionId } = await raw.client.call('session.create', { cwd: testCwd });
    await raw.client.call('turn.submit', { sessionId, text: 'hello' });
    await raw.waitFor('turn/completed');
    await daemon.kernel.sessions.require(sessionId).log.flush();
    const store = daemon.store.crashedCopy('process');
    await daemon.stop();

    daemon = await startTestDaemon({ model: new FakeModel([say('second answer')]), store });
    const next = await daemon.connect();
    await next.initialize();
    const missing = await next.client.call('session.attach', { sessionId, afterSeq: 0 }).catch((cause: unknown) => cause);
    expect((missing as RemoteError).data?.kind).toBe('session_not_found');
    const resumed = await next.client.call('session.resume', { sessionId, afterSeq: 4 });
    expect(resumed.events.map((event) => event.type)).toEqual(['model/message', 'turn/completed', 'session/resumed']);
    const resync = await next.client.call('session.resync', { sessionId, afterSeq: 0 });
    expect(resync.events).toEqual([]);
    expect(resync.snapshot?.transcript).toEqual([
      { kind: 'user', text: 'hello' },
      { kind: 'assistant', text: 'first answer', partial: false, source: 'text' },
    ]);
    await next.client.call('turn.submit', { sessionId, text: 'again' });
    await next.waitFor('turn/completed');
    expect(next.events.filter((event) => event.type === 'model/message').at(-1)).toMatchObject({ message: { text: 'second answer' } });
  });
});
