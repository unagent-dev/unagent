import { FakeModel, callTool, hang, say } from '@unagent/testkit';
import { describe, expect, it } from 'vitest';
import { effortConfigOption, modelConfigOption } from '../src/acp/acp-server.ts';
import { startAcp, testCwd } from './acp-test-harness.ts';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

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

  it('maps ask_human to an elicitation form and returns the answer', async () => {
    const harness = await startAcp(new FakeModel([
      callTool('ask_human', {
        question: '选哪个方向？',
        header: '范围选择',
        options: [{ label: 'A：测试选项', description: '选项描述' }, { label: 'B' }],
        allowSupplement: true,
      }, 'call-ask'),
      say('done'),
    ]), { elicitation: true });
    try {
      const created = await harness.connection.agent.request('session/new', { cwd: testCwd, mcpServers: [] });
      const result = await harness.connection.agent.request('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'ask' }],
      });
      expect(result.stopReason).toBe('end_turn');
      expect(harness.elicitation).toMatchObject({
        mode: 'form',
        message: '选哪个方向？',
        requestedSchema: {
          type: 'object',
          properties: {
            answer: { enum: ['A：测试选项', 'B'] },
            supplement: { type: 'string' },
          },
          required: ['answer'],
        },
      });
      const resultUpdate = harness.updates
        .map((notification) => notification.update)
        .filter((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'call-ask')
        .at(-1);
      expect(resultUpdate).toMatchObject({
        rawOutput: {
          status: 'ok',
          output: { answer: 'A：测试选项\n补充说明', selectedIndex: 0, custom: true },
        },
      });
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
