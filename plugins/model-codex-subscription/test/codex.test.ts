import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { asCallId, type ModelEvent } from '@unagent/contracts';

import { accountIdFromToken, defaultCodexAuthPath, refreshCodexToken, resolveCodexAuth } from '../src/codex-auth.ts';
import { buildCodexBody } from '../src/codex-messages.ts';
import { createCodexStreamState, mapCodexEvent, closingEvents } from '../src/codex-sse.ts';

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
const b64url = (obj: unknown): string => Buffer.from(JSON.stringify(obj)).toString('base64url');
const jwt = (payload: Record<string, unknown>): string => 'h.' + b64url(payload) + '.sig';
const Q = String.fromCharCode(34);

describe('codex-auth paths', () => {
  it('honors CODEX_HOME then ~/.codex', () => {
    expect(defaultCodexAuthPath({ CODEX_HOME: '/tmp/cx' }, '/home/u')).toBe(join('/tmp/cx', 'auth.json'));
    expect(defaultCodexAuthPath({}, '/home/u')).toBe(join('/home/u', '.codex', 'auth.json'));
  });
  it('reads account id from JWT claim', () => {
    const token = jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' } });
    expect(accountIdFromToken(token)).toBe('acct-1');
  });
});

describe('resolveCodexAuth', () => {
  it('uses a fresh token without refreshing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-auth-')); dirs.push(dir);
    const file = join(dir, 'auth.json');
    const token = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, 'https://api.openai.com/auth': { chatgpt_account_id: 'a' } });
    await writeFile(file, JSON.stringify({ tokens: { access_token: token, refresh_token: 'r', account_id: 'acct' } }));
    const fetchMock = vi.fn();
    const auth = await resolveCodexAuth({ authFile: file, fetchImpl: fetchMock as unknown as typeof fetch, persist: false });
    expect(auth.accountId).toBe('acct');
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('refreshes an expired token', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-auth-')); dirs.push(dir);
    const file = join(dir, 'auth.json');
    await writeFile(file, JSON.stringify({ tokens: { access_token: jwt({ exp: 1 }), refresh_token: 'rt' } }));
    const newToken = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, 'https://api.openai.com/auth': { chatgpt_account_id: 'acct2' } });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ access_token: newToken }), { status: 200 }));
    const auth = await resolveCodexAuth({ authFile: file, fetchImpl: fetchMock as unknown as typeof fetch, persist: false });
    expect(auth.accessToken).toBe(newToken);
    expect(auth.accountId).toBe('acct2');
  });
  it('refresh posts the public client id', async () => {
    const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify({ access_token: 't' }), { status: 200 }));
    await refreshCodexToken('r', fetchMock as unknown as typeof fetch);
    const init = (fetchMock.mock.calls[0] as unknown[])[1] as RequestInit;
    expect(String(init.body)).toContain('client_id=app_EMoamEEZ73f0CkXaXp7hrann');
  });
});

describe('codex messages', () => {
  it('maps history and tools to Responses items', () => {
    const body = buildCodexBody({
      system: 'sys',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: '', toolCalls: [{ id: asCallId('c1'), name: 'shell', args: { command: 'ls' } }] },
        { role: 'tool', callId: asCallId('c1'), content: 'ok' },
      ],
      tools: [{ name: 'shell', description: 'run', input: { type: 'object' } }],
    }, { model: 'gpt-5.6-sol' });
    expect(body.instructions).toBe('sys');
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect((body.input as Array<{ type: string }>).map((i) => i.type)).toEqual(['message', 'function_call', 'function_call_output']);
    expect((body.tools as unknown[]).length).toBe(1);
  });
});

describe('codex sse mapping', () => {
  it('aggregates text and a function call, then closes with tool_use + usage', () => {
    const state = createCodexStreamState();
    const ev: ModelEvent[] = [];
    ev.push(...mapCodexEvent({ type: 'response.output_text.delta', delta: 'hel' }, state));
    ev.push(...mapCodexEvent({ type: 'response.output_text.delta', delta: 'lo' }, state));
    ev.push(...mapCodexEvent({ type: 'response.output_item.added', item: { type: 'function_call', call_id: 'c9', name: 'read_file' } }, state));
    const fragment = '{' + Q + 'path' + Q + ':' + Q + 'x' + Q + '}';
    ev.push(...mapCodexEvent({ type: 'response.function_call_arguments.delta', delta: fragment }, state));
    ev.push(...mapCodexEvent({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c9', name: 'read_file', arguments: fragment } }, state));
    ev.push(...mapCodexEvent({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 10, output_tokens: 4 } } }, state));
    const all = [...ev, ...closingEvents(state)];
    expect(all.filter((e) => e.type === 'text.delta').map((e) => (e as { text: string }).text).join('')).toBe('hello');
    const tool = all.find((e) => e.type === 'tool.call') as { args: unknown };
    expect(tool).toMatchObject({ id: 'c9', name: 'read_file', args: { path: 'x' } });
    expect(all.some((e) => e.type === 'usage')).toBe(true);
    expect(all[all.length - 1]).toMatchObject({ type: 'finish', reason: 'tool_use' });
  });
  it('finishes a plain completion as stop', () => {
    const state = createCodexStreamState();
    mapCodexEvent({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } }, state);
    const close = closingEvents(state);
    expect(close[close.length - 1]).toMatchObject({ type: 'finish', reason: 'stop' });
  });
});
