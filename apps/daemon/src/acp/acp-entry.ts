import { ndJsonStream } from '@agentclientprotocol/sdk';
import type { Kernel } from '@unagent/kernel';
import { BridgeAcpBackend } from './acp-bridge.ts';
import { LocalAcpBackend } from './acp-local-backend.ts';
import { createAcpApp, type AcpAgentInfo } from './acp-server.ts';
import type { AcpBackend } from './acp-backend.ts';

export interface AcpStdioServer {
  close(): void;
}

const createStdinStream = () => new ReadableStream<Uint8Array>({
  start(controller) {
    process.stdin.on('data', (chunk: Buffer | string) => {
      controller.enqueue(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    process.stdin.on('end', () => controller.close());
    process.stdin.on('error', (error) => controller.error(error));
  },
});

const createStdoutStream = () => new WritableStream<Uint8Array>({
  async write(chunk) {
    if (!process.stdout.write(chunk)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  },
});

export const startAcpStdioServer = (backend: AcpBackend, agentInfo: AcpAgentInfo): AcpStdioServer => {
  const app = createAcpApp(backend, { agentInfo });
  const stream = ndJsonStream(createStdoutStream(), createStdinStream());
  const connection = app.connect(stream);
  return {
    close() {
      connection.close();
      void backend.close();
    },
  };
};

export const createAcpLocalServer = (kernel: Kernel, version: string): AcpStdioServer =>
  startAcpStdioServer(new LocalAcpBackend(kernel), { name: 'unAgent', version });

export const runAcpLocal = async (
  kernel: Kernel,
  version: string,
  shutdown: (signal: string, server?: AcpStdioServer) => Promise<void>,
): Promise<never> => {
  const server = createAcpLocalServer(kernel, version);
  console.error('unagent ACP stdio ready (pid ' + process.pid + ')');
  process.on('SIGTERM', () => void shutdown('SIGTERM', server));
  process.on('SIGINT', () => void shutdown('SIGINT', server));
  process.stdin.on('end', () => void shutdown('stdin closed', server));
  await new Promise<void>(() => undefined);
  throw new Error('unreachable');
};

/** Run an ACP server that forwards to an already-running shared unAgent daemon. */
export const runAcpBridge = async (socketPath: string, version: string): Promise<never> => {
  let backend: BridgeAcpBackend;
  try {
    backend = await BridgeAcpBackend.connect(socketPath);
  } catch (error) {
    console.error(
      'unagent-daemon: ACP bridge could not connect to ' + socketPath + ': ' +
      (error instanceof Error ? error.message : String(error)),
    );
    process.exit(1);
  }
  const server = startAcpStdioServer(backend, { name: 'unAgent', version });
  console.error('unagent ACP bridge ready on ' + socketPath + ' (pid ' + process.pid + ')');
  const stop = (): void => {
    server.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.stdin.on('end', stop);
  await new Promise<void>(() => undefined);
  throw new Error('unreachable');
};
