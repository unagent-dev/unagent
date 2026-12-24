import { asCallId, type ModelRequest, type ProviderBlocks } from '@unagent/contracts';
import { describe, expect, it } from 'vitest';
import { buildResponsesBody } from '../src/responses-messages.ts';
import { RESPONSES_PROVIDER } from '../src/reasoning.ts';

const MODEL = 'gpt-5-test';

const reasoningItem = {
  id: 'rs_1',
  type: 'reasoning',
  encrypted_content: 'enc-secret',
  summary: [{ type: 'summary_text', text: 'think step' }],
};

const rawReasoning = (model: string, items: unknown[] = [reasoningItem]): ProviderBlocks => ({
  provider: RESPONSES_PROVIDER,
  content: { model, items } as unknown as ProviderBlocks['content'],
});

const assistantWithRaw = (raw: ProviderBlocks | undefined) => ({
  role: 'assistant' as const,
  content: '',
  toolCalls: [{ id: 'call_1' as never, name: 'read_file', args: { path: 'a.ts' } }],
  ...(raw === undefined ? {} : { raw }),
});

const requestWith = (messages: ModelRequest['messages']): ModelRequest =>
  ({ system: 'sys', messages, tools: [], reasoningEffort: null }) as unknown as ModelRequest;

describe('function_call_output request body', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPQTLzcAAAD8gHeVOvN9gAAAABJRU5ErkJggg=='; // decodable 1x1 RGBA PNG
  const callId = asCallId('call_1');
  const image = { type: 'image', mediaType: 'image/png', locator: 'blob:test', sha256: 'test' } as const;
  const text = { type: 'text', text: 'caption' } as const;
  const input = (messages: ModelRequest['messages']) => buildResponsesBody({ system: '', messages, tools: [] }, { model: 'test' }).input;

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

describe('buildResponsesBody reasoning include', () => {
  it('requests encrypted reasoning content by default with store=false', () => {
    const body = buildResponsesBody(requestWith([{ role: 'user', content: 'hi' }]), { model: MODEL });
    expect(body.store).toBe(false);
    expect(body.include).toEqual(['reasoning.encrypted_content']);
  });

  it('omits include when the capability is latched off', () => {
    const body = buildResponsesBody(requestWith([{ role: 'user', content: 'hi' }]), {
      model: MODEL,
      includeEncryptedContent: false,
    });
    expect(body.include).toBeUndefined();
  });
});

describe('buildResponsesBody reasoning raw replay', () => {
  it('places complete reasoning items before function_call and preserves encrypted_content', () => {
    const body = buildResponsesBody(requestWith([assistantWithRaw(rawReasoning(MODEL))]), { model: MODEL });
    const input = body.input as Record<string, unknown>[];
    const reasoningIndex = input.findIndex((item) => item.type === 'reasoning');
    const callIndex = input.findIndex((item) => item.type === 'function_call');
    expect(reasoningIndex).toBeGreaterThanOrEqual(0);
    expect(callIndex).toBeGreaterThan(reasoningIndex);
    expect(input[reasoningIndex]).toMatchObject(reasoningItem);
    expect(input[callIndex]).toMatchObject({ call_id: 'call_1', name: 'read_file' });
  });

  it('orders reasoning before the output message as well', () => {
    const message = {
      role: 'assistant' as const,
      content: 'done',
      toolCalls: [{ id: 'call_1' as never, name: 'x', args: {} }],
      raw: rawReasoning(MODEL),
    };
    const body = buildResponsesBody(requestWith([message]), { model: MODEL });
    const types = (body.input as Record<string, unknown>[]).map((item) => item.type);
    expect(types.indexOf('reasoning')).toBeLessThan(types.indexOf('message'));
    expect(types.indexOf('message')).toBeLessThan(types.indexOf('function_call'));
  });

  it('drops raw from a different provider', () => {
    const body = buildResponsesBody(requestWith([assistantWithRaw({ provider: 'anthropic', content: [] })]), { model: MODEL });
    const input = body.input as Record<string, unknown>[];
    expect(input.some((item) => item.type === 'reasoning')).toBe(false);
    expect(input.some((item) => item.type === 'function_call')).toBe(true);
  });

  it('drops raw from a different model', () => {
    const body = buildResponsesBody(requestWith([assistantWithRaw(rawReasoning('another-model'))]), { model: MODEL });
    const input = body.input as Record<string, unknown>[];
    expect(input.some((item) => item.type === 'reasoning')).toBe(false);
    expect(input.some((item) => item.type === 'function_call')).toBe(true);
  });

  it('drops malformed raw content and non-reasoning items', () => {
    const malformed = [
      { provider: RESPONSES_PROVIDER, content: [] },
      { provider: RESPONSES_PROVIDER, content: { model: MODEL } },
      { provider: RESPONSES_PROVIDER, content: { model: MODEL, items: [{ type: 'function_call' }] } },
      { provider: RESPONSES_PROVIDER, content: { model: MODEL, items: 'nope' } },
    ];
    for (const raw of malformed) {
      const body = buildResponsesBody(requestWith([assistantWithRaw(raw as never)]), { model: MODEL });
      expect((body.input as Record<string, unknown>[]).some((item) => item.type === 'reasoning')).toBe(false);
    }
  });

  it('does not replay raw when replayReasoningRaw is false', () => {
    const body = buildResponsesBody(requestWith([assistantWithRaw(rawReasoning(MODEL))]), {
      model: MODEL,
      replayReasoningRaw: false,
    });
    const input = body.input as Record<string, unknown>[];
    expect(input.some((item) => item.type === 'reasoning')).toBe(false);
    expect(input.some((item) => item.type === 'function_call')).toBe(true);
  });

  it('keeps valid reasoning items from multiple stored blocks', () => {
    const two = [
      { id: 'rs_1', type: 'reasoning', encrypted_content: 'a' },
      { id: 'rs_2', type: 'reasoning', encrypted_content: 'b' },
    ];
    const body = buildResponsesBody(requestWith([assistantWithRaw(rawReasoning(MODEL, two))]), { model: MODEL });
    const reasoning = (body.input as Record<string, unknown>[]).filter((item) => item.type === 'reasoning');
    expect(reasoning.map((item) => item.id)).toEqual(['rs_1', 'rs_2']);
  });
});
