import { chmod, mkdir, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { localPrincipal, type Kernel } from '@unagent/kernel';
import { LineDecoder, RpcPeer, canConnect } from '@unagent/protocol';
import { AttachmentRegistry } from './attachments.ts';
import { SessionAttachmentRegistry } from './attachment-store.ts';
import { ClientConnection, DEFAULT_CONTROL, type DaemonControl } from './connection.ts';

export interface DaemonServer {
  socketPath: string;
  close(): Promise<void>;
}

const serveSocket = (
  kernel: Kernel,
  socket: Socket,
  clientNumber: number,
  control: DaemonControl,
  attachments: AttachmentRegistry,
  imageAttachments: SessionAttachmentRegistry,
): void => {
  socket.setEncoding('utf8');
  const peer = new RpcPeer((line) => {
    if (!socket.destroyed) socket.write(line);
  });
  const connection = new ClientConnection(kernel, peer, localPrincipal(`local-${clientNumber}`), control, clientNumber, attachments, imageAttachments);
  const decoder = new LineDecoder();
  socket.on('data', (chunk: string) => {
    for (const line of decoder.push(chunk)) peer.receive(line);
  });
  socket.on('close', () => connection.close());
  // Socket errors (client vanished) end in 'close'; nothing else to do here.
  socket.on('error', () => undefined);
};

/** Listens on a unix socket readable only by the current user (0600). */
export const startServer = async (kernel: Kernel, socketPath: string, control: DaemonControl = DEFAULT_CONTROL): Promise<DaemonServer> => {
  // POSIX uses a filesystem Unix socket with a 0700 directory and 0600 socket
  // permissions. Windows x64 uses a named pipe (protocol socketEndpoint) with
  // no socket file to create, chmod or remove.
  const posixSocket = process.platform !== 'win32';
  if (posixSocket) {
    await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
  }
  // Only a stale socket file may be removed; a live one belongs to another daemon.
  if (await canConnect(socketPath)) throw new Error(`another unagent-daemon is already listening on ${socketPath}`);
  if (posixSocket) await rm(socketPath, { force: true });
  let clients = 0;
  const attachments = new AttachmentRegistry();
  const imageAttachments = new SessionAttachmentRegistry();
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    clients += 1;
    serveSocket(kernel, socket, clients, control, attachments, imageAttachments);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  if (posixSocket) await chmod(socketPath, 0o600);
  return {
    socketPath,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (posixSocket) await rm(socketPath, { force: true });
    },
  };
};
