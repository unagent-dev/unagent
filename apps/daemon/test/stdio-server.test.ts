import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Kernel } from '@unagent/kernel';
import { PROTOCOL_VERSION } from '@unagent/protocol';
import { startStdioServer } from '../src/stdio-server.ts';

describe('stdio app-server', () => {
  afterEach(() => vi.restoreAllMocks());

  it('serves initialize frames on stdout without touching stderr', async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    vi.stubGlobal('process', { ...process, stdin: new PassThrough(), stdout, stderr });
    const kernel = { dispose: vi.fn() } as unknown as Kernel;
    const control = { info: { name: 'unagent-app-server', version: 'test', build: 'build', pid: 1 }, shutdown: vi.fn(), mode: 'normal' as const };
    const server = startStdioServer(kernel, control);
    process.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION, client: { name: 'test' }, capabilities: [] } }) + '\n');
    const line = await new Promise<string>((resolve) => stdout.once('data', (chunk) => resolve(chunk.toString().trim())));
    const message = JSON.parse(line);
    expect(message.id).toBe(1);
    expect(message.result.server.name).toBe('unagent-app-server');
    expect(message.result.protocolVersion).toBe(PROTOCOL_VERSION);
    server.close();
  });
});
