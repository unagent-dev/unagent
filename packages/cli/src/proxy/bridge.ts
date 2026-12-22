import { createConnection } from 'node:net';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { LineDecoder } from '@unagent/protocol';

export interface ProgressEvent {
  stage: string;
  percent?: number;
  message?: string;
}

export const writeProgress = (event: ProgressEvent): void => {
  process.stderr.write(`${JSON.stringify({ type: 'progress', ...event })}\n`);
};

/** Pipe newline JSON frames bidirectionally without interpreting business methods. */
export const bridgeStdioToSocket = (socketPath: string): Promise<void> => new Promise((resolve, reject) => {
  const socket = createConnection(socketPath);
  let settled = false;
  const finish = (error?: Error): void => {
    if (settled) return;
    settled = true;
    socket.destroy();
    if (error) reject(error); else resolve();
  };
  socket.once('error', finish);
  socket.on('connect', () => {
    const inDecoder = new LineDecoder();
    const outDecoder = new LineDecoder();
    process.stdin.setEncoding('utf8');
    socket.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      for (const line of inDecoder.push(chunk)) socket.write(`${line}\n`);
    });
    socket.on('data', (chunk: string) => {
      for (const line of outDecoder.push(chunk)) process.stdout.write(`${line}\n`);
    });
    // EOF from the TUI means no more requests, but a response may already be
    // in flight. Keep the backend bridge alive until the socket closes.
    socket.on('close', () => finish());
  });
});

export interface StdioChildOptions {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  progress?: boolean;
}

export const bridgeStdioToChild = (options: StdioChildOptions): Promise<number | null> => new Promise((resolve, reject) => {
  const child: ChildProcessWithoutNullStreams = spawn(options.command, options.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: options.env,
  });
  let stderrBuffer = '';
  child.stdout.on('data', (chunk: Buffer) => process.stdout.write(chunk));
  child.stderr.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    stderrBuffer += text;
    const lines = stderrBuffer.split('\n');
    stderrBuffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim()) process.stderr.write(`${line}\n`);
    }
  });
  child.once('error', reject);
  child.once('exit', (code) => {
    if (stderrBuffer.trim()) process.stderr.write(`${stderrBuffer}\n`);
    resolve(code);
  });
  process.stdin.on('data', (chunk) => child.stdin.write(chunk));
  process.stdin.on('end', () => child.stdin.end());
});
