import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import {
  ClientApp,
  type CreateElicitationRequest,
  type RequestPermissionRequest,
  type SessionNotification,
} from '@agentclientprotocol/sdk';
import type { FakeModel } from '@unagent/testkit';
import { LocalAcpBackend } from '../src/acp/acp-local-backend.ts';
import { createAcpApp } from '../src/acp/acp-server.ts';
import { createAcpTitleStore } from '../src/acp/acp-titles.ts';
import { provideAttachmentReader } from '../src/attachment-store.ts';
import { startTestDaemon, type TestDaemon } from '../../../test/support/daemon.ts';

export const testCwd = realpathSync(tmpdir());

export interface AcpHarness {
  daemon: TestDaemon;
  connection: ReturnType<ClientApp['connect']>;
  updates: SessionNotification[];
  permission: RequestPermissionRequest | undefined;
  elicitation: CreateElicitationRequest | undefined;
  close(): Promise<void>;
}

export interface StartAcpOptions {
  tools?: Parameters<typeof startTestDaemon>[0]['tools'];
  attachments?: boolean;
  elicitation?: boolean;
}

export const startAcp = async (model: FakeModel, options?: StartAcpOptions): Promise<AcpHarness> => {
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
  let elicitation: CreateElicitationRequest | undefined;
  clientApp.onNotification('session/update', (context) => {
    updates.push(context.params);
  });
  clientApp.onRequest('session/request_permission', async (context) => {
    permission = context.params;
    return { outcome: { outcome: 'selected', optionId: 'allow_once' } };
  });
  clientApp.onRequest('elicitation/create', async (context) => {
    elicitation = context.params;
    return {
      action: 'accept',
      content: { answer: 'A：测试选项', supplement: '补充说明' },
    };
  });
  const connection = clientApp.connect(app);
  await connection.agent.request('initialize', {
    protocolVersion: 1,
    ...(options?.elicitation ? { clientCapabilities: { elicitation: { form: {} } } } : {}),
  });
  return {
    daemon,
    connection,
    updates,
    get permission() { return permission; },
    get elicitation() { return elicitation; },
    async close() {
      connection.close();
      await backend.close();
      await daemon.stop();
      await rm(titleDir, { recursive: true, force: true });
    },
  };
};
