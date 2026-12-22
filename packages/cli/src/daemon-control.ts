import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, openSync, closeSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createConnection } from 'node:net';
import {
  LineDecoder,
  PROTOCOL_VERSION,
  RpcPeer,
  canConnect,
  socketEndpoint,
  typedClient,
  unagentHome,
} from '@unagent/protocol';

export interface DaemonControlOptions {
  socket?: string;
  dataDir?: string;
  force?: boolean;
  timeoutMs?: number;
  startTimeoutMs?: number;
}

interface ShutdownResult {
  accepted: boolean;
  activeTurns: number;
  attachedClients?: number;
}

export interface DaemonControlRuntime {
  env?: NodeJS.ProcessEnv;
  daemonEntry?: string;
  spawnDaemon?: (entry: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  shutdown?: (socketPath: string, force: boolean) => Promise<ShutdownResult>;
  canConnect?: (socket: string) => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

const defaults = {
  rpcTimeoutMs: 5_000,
  downTimeoutMs: 10_000,
  startTimeoutMs: 30_000,
};

const endpointFor = (options: DaemonControlOptions, env: NodeJS.ProcessEnv): string => {
  if (options.socket !== undefined) {
    return process.platform === 'win32' ? options.socket : resolve(options.socket);
  }
  const home = unagentHome(env);
  return socketEndpoint(resolve(options.dataDir ?? home));
};

const requestShutdown = async (socketPath: string, timeoutMs: number, force: boolean): Promise<ShutdownResult> => {
  const socket = createConnection(socketPath);
  const decoder = new LineDecoder();
  const peer = new RpcPeer((line) => {
    if (!socket.destroyed) socket.write(line);
  });
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    for (const line of decoder.push(chunk)) peer.receive(line);
  });
  socket.on('close', () => peer.close('connection closed'));
  socket.on('error', () => undefined);

  let timer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolveConnect, rejectConnect) => {
      const onError = (error: Error): void => rejectConnect(error);
      socket.once('error', onError);
      socket.once('connect', () => {
        socket.off('error', onError);
        resolveConnect();
      });
    });
    timer = setTimeout(() => {
      peer.close('RPC timeout');
      socket.destroy();
    }, timeoutMs);
    const client = typedClient(peer);
    await client.call('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      client: { name: 'unagent-cli' },
      capabilities: [],
    });
    return await client.call('daemon.shutdown', {
      reason: 'unagent daemon control',
      ...(force ? { force: true } : {}),
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    peer.close();
    socket.destroy();
  }
};

const waitUntilDown = async (
  socketPath: string,
  timeoutMs: number,
  runtime: DaemonControlRuntime,
): Promise<boolean> => {
  const check = runtime.canConnect ?? canConnect;
  const now = runtime.now ?? Date.now;
  const sleep = runtime.sleep ?? delay;
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    if (!(await check(socketPath))) return true;
    await sleep(100);
  }
  return !(await check(socketPath));
};

