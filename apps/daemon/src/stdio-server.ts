import { localPrincipal, type Kernel } from '@unagent/kernel';
import { LineDecoder, RpcPeer } from '@unagent/protocol';
import { ClientConnection, DEFAULT_CONTROL, type DaemonControl } from './connection.ts';
import type { SessionAttachmentRegistry } from './attachment-store.ts';

export interface StdioServer {
  close(): void;
}

/**
 * Serve one kernel over newline-delimited JSON-RPC on stdin/stdout.
 *
 * Diagnostic logs must go to stderr in stdio mode; stdout is reserved for
 * protocol frames.
 */
export const startStdioServer = (
  kernel: Kernel,
  control: DaemonControl = DEFAULT_CONTROL,
  imageAttachments?: SessionAttachmentRegistry,
  onShutdown?: (reason: string) => void,
): StdioServer => {
  const peer = new RpcPeer((line) => {
    if (!process.stdout.destroyed) process.stdout.write(`${line}\n`);
  });
  const connection = new ClientConnection(
    kernel,
    peer,
    localPrincipal('local-stdio'),
    control,
    0,
    undefined,
    imageAttachments,
  );
  const decoder = new LineDecoder();
  const onData = (chunk: string): void => {
    for (const line of decoder.push(chunk)) peer.receive(line);
  };
  const onEnd = (): void => {
    connection.close();
    onShutdown?.('stdin closed');
  };
  const onSignal = (signal: string): void => onShutdown?.(signal);

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', onData);
  process.stdin.on('end', onEnd);
  if (onShutdown !== undefined) {
    process.on('SIGTERM', () => onSignal('SIGTERM'));
    process.on('SIGINT', () => onSignal('SIGINT'));
  }

  return {
    close() {
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      connection.close();
    },
  };
};
