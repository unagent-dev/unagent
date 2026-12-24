import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { asCallId, asSessionId, type ModelEvent, type ModelRequest } from '@unagent/contracts';

import { accountIdFromToken, defaultCodexAuthPath, refreshCodexToken, resolveCodexAuth } from '../src/codex-auth.ts';
import { buildCodexBody } from '../src/codex-messages.ts';
import { CodexSubscriptionProvider } from '../src/provider.ts';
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
      sessionId: asSessionId('session-cache-1'),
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
    expect(body.prompt_cache_key).toBe('session-cache-1');
    expect(body.reasoning).toEqual({ summary: 'auto' });
    expect((body.input as Array<{ type: string }>).map((i) => i.type)).toEqual(['message', 'function_call', 'function_call_output']);
    expect((body.tools as unknown[]).length).toBe(1);
  });

  it('does not send a cache key for synthetic requests without a session', () => {
    const body = buildCodexBody({
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    }, { model: 'demo-1.2' });
    expect(body).not.toHaveProperty('prompt_cache_key');
  });

  it('keeps the selected effort alongside requested reasoning summaries', () => {
    const body = buildCodexBody({
      system: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      reasoningEffort: 'xhigh',
    }, { model: 'demo-1.2' });
    expect(body.reasoning).toEqual({ summary: 'auto', effort: 'xhigh' });
  });
});

describe('function_call_output request body', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPQTLzcAAAD8gHeVOvN9gAAAABJRU5ErkJggg=='; // decodable 1x1 RGBA PNG
  const callId = asCallId('call_1');
  const image = { type: 'image', mediaType: 'image/png', locator: 'blob:test', sha256: 'test' } as const;
  const text = { type: 'text', text: 'caption' } as const;
  const input = (messages: ModelRequest['messages']) => buildCodexBody({ system: '', messages, tools: [] }, { model: 'test' }).input;

  it('preserves string outputs and sends ordered parts for tool results with images', () => {
    const item = { role: 'tool', callId } as const;
    const output = { type: 'function_call_output', call_id: callId };
    expect(input([
      { ...item, content: 'ok' },
      { ...item, content: [text, text] },
      { ...item, content: [text, { ...image, data: png }, text] },
    ])).toEqual([
      { ...output, output: 'ok' },
      { ...output, output: 'caption\ncaption' },
      { ...output, output: [
        { type: 'input_text', text: 'caption' },
        { type: 'input_image', image_url: `data:image/png;base64,${png}` },
        { type: 'input_text', text: 'caption' },
      ] },
    ]);
  });

  it('rejects unresolved tool images', () => {
    for (const block of [image, { ...image, data: '' }]) {
      expect(() => input([{ role: 'tool', callId, content: [block] }])).toThrow(/no resolved base64 data/);
    }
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
  it('preserves an explicit zero cache read so the hit-rate denominator includes the request', () => {
    const state = createCodexStreamState();
    mapCodexEvent({
      type: 'response.completed',
      response: { status: 'completed', usage: { input_tokens: 2048, output_tokens: 20, input_tokens_details: { cached_tokens: 0 } } },
    }, state);
    const usage = closingEvents(state).find((event) => event.type === 'usage');
    expect(usage).toMatchObject({ type: 'usage', input: 2048, output: 20, cached: 0 });
  });

  it('omits cache reporting when the provider does not return cache details', () => {
    const state = createCodexStreamState();
    mapCodexEvent({
      type: 'response.completed',
      response: { status: 'completed', usage: { input_tokens: 2048, output_tokens: 20 } },
    }, state);
    const usage = closingEvents(state).find((event) => event.type === 'usage');
    expect(usage).toEqual({ type: 'usage', input: 2048, output: 20 });
  });

  it('correlates argument deltas by item id while emitting the kernel call id', () => {
    const state = createCodexStreamState();
    const events: ModelEvent[] = [];
    events.push(...mapCodexEvent({
      type: 'response.output_item.added',
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'shell', arguments: '' },
    }, state));
    events.push(...mapCodexEvent({
      type: 'response.function_call_arguments.delta',
      item_id: 'fc_1',
      delta: '{"command":"ls"}',
    }, state));
    events.push(...mapCodexEvent({
      type: 'response.output_item.done',
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'shell' },
    }, state));
    const tool = events.find((event) => event.type === 'tool.call') as { id: string; args: unknown };
    expect(tool.id).toBe('call_1');
    expect(tool.args).toEqual({ command: 'ls' });
  });

  it('maps streamed reasoning summary text', () => {
    const state = createCodexStreamState();
    const events = [
      ...mapCodexEvent({ type: 'response.reasoning_summary_text.delta', delta: 'Checking ' }, state),
      ...mapCodexEvent({ type: 'response.reasoning_summary_text.delta', delta: 'the result' }, state),
    ];
    expect(events.filter((event) => event.type === 'reasoning.delta').map((event) => (event as { text: string }).text).join('')).toBe('Checking the result');
  });

  it('finishes a plain completion as stop', () => {
    const state = createCodexStreamState();
    mapCodexEvent({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } }, state);
    const close = closingEvents(state);
    expect(close[close.length - 1]).toMatchObject({ type: 'finish', reason: 'stop' });
  });
});

describe('codex provider cache routing', () => {
  it('sends the same session cache key and routing headers across requests', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-cache-'));
    dirs.push(dir);
    const authFile = join(dir, 'auth.json');
    const token = jwt({
      exp: Math.floor(Date.now() / 1000) + 3600,
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' },
    });
    await writeFile(authFile, JSON.stringify({ tokens: { access_token: token, refresh_token: 'r', account_id: 'acct-1' } }));
    const sse = `data: ${JSON.stringify({
      type: 'response.completed',
      response: { status: 'completed', usage: { input_tokens: 2048, output_tokens: 12, input_tokens_details: { cached_tokens: 0 } } },
    })}\n\n`;
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const provider = new CodexSubscriptionProvider({
      model: 'gpt-test',
      baseUrl: 'https://codex.example',
      authFile,
      persistAuth: false,
      fetch: fetchMock as unknown as typeof fetch,
    });
    const request: ModelRequest = {
      system: 'sys',
      sessionId: asSessionId('stable-session'),
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const events: ModelEvent[] = [];
      for await (const event of provider.stream(request, new AbortController().signal)) events.push(event);
      expect(events.some((event) => event.type === 'usage' && event.cached === 0)).toBe(true);
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      const init = call[1] as RequestInit;
      const headers = new Headers(init.headers);
      expect(headers.get('session-id')).toBe('stable-session');
      expect(headers.get('thread-id')).toBe('stable-session');
      expect(JSON.parse(String(init.body)).prompt_cache_key).toBe('stable-session');
    }
  });
});
