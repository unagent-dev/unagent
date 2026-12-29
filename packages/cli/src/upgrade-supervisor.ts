import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createConnection } from 'node:net';
import { LineDecoder, PROTOCOL_VERSION, RpcPeer, canConnect } from '@unagent/protocol';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { socket: { type: 'string' }, home: { type: 'string' }, 'old-entry': { type: 'string' } } });
const socketPath = String(values.socket ?? '');
const home = String(values.home ?? '');
const newEntry = positionals[0] ?? '';
const oldEntry = values['old-entry'] ? String(values['old-entry']) : undefined;
if (!socketPath || !newEntry || !existsSync(newEntry)) process.exit(2);
const READY_TIMEOUT_MS = 60_000;
const DOWN_TIMEOUT_MS = 10_000;

interface ServerInfo { pid?: number; version?: string }

const writeState = (state: Record<string, unknown>): void => {
  try { writeFileSync(`${home}/update-state.json`, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 }); } catch { /* state is best effort */ }
};

const callWithInit = async (
  method?: string,
  params: Record<string, unknown> = {},
): Promise<{ server: ServerInfo; result?: unknown }> => {
  const socket = createConnection(socketPath);
  const decoder = new LineDecoder();
  const peer = new RpcPeer((line) => socket.write(line));
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => { for (const line of decoder.push(chunk)) peer.receive(line); });
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  try {
    const init = await peer.request('initialize', { protocolVersion: PROTOCOL_VERSION, client: { name: 'unagent-upgrade-supervisor' }, capabilities: [] }) as { server?: ServerInfo };
    const result = method === undefined ? undefined : await peer.request(method, params);
    return { server: init?.server ?? {}, ...(method === undefined ? {} : { result }) };
  } finally { peer.close(); socket.destroy(); }
};

const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
  (await callWithInit(method, params)).result;

/** The pid serving the socket, or undefined when nothing answers. */
const serverPid = async (): Promise<number | undefined> => {
  try {
    const { server } = await callWithInit();
    return typeof server.pid === 'number' ? server.pid : undefined;
  } catch { return undefined; }
};

const startDaemon = (entry: string): void => {
  const child = spawn(process.execPath, [entry, '--socket', socketPath, '--data-dir', home], { detached: true, stdio: 'ignore' });
  child.unref();
};

const waitReady = async (): Promise<boolean> => {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await canConnect(socketPath).catch(() => false)) return true;
    await delay(250);
  }
  return false;
};

/** Waits until nothing listens on the socket, i.e. the old daemon released it. */
const waitDown = async (): Promise<boolean> => {
  const deadline = Date.now() + DOWN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!(await canConnect(socketPath).catch(() => false))) return true;
    await delay(100);
  }
  return !(await canConnect(socketPath).catch(() => false));
};

try {
  // Give clients a moment to render the upgrade notice, then force the old daemon
  // to exit through its maintenance path.
  await delay(2500);
  const oldPid = await serverPid();
  let accepted = true;
  try {
    const result = await rpc('daemon.shutdown', { reason: 'unagent update --force-restart', force: true }) as { accepted?: boolean } | undefined;
    accepted = result?.accepted !== false;
  } catch { /* already down */ }
  if (!accepted) {
    writeState({ phase: 'failed', reason: 'the running daemon declined the forced shutdown', at: new Date().toISOString() });
    console.error('unagent: the running daemon declined the forced shutdown; it is still serving the old version.');
    process.exit(1);
  }
  if (!(await waitDown())) {
    writeState({ phase: 'failed', reason: 'the old daemon did not release the socket within 10s', at: new Date().toISOString() });
    console.error('unagent: the old daemon did not release the socket within 10s; it is still serving the old version.');
    process.exit(1);
  }

  startDaemon(newEntry);
  const ready = await waitReady();
  const newPid = ready ? await serverPid() : undefined;
  // A daemon that answers with the old pid is the old process, not the upgrade.
  const replaced = ready && newPid !== undefined && newPid !== oldPid;
  if (replaced) {
    writeState({ phase: 'complete', restartedAt: new Date().toISOString(), fromPid: oldPid, toPid: newPid });
    process.exit(0);
  }

  if (oldEntry && existsSync(oldEntry)) {
    writeState({ phase: 'rollback', reason: ready ? 'the daemon answering is still the old process' : 'new daemon did not become ready within 60s', at: new Date().toISOString() });
    if (!ready) {
      startDaemon(oldEntry);
      if (await waitReady()) process.exit(0);
    }
  } else if (ready) {
    writeState({ phase: 'failed', reason: 'the daemon answering is still the old process', at: new Date().toISOString() });
  }
  process.exit(1);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
