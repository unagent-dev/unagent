import { mkdtemp } from 'node:fs/promises';
import { contextDefault } from '@unagent/plugin-context-default';
import { loopDefault } from '@unagent/plugin-loop-default';
import { promptDefault } from '@unagent/plugin-prompt-default';
import { workspaceLocal } from '@unagent/plugin-workspace-local';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginEntry, SessionEvent, ToolDefinition } from '@unagent/contracts';
import { startServer, type DaemonServer } from '@unagent/daemon';
import { createKernel, type Kernel, type KernelOptions } from '@unagent/kernel';
import { approvalClient } from '@unagent/plugin-approval-client';
import { userInput } from '@unagent/plugin-user-input';
import { LineDecoder, PROTOCOL_VERSION, RpcPeer, socketEndpoint, typedClient, type TypedClient } from '@unagent/protocol';
import { MemorySessionStore, acceptAllValidator, servicePlugin, toolsPlugin, type FakeModel } from '@unagent/testkit';

export interface TestDaemon {
  kernel: Kernel;
  server: DaemonServer;
  store: MemorySessionStore;
  connect(): Promise<RawClient>;
  stop(): Promise<void>;
}

export interface RawClient {
  socket: Socket;
  peer: RpcPeer;
  client: TypedClient;
  events: SessionEvent[];
  deltas: string[];
  /** Resolves when an event of `type` (after the current count) arrives. */
  waitFor(type: SessionEvent['type'], count?: number): Promise<SessionEvent>;
  initialize(): Promise<unknown>;
  close(): void;
}

export const startTestDaemon = async (options: {
  model: FakeModel;
  tools?: ToolDefinition[];
  extra?: PluginEntry[];
  store?: MemorySessionStore;
  provideSessionServices?: KernelOptions['provideSessionServices'];
}): Promise<TestDaemon> => {
  const store = options.store ?? new MemorySessionStore();
  const kernel = await createKernel({
    ...(options.provideSessionServices === undefined ? {} : { provideSessionServices: options.provideSessionServices }),
    plugins: [
      { plugin: loopDefault },
      { plugin: contextDefault },
      { plugin: workspaceLocal },
      { plugin: promptDefault },
      servicePlugin('model', options.model),
      servicePlugin('store', store),
      servicePlugin('validator', acceptAllValidator),
      { plugin: approvalClient, config: { mode: 'read-only' } },
      { plugin: userInput },
      toolsPlugin(options.tools ?? []),
      ...(options.extra ?? []),
    ],
  });
  const dir = await mkdtemp(join(tmpdir(), 'unagent-sock-'));
  // socketEndpoint selects a Unix socket path on POSIX and a named pipe on
  // Windows x64; a literal `daemon.sock` path is not listenable by Node on
  // Windows the way the production endpoint is.
  const server = await startServer(kernel, socketEndpoint(dir));
  const clients: RawClient[] = [];
  return {
    kernel,
    server,
    store,
    connect: async () => {
      const raw = await connectRaw(server.socketPath);
      clients.push(raw);
      return raw;
    },
    async stop() {
      for (const raw of clients) raw.close();
      await server.close();
      await kernel.dispose();
    },
  };
};

export const connectRaw = async (socketPath: string): Promise<RawClient> => {
  const socket = createConnection(socketPath);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.setEncoding('utf8');
  const peer = new RpcPeer((line) => void socket.write(line));
  const decoder = new LineDecoder();
  socket.on('data', (chunk: string) => decoder.push(chunk).forEach((line) => peer.receive(line)));
  socket.on('close', () => peer.close());
  socket.on('error', () => undefined);
  const client = typedClient(peer);
  const events: SessionEvent[] = [];
  const deltas: string[] = [];
  const waiters: (() => void)[] = [];
  client.on('session.event', ({ event }) => {
    events.push(event);
    for (const wake of waiters.splice(0)) wake();
  });
  client.on('session.delta', ({ text }) => deltas.push(text));
  const waitFor = (type: SessionEvent['type'], count = 1): Promise<SessionEvent> =>
    new Promise((resolve) => {
      const check = (): void => {
        const matches = events.filter((event) => event.type === type);
        if (matches.length >= count) resolve(matches[count - 1] as SessionEvent);
        else waiters.push(check);
      };
      check();
    });
  return {
    socket,
    peer,
    client,
    events,
    deltas,
    waitFor,
    initialize: () => client.call('initialize', { protocolVersion: PROTOCOL_VERSION, client: { name: 'test' }, capabilities: [] }),
    close: () => socket.destroy(),
  };
};
