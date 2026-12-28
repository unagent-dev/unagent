import type { SessionId } from '@unagent/contracts';
import { commandsCore } from '@unagent/plugin-commands-core';
import { FakeModel, say } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { startTestDaemon, type TestDaemon } from '../../../test/support/daemon.ts';

let daemon: TestDaemon | undefined;
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
});

const prints = (result: { actions: { type: string; text?: string }[] }): string[] =>
  result.actions.flatMap((action) => (action.type === 'print' && action.text !== undefined ? [action.text] : []));

describe('/autocompact over the daemon RPC', () => {
  it('lists the command and applies a limit to the session that ran it, existing ones and new ones', async () => {
    daemon = await startTestDaemon({ model: new FakeModel([say('ok')]), extra: [{ plugin: commandsCore }] });
    const raw = await daemon.connect();
    await raw.initialize();
    const first = (await raw.client.call('session.create', { cwd: process.cwd() })).sessionId;
    const second = (await raw.client.call('session.create', { cwd: process.cwd() })).sessionId;
    const commands = (await raw.client.call('command.list', { sessionId: first })).commands.map((command) => command.name);
    expect(commands).toContain('autocompact');

    const set = await raw.client.call('command.run', { sessionId: first, name: 'autocompact', args: '400k' });
    // This daemon is started without a settings file, so the cap is applied but not saved.
    expect(prints(set)[0]).toBe('auto-compact limit set to 400k for this daemon run only (it has no settings file to save to)');
    const limitOf = (sessionId: SessionId): number => daemon?.kernel.sessions.require(sessionId).contextLimit.value ?? -1;
    expect(limitOf(first)).toBe(400_000);
    expect(limitOf(second)).toBe(400_000);
    const created = (await raw.client.call('session.create', { cwd: process.cwd() })).sessionId;
    expect(limitOf(created)).toBe(400_000);
    const snapshot = daemon.kernel.sessions.require(created).log.events.find((event) => event.type === 'session/created');
    expect(snapshot?.type === 'session/created' ? snapshot.runtimeConfig?.autoCompactTokens : undefined).toBe(400_000);

    const shown = await raw.client.call('command.run', { sessionId: first, name: 'autocompact', args: '' });
    expect(prints(shown)[0]).toBe('auto-compact limit: 400k');

    await raw.client.call('command.run', { sessionId: first, name: 'autocompact', args: 'off' });
    expect(limitOf(first)).toBe(1_000_000);
    expect(limitOf(created)).toBe(1_000_000);
  });
});
