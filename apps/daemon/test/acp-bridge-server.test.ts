import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClientApp, type SessionNotification } from '@agentclientprotocol/sdk';
import { FakeModel, say } from '@unagent/testkit';
import { describe, expect, it } from 'vitest';
import { createAcpApp } from '../src/acp/acp-server.ts';
import { createAcpTitleStore } from '../src/acp/acp-titles.ts';
import { startTestDaemon } from '../../../test/support/daemon.ts';
import { testCwd } from './acp-test-harness.ts';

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
