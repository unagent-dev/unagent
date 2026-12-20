import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import type { TurnOutcome } from '@unagent/contracts';
import { LineDecoder, PROTOCOL_VERSION, RpcPeer, typedClient } from '@unagent/protocol';

const { values } = parseArgs({ options: { socket: { type: 'string', default: '/tmp/unagent-output-schema.sock' } } });
const socketPath = values.socket as string;

const schema = {
  type: 'object',
  properties: { answer: { type: 'string' }, ok: { type: 'boolean' } },
  required: ['answer', 'ok'],
  additionalProperties: false,
};

const socket = createConnection(socketPath);
await new Promise<void>((resolve, reject) => {
  socket.once('connect', resolve);
  socket.once('error', reject);
});
socket.setEncoding('utf8');
const peer = new RpcPeer((line) => void socket.write(line));
const decoder = new LineDecoder();
socket.on('data', (chunk: string) => decoder.push(chunk).forEach((line) => peer.receive(line)));
const client = typedClient(peer);

const completed = new Promise<TurnOutcome>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timed out waiting for turn/completed')), 180_000);
  client.on('session.event', (payload) => {
    if (payload.event.type === 'turn/completed') { clearTimeout(timer); resolve(payload.event.outcome); }
  });
});

await client.call('initialize', { protocolVersion: PROTOCOL_VERSION, client: { name: 'smoke-output-schema' }, capabilities: [] });
const created = await client.call('session.create', { cwd: tmpdir(), outputSchema: schema });
console.log('created session', created.sessionId);
await client.call('turn.submit', {
  sessionId: created.sessionId,
  text: 'Return only JSON: set answer to the string pong and ok to true.',
});
const outcome = await completed;
console.log('turn/completed outcome:', JSON.stringify(outcome, null, 2));
const ok = outcome.status === 'completed' && JSON.stringify(outcome.output) === JSON.stringify({ answer: 'pong', ok: true });
console.log(ok ? 'SMOKE_OK' : 'SMOKE_UNEXPECTED');
socket.destroy();
process.exit(ok ? 0 : 1);