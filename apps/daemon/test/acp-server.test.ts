import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import {
  ClientApp,
  type RequestPermissionRequest,
  type SessionNotification,
} from '@agentclientprotocol/sdk';
import { FakeModel, callTool, hang, say } from '@unagent/testkit';
import { describe, expect, it } from 'vitest';
import { provideAttachmentReader } from '../src/attachment-store.ts';
import { LocalAcpBackend } from '../src/acp/acp-local-backend.ts';
import { createAcpApp, effortConfigOption, modelConfigOption } from '../src/acp/acp-server.ts';
import { createAcpTitleStore } from '../src/acp/acp-titles.ts';
import { startTestDaemon, type TestDaemon } from '../../../test/support/daemon.ts';

const testCwd = realpathSync(tmpdir());
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

interface Harness {
  daemon: TestDaemon;
  connection: ReturnType<ClientApp['connect']>;
  updates: SessionNotification[];
  permission: RequestPermissionRequest | undefined;
  close(): Promise<void>;
}

const startAcp = async (model: FakeModel, options?: { tools?: Parameters<typeof startTestDaemon>[0]['tools']; attachments?: boolean }): Promise<Harness> => {
  const titleDir = await mkdtemp(join(tmpdir(), 'unagent-acp-titles-'));
  const daemon = await startTestDaemon({
    model,
    tools: options?.tools,
    ...(options?.attachments ? {
      provideSessionServices: (scope, _config, _host, context) => {
        if (context !== undefined) provideAttachmentReader(scope, context.log);
      },
    } : {}),
  });
  const backend = new LocalAcpBackend(daemon.kernel);
  const app = createAcpApp(backend, {
    agentInfo: { name: 'unagent-test', version: 'test' },
    titleStore: createAcpTitleStore(titleDir),
  });
  const clientApp = new ClientApp();
  const updates: SessionNotification[] = [];
  let permission: RequestPermissionRequest | undefined;
  clientApp.onNotification('session/update', (context) => {
    updates.push(context.params);
  });
  clientApp.onRequest('session/request_permission', async (context) => {
    permission = context.params;
    return { outcome: { outcome: 'selected', optionId: 'allow_once' } };
  });
  const connection = clientApp.connect(app);
  await connection.agent.request('initialize', { protocolVersion: 1 });
  return {
    daemon,
    connection,
    updates,
    get permission() { return permission; },
    async close() {
      connection.close();
      await backend.close();
      await daemon.stop();
      await rm(titleDir, { recursive: true, force: true });
    },
  };
};

const writeTool = {
  name: 'write',
  description: 'writes',
  input: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  annotations: { destructive: true },
  execute: async () => ({ status: 'ok' as const, output: { written: true } }),
};


