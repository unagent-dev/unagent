#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { canConnect } from '@unagent/protocol';
import { bridgeStdioToChild, bridgeStdioToSocket, writeProgress } from './proxy/bridge.ts';
import type { ProxyMode } from './proxy/types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, '..');
const defaultEntry = join(packageRoot, 'dist', 'daemon.mjs');

const { values } = parseArgs({
  allowPositionals: false,
  options: {
    mode: { type: 'string', default: process.env.UNAGENT_SERVER_MODE ?? 'auto' },
    socket: { type: 'string' },
    entry: { type: 'string' },
  },
});

const mode = (values.mode ?? 'auto') as ProxyMode;
if (!['auto', 'stdio', 'shared'].includes(mode)) {
  process.stderr.write(`invalid --mode ${String(values.mode)}; expected auto, stdio or shared\n`);
  process.exit(2);
}
const socketPath = resolve(values.socket ?? process.env.UNAGENT_SOCKET ?? join(process.env.UNAGENT_HOME ?? join(process.env.HOME ?? '', '.unAgent'), 'daemon.sock'));
const serverEntry = values.entry ?? process.env.UNAGENT_DAEMON_ENTRY ?? defaultEntry;
if (!existsSync(serverEntry)) {
  process.stderr.write(`app-server entry not found: ${serverEntry}\n`);
  process.exit(1);
}

const startEphemeral = async (): Promise<void> => {
  writeProgress({ stage: 'starting-app-server', percent: 30, message: 'Starting local runtime' });
  const code = await bridgeStdioToChild({
    command: process.env.UNAGENT_NODE || process.execPath,
    args: [serverEntry, '--stdio'],
    env: process.env,
  });
  process.exit(code ?? 0);
};

if (mode === 'stdio') {
  await startEphemeral();
} else {
  writeProgress({ stage: 'checking-shared-daemon', percent: 10, message: 'Checking shared runtime' });
  const alive = await canConnect(socketPath).catch(() => false);
  if (alive) {
    writeProgress({ stage: 'connected-shared-daemon', percent: 100, message: 'Connected to shared runtime' });
    try {
      await bridgeStdioToSocket(socketPath);
    } catch (error) {
      process.stderr.write(`proxy bridge failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
  } else if (mode === 'shared') {
    process.stderr.write(`shared daemon is not reachable at ${socketPath}; start it with unagent daemon start\n`);
    process.exit(1);
  } else {
    writeProgress({ stage: 'starting-ephemeral', percent: 25, message: 'No shared daemon; starting local runtime' });
    await startEphemeral();
  }
}
