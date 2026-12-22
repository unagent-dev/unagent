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

const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
  const socket = createConnection(socketPath);
  const decoder = new LineDecoder();
  const peer = new RpcPeer((line) => socket.write(line));
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => { for (const line of decoder.push(chunk)) peer.receive(line); });
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  try {
    await peer.request('initialize', { protocolVersion: PROTOCOL_VERSION, client: { name: 'unagent-upgrade-supervisor' }, capabilities: [] });
    return await peer.request(method, params);
  } finally { peer.close(); socket.destroy(); }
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

try {
  // Give clients a moment to render the upgrade notice, then force the old daemon
  // to exit through its maintenance path.
  await delay(2500);
  try { await rpc('daemon.shutdown', { reason: 'unagent update --force-restart', force: true }); } catch { /* already down */ }
  for (let i = 0; i < 100 && await canConnect(socketPath).catch(() => false); i += 1) await delay(100);

  startDaemon(newEntry);
  const ready = await waitReady();
  if (ready) {
    try { writeFileSync(`${home}/update-state.json`, JSON.stringify({ phase: 'complete', restartedAt: new Date().toISOString() }, null, 2)); } catch { /* state is best effort */ }
    process.exit(0);
  }

  if (oldEntry && existsSync(oldEntry)) {
    try { writeFileSync(`${home}/update-state.json`, JSON.stringify({ phase: 'rollback', reason: 'new daemon did not become ready within 60s', at: new Date().toISOString() }, null, 2)); } catch { /* ignore */ }
    startDaemon(oldEntry);
    if (await waitReady()) process.exit(0);
  }
  process.exit(1);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