describe('ACP local server', () => {
  it('builds a model select option from the session model directory', () => {
    expect(modelConfigOption([
      { value: 'relay/a', name: 'A', description: 'fast' },
      { value: 'relay/b', name: 'B' },
    ], 'relay/b')).toMatchObject({
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: 'relay/b',
      options: [{ value: 'relay/a', name: 'A' }, { value: 'relay/b', name: 'B' }],
    });
    expect(modelConfigOption(undefined, undefined)).toBeUndefined();
    expect(effortConfigOption(['low', 'high', 'max'], 'max')).toMatchObject({
      id: 'effort',
      category: 'thought_level',
      currentValue: 'max',
      options: [{ value: 'default', name: 'Default' }, { value: 'low' }, { value: 'high' }, { value: 'max' }],
    });
  });

  it('advertises implemented capabilities and streams a completed turn', async () => {
    const harness = await startAcp(new FakeModel([say('hello')]));
    try {
      const init = await harness.connection.agent.request('initialize', { protocolVersion: 1 });
      expect(init).toMatchObject({
        protocolVersion: 1,
        agentInfo: { name: 'unagent-test' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          mcpCapabilities: { http: true },
          sessionCapabilities: { list: {}, title: {} },
        },
      });
      const hybridInit = await harness.connection.agent.request('initialize', { protocolVersion: 2 });
      expect(hybridInit).toMatchObject({
        protocolVersion: 1,
        agentInfo: { name: 'unagent-test' },
      });
      expect(hybridInit).not.toHaveProperty('info');

      const created = await harness.connection.agent.request('session/new', { cwd: testCwd, mcpServers: [] });
      expect(created.sessionId).toMatch(/^[A-Za-z0-9._:-]+$/);
      expect(Array.isArray(created.configOptions)).toBe(true);
      const result = await harness.connection.agent.request('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'hi' }],
      });
      expect(result.stopReason).toBe('end_turn');
      expect(harness.updates.some((update) => update.update.sessionUpdate === 'agent_message_chunk')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('maps approval requests and tool updates through ACP', async () => {
    const harness = await startAcp(new FakeModel([
      callTool('write', { path: '/tmp/change.txt' }, 'call-1'),
      say('done'),
    ]), { tools: [writeTool] });
    try {
      const created = await harness.connection.agent.request('session/new', { cwd: testCwd, mcpServers: [] });
      const result = await harness.connection.agent.request('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'write it' }],
      });
      expect(result.stopReason).toBe('end_turn');
      expect(harness.permission).toMatchObject({
        sessionId: created.sessionId,
        toolCall: { toolCallId: 'call-1', name: 'write' },
      });
      expect(harness.permission?.options.map((option) => option.optionId)).toEqual([
        'allow_once', 'allow_always', 'reject_once', 'reject_always',
      ]);
      const toolUpdates = harness.updates
        .map((notification) => notification.update)
        .filter((update) => update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update');
      expect(toolUpdates.some((update) => update.sessionUpdate === 'tool_call' && update.toolCallId === 'call-1')).toBe(true);
      expect(toolUpdates.some((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'call-1')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('maps session/cancel to cancelled without a JSON-RPC error', async () => {
    const model = new FakeModel([hang([{ type: 'text.delta', text: 'thinking' }])]);
    const harness = await startAcp(model);
    try {
      const created = await harness.connection.agent.request('session/new', { cwd: testCwd, mcpServers: [] });
      const hanging = model.hanging();
      const prompt = harness.connection.agent.request('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'wait' }],
      });
      await hanging;
      await harness.connection.agent.notify('session/cancel', { sessionId: created.sessionId });
      await expect(prompt).resolves.toMatchObject({ stopReason: 'cancelled' });
    } finally {
      await harness.close();
    }
  });

  it('lists, titles, loads and refuses unsafe deletion', async () => {
    const harness = await startAcp(new FakeModel([say('first'), say('second')]));
    try {
      const created = await harness.connection.agent.request('session/new', { cwd: testCwd, mcpServers: [] });
      await harness.connection.agent.request('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'remember this' }],
      });
      const list = await harness.connection.agent.request('session/list', {});
      const row = list.sessions.find((session) => session.sessionId === created.sessionId);
      expect(row?.title).toBe('remember this');

      const titled = await harness.connection.agent.request('session/set_title', {
        sessionId: created.sessionId,
        title: 'Custom title',
      });
      expect(titled.title).toBe('Custom title');
      const listAfterTitle = await harness.connection.agent.request('session/list', {});
      expect(listAfterTitle.sessions.find((session) => session.sessionId === created.sessionId)?.title).toBe('Custom title');

      const loaded = await harness.connection.agent.request('session/load', {
        sessionId: created.sessionId,
        cwd: testCwd,
        mcpServers: [],
      });
      expect(loaded).toMatchObject({ _meta: { sessionId: created.sessionId } });
      const second = await harness.connection.agent.request('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'again' }],
      });
      expect(second.stopReason).toBe('end_turn');

      await harness.connection.agent.request('session/close', { sessionId: created.sessionId });

      await expect(harness.connection.agent.request('session/delete', { sessionId: created.sessionId }))
        .rejects.toMatchObject({ code: -32601 });
    } finally {
      await harness.close();
    }
  });

  it('accepts image blocks and sends them through the kernel attachment path', async () => {
    const model = new FakeModel([say('seen')]);
    const harness = await startAcp(model, { attachments: true });
    try {
      const created = await harness.connection.agent.request('session/new', { cwd: testCwd, mcpServers: [] });
      const result = await harness.connection.agent.request('session/prompt', {
        sessionId: created.sessionId,
        prompt: [
          { type: 'text', text: 'describe' },
          { type: 'image', mimeType: 'image/png', data: png.toString('base64') },
        ],
      });
      expect(result.stopReason).toBe('end_turn');
      const userMessage = model.requests[0]?.messages.find((message) => message.role === 'user');
      expect(userMessage?.role).toBe('user');
      if (userMessage?.role !== 'user' || typeof userMessage.content === 'string') throw new Error('expected image blocks');
      expect(userMessage.content.some((block) => block.type === 'image' && block.data === png.toString('base64'))).toBe(true);
    } finally {
      await harness.close();
    }
  });
});

describe('ACP shared-daemon bridge', () => {
  it('isolates events for multiple ACP sessions over one socket connection', async () => {
    const daemon = await startTestDaemon({ model: new FakeModel([say('one'), say('two')]) });
    const { BridgeAcpBackend } = await import('../src/acp/acp-bridge.ts');
    const backend = await BridgeAcpBackend.connect(daemon.server.socketPath);
    const titleDir = await mkdtemp(join(tmpdir(), 'unagent-acp-titles-'));
    const app = createAcpApp(backend, {
      agentInfo: { name: 'unagent-test', version: 'test' },
      titleStore: createAcpTitleStore(titleDir),
    });
    const clientApp = new ClientApp();
    const updates: SessionNotification[] = [];
    clientApp.onNotification('session/update', (context) => {
    updates.push(context.params);
  });
    const connection = clientApp.connect(app);
    try {
      await connection.agent.request('initialize', { protocolVersion: 1 });
      const first = await connection.agent.request('session/new', { cwd: testCwd, mcpServers: [] });
      const second = await connection.agent.request('session/new', { cwd: testCwd, mcpServers: [] });
      await connection.agent.request('session/prompt', { sessionId: first.sessionId, prompt: [{ type: 'text', text: 'one' }] });
      await connection.agent.request('session/prompt', { sessionId: second.sessionId, prompt: [{ type: 'text', text: 'two' }] });
      const firstChunks = updates.filter((update) => update.sessionId === first.sessionId);
      const secondChunks = updates.filter((update) => update.sessionId === second.sessionId);
      expect(firstChunks.some((update) => update.update.sessionUpdate === 'agent_message_chunk')).toBe(true);
      expect(secondChunks.some((update) => update.update.sessionUpdate === 'agent_message_chunk')).toBe(true);
      expect(firstChunks.every((update) => update.sessionId === first.sessionId)).toBe(true);
      expect(secondChunks.every((update) => update.sessionId === second.sessionId)).toBe(true);
    } finally {
      connection.close();
      await backend.close();
      await daemon.stop();
      await rm(titleDir, { recursive: true, force: true });
    }
  });
});

