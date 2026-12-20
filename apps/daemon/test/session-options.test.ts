import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsonSchema } from '@unagent/contracts';
import { packagesLocal } from '@unagent/plugin-packages-local';
import { RemoteError } from '@unagent/protocol';
import { FakeModel, callTool, say } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { startTestDaemon, type TestDaemon } from '../../../test/support/daemon.ts';

let daemon: TestDaemon | undefined;
const testCwd = tmpdir();
const tempDirs: string[] = [];

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('session.options host embedding contract', () => {
  it('applies ephemeral systemPrompt on session.create and session.resume without logging it', async () => {
    const firstModel = new FakeModel([say('initial')]);
    daemon = await startTestDaemon({ model: firstModel });
    const raw = await daemon.connect();
    await raw.initialize();

    const created = await raw.client.call('session.create', {
      cwd: testCwd,
      systemPrompt: { append: ['HOST_SECTION_ONE', 'HOST_SECTION_TWO'] },
    });
    expect(JSON.stringify(created.events[0])).not.toContain('HOST_SECTION_ONE');
    await raw.client.call('turn.submit', { sessionId: created.sessionId, text: 'ping' });
    await raw.waitFor('turn/completed');
    expect(firstModel.requests[0]?.system).toContain('HOST_SECTION_ONE');
    expect(firstModel.requests[0]?.system).toContain('HOST_SECTION_TWO');
    await daemon.kernel.sessions.require(created.sessionId).log.flush();
    const store = daemon.store.crashedCopy('process');
    await daemon.stop();

    const secondModel = new FakeModel([say('resumed')]);
    daemon = await startTestDaemon({ model: secondModel, store });
    const next = await daemon.connect();
    await next.initialize();
    await next.client.call('session.resume', {
      sessionId: created.sessionId,
      afterSeq: 0,
      systemPrompt: { replace: 'REPLACED_BASE_PROMPT', append: ['RESUMED_EXTRA'] },
    });
    await next.client.call('turn.submit', { sessionId: created.sessionId, text: 'again' });
    await next.waitFor('turn/completed');
    expect(secondModel.requests[0]?.system).toContain('REPLACED_BASE_PROMPT\n\nRESUMED_EXTRA');
    expect(secondModel.requests[0]?.system).not.toContain('HOST_SECTION_ONE');
  });

  it('validates session host options strictly at the RPC boundary', async () => {
    daemon = await startTestDaemon({ model: new FakeModel() });
    const raw = await daemon.connect();
    await raw.initialize();

    const badPrompt = await raw.peer.request('session.create', {
      cwd: testCwd,
      systemPrompt: { append: [123] },
    }).catch((cause: unknown) => cause);
    expect((badPrompt as RemoteError).data?.kind).toBe('invalid_params');

    const badName = await raw.peer.request('session.create', {
      cwd: testCwd,
      mcpServers: [{ name: 'bad.name', config: { type: 'stdio', command: 'node', args: [], env: {} } }],
    }).catch((cause: unknown) => cause);
    expect((badName as RemoteError).data?.kind).toBe('invalid_params');

    const dupNames = await raw.peer.request('session.create', {
      cwd: testCwd,
      mcpServers: [
        { name: 'dup', config: { type: 'stdio', command: 'node', args: [], env: {} } },
        { name: 'dup', config: { type: 'stdio', command: 'node', args: [], env: {} } },
      ],
    }).catch((cause: unknown) => cause);
    expect((dupNames as RemoteError).data?.kind).toBe('invalid_params');

    const badUrl = await raw.peer.request('session.create', {
      cwd: testCwd,
      mcpServers: [{ name: 'remote', config: { type: 'http', url: 'ftp://example.test/mcp', headers: {} } }],
    }).catch((cause: unknown) => cause);
    expect((badUrl as RemoteError).data?.kind).toBe('invalid_params');

    const badSkillDir = await raw.peer.request('session.create', {
      cwd: testCwd,
      skillDirs: ['relative/skills'],
    }).catch((cause: unknown) => cause);
    expect((badSkillDir as RemoteError).data?.kind).toBe('invalid_params');
  });

  it('exposes ephemeral session skillDirs in prompt sections and the skill tool without persisting them', async () => {
    const root = await mkdtemp(join(tmpdir(), 'unagent-skill-dirs-'));
    tempDirs.push(root);
    const home = join(root, 'home');
    const skillDir = join(root, 'external-skills', 'ops-guide');
    await mkdir(home, { recursive: true });
    await mkdir(join(skillDir, 'references'), { recursive: true });
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: ops-guide\ndescription: Host maintenance playbook\n---\n\nFollow the host guide.\n',
      'utf8',
    );
    await writeFile(join(skillDir, 'references', 'check.md'), 'CHECK_REF_CONTENT\n', 'utf8');

    const model = new FakeModel([
      callTool('skill', { name: 'ops-guide' }, 'c-skill-1'),
      callTool('skill', { name: 'host:ops-guide', file: 'references/check.md' }, 'c-skill-2'),
      say('skill loaded'),
    ]);
    daemon = await startTestDaemon({
      model,
      extra: [{ plugin: packagesLocal, config: { home } }],
    });
    const raw = await daemon.connect();
    await raw.initialize();

    const created = await raw.client.call('session.create', {
      cwd: testCwd,
      skillDirs: [join(root, 'external-skills')],
    });
    expect(JSON.stringify(created.events[0])).not.toContain('external-skills');

    await raw.client.call('turn.submit', { sessionId: created.sessionId, text: 'load ops guide' });
    await raw.waitFor('turn/completed');

    expect(model.requests[0]?.system).toContain('host:ops-guide: Host maintenance playbook');
    const results = raw.events.filter((e) => e.type === 'tool/result');
    expect(results[0]).toMatchObject({ result: { status: 'ok', output: expect.stringContaining('Follow the host guide.') } });
    expect(results[1]).toMatchObject({ result: { status: 'ok', output: 'CHECK_REF_CONTENT\n' } });
  });

  it('advertises session.hostControls and validates ephemeral approval/disabledTools', async () => {
    daemon = await startTestDaemon({ model: new FakeModel([say('ok')]) });
    const raw = await daemon.connect();
    const init = (await raw.initialize()) as { capabilities?: string[] };
    expect(init.capabilities).toContain('session.hostControls');

    const created = await raw.client.call('session.create', {
      cwd: testCwd,
      approval: { mode: 'allow-all', allowTools: ['shell'], denyTools: ['rm'] },
      disabledTools: ['ask_human'],
    });
    expect(created.sessionId).toBeTruthy();

    await expect(
      raw.client.call('session.create', {
        cwd: testCwd,
        approval: { mode: 'bogus' as 'allow-all' },
      }),
    ).rejects.toBeInstanceOf(RemoteError);
    await expect(
      raw.client.call('session.create', { cwd: testCwd, disabledTools: 'ask_human' as unknown as string[] }),
    ).rejects.toBeInstanceOf(RemoteError);
    await expect(
      raw.client.call('session.create', { cwd: testCwd, disabledTools: [''] }),
    ).rejects.toBeInstanceOf(RemoteError);
    await expect(
      raw.client.call('session.create', { cwd: testCwd, model: 123 as unknown as string }),
    ).rejects.toBeInstanceOf(RemoteError);
    await expect(
      raw.client.call('session.create', {
        cwd: testCwd,
        model: { provider: 'p' } as unknown as { provider: string; model: string },
      }),
    ).rejects.toBeInstanceOf(RemoteError);
    await expect(
      raw.client.call('session.create', { cwd: testCwd, reasoningEffort: '' }),
    ).rejects.toBeInstanceOf(RemoteError);
  });

  it('advertises turn.outputSchema, rejects bad schemas, and returns parsed output', async () => {
    daemon = await startTestDaemon({ model: new FakeModel([say('{"answer":"done"}')]) });
    const raw = await daemon.connect();
    const init = (await raw.initialize()) as { capabilities?: string[] };
    expect(init.capabilities).toContain('turn.outputSchema');
    expect(init.capabilities).toContain('image-attachments');

    await expect(
      raw.client.call('session.create', { cwd: testCwd, outputSchema: ['not', 'object'] as unknown as JsonSchema }),
    ).rejects.toBeInstanceOf(RemoteError);
    await expect(
      raw.client.call('session.create', { cwd: testCwd, outputSchema: 'nope' as unknown as JsonSchema }),
    ).rejects.toBeInstanceOf(RemoteError);

    const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
    const created = await raw.client.call('session.create', { cwd: testCwd, outputSchema: schema });
    await raw.client.call('turn.submit', { sessionId: created.sessionId, text: 'go' });
    const completed = await raw.waitFor('turn/completed');
    if (completed.type !== 'turn/completed') throw new Error('expected turn/completed');
    expect(completed.outcome.status).toBe('completed');
    if (completed.outcome.status !== 'completed') throw new Error('not completed');
    expect(completed.outcome.output).toEqual({ answer: 'done' });
    expect(completed.outcome.structured).toMatchObject({ attempts: 1, repaired: 0 });
  });

  it('accepts a per-turn outputSchema on turn.submit', async () => {
    daemon = await startTestDaemon({ model: new FakeModel([say('{"ok":true}')]) });
    const raw = await daemon.connect();
    await raw.initialize();
    const created = await raw.client.call('session.create', { cwd: testCwd });
    await raw.client.call('turn.submit', {
      sessionId: created.sessionId,
      text: 'go',
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
    });
    const completed = await raw.waitFor('turn/completed');
    if (completed.type !== 'turn/completed') throw new Error('expected turn/completed');
    expect(completed.outcome.status).toBe('completed');
    if (completed.outcome.status !== 'completed') throw new Error('not completed');
    expect(completed.outcome.output).toEqual({ ok: true });
  });
});