const defaultSpawn = (home: string) => (entry: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess => {
  const node = env.UNAGENT_NODE || process.execPath;
  const logPath = resolve(home, 'daemon.log');
  let output: number | undefined;
  try {
    // Keep startup diagnostics in the same append-only log as the TUI bootstrap.
    output = openSync(logPath, 'a', 0o600);
  } catch {
    output = undefined;
  }
  const child = spawn(node, [entry, ...args], {
    env,
    stdio: ['ignore', output ?? 'ignore', output ?? 'ignore'],
    detached: process.platform !== 'win32',
  });
  if (output !== undefined) closeSync(output);
  child.unref();
  return child;
};

const stopRunningDaemon = async (
  socketPath: string,
  options: DaemonControlOptions,
  runtime: DaemonControlRuntime,
): Promise<boolean> => {
  const timeoutMs = options.timeoutMs ?? defaults.rpcTimeoutMs;
  const shutdown = runtime.shutdown ?? ((path, force) => requestShutdown(path, timeoutMs, force));
  const result = await shutdown(socketPath, options.force === true);
  if (!result.accepted) {
    const reasons = [
      result.activeTurns > 0 ? `${result.activeTurns} active turn(s)` : undefined,
      (result.attachedClients ?? 0) > 0 ? `${result.attachedClients ?? 0} attached client(s)` : undefined,
    ].filter((reason): reason is string => reason !== undefined);
    console.error(`unagent: daemon shutdown declined: ${reasons.join(', ') || 'daemon is busy'}.`);
    if (result.activeTurns === 0 && (result.attachedClients ?? 0) > 0) {
      console.error('unagent: use --force to stop it despite attached clients; active turns must finish first.');
    }
    return false;
  }
  if (!(await waitUntilDown(socketPath, defaults.downTimeoutMs, runtime))) {
    const home = unagentHome(runtime.env ?? process.env);
    console.error(`unagent: daemon did not stop within ${defaults.downTimeoutMs / 1000}s; see ${resolve(home, 'daemon.log')}`);
    return false;
  }
  return true;
};

const startDaemon = async (
  socketPath: string,
  options: DaemonControlOptions,
  runtime: DaemonControlRuntime,
): Promise<boolean> => {
  const env = runtime.env ?? process.env;
  const entry = runtime.daemonEntry ?? env.UNAGENT_DAEMON_ENTRY;
  if (entry === undefined || !existsSync(entry)) {
    console.error('unagent: cannot locate the daemon entry; set UNAGENT_DAEMON_ENTRY to apps/daemon/src/main.ts or dist/daemon.mjs');
    return false;
  }
  const home = unagentHome(env);
  await mkdir(home, { recursive: true });
  const spawnDaemon = runtime.spawnDaemon ?? defaultSpawn(home);
  const args = ['--socket', socketPath];
  if (options.dataDir !== undefined) args.push('--data-dir', resolve(options.dataDir));
  const child = spawnDaemon(entry, args, env);
  let exited = false;
  let exitCode: number | null = null;
  let spawnError: Error | undefined;
  child.once('error', (error) => { spawnError = error; });
  child.once('exit', (code) => { exited = true; exitCode = code; });

  const check = runtime.canConnect ?? canConnect;
  const now = runtime.now ?? Date.now;
  const sleep = runtime.sleep ?? delay;
  const timeoutMs = options.startTimeoutMs ?? defaults.startTimeoutMs;
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    if (await check(socketPath)) return true;
    if (spawnError !== undefined) {
      console.error(`unagent: failed to start daemon: ${spawnError.message}`);
      return false;
    }
    if (exited) {
      console.error(`unagent: daemon exited with code ${exitCode}; see ${resolve(home, 'daemon.log')}`);
      return false;
    }
    await sleep(100);
  }
  console.error(`unagent: daemon did not start within ${timeoutMs / 1000}s; see ${resolve(home, 'daemon.log')}`);
  return false;
};

const startIfIdle = async (
  socketPath: string,
  options: DaemonControlOptions,
  runtime: DaemonControlRuntime,
  running: boolean,
  log: (message: string) => void,
): Promise<number> => {
  if (running) {
    log('unagent daemon is already running');
    return 0;
  }
  if (!(await startDaemon(socketPath, options, runtime))) return 1;
  log('unagent daemon started');
  return 0;
};

export type DaemonAction = 'start' | 'stop' | 'restart';

export const runDaemonCommand = async (
  action: DaemonAction,
  options: DaemonControlOptions = {},
  runtime: DaemonControlRuntime = {},
): Promise<number> => {
  const env = runtime.env ?? process.env;
  const socketPath = endpointFor(options, env);
  const check = runtime.canConnect ?? canConnect;
  const log = runtime.log ?? console.log;
  const running = await check(socketPath);

  if (action === 'start') {
    return startIfIdle(socketPath, options, runtime, running, log);
  }

  if (action === 'stop' && !running) {
    log('unagent daemon is not running');
    return 0;
  }

  if (running) {
    if (!(await stopRunningDaemon(socketPath, options, runtime))) return 1;
    log('unagent daemon stopped');
  }
  if (action === 'stop') return 0;

  if (!(await startDaemon(socketPath, options, runtime))) return 1;
  log(running ? 'unagent daemon restarted' : 'unagent daemon started');
  return 0;
};
