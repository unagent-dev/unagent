import { describe, expect, it } from 'vitest';
import { asCallId, ModelRequestError, type ChatMessage } from '@unagent/contracts';
import { fail, FakeModel, say } from '@unagent/testkit';
import { buildSummaryRequest, collectSummary } from '../src/summary.ts';
import { capToolMessages } from '../src/project.ts';

const toolImageMessage = (): ChatMessage => ({
  role: 'tool',
  callId: asCallId('call_1'),
  content: [
    { type: 'text', text: 'Read image "x.png" (image/png, 8 bytes); image attached.' },
    { type: 'image', mediaType: 'image/png', locator: 'blob:abc', sha256: 'def' },
  ],
});

describe('buildSummaryRequest image flattening', () => {
  it('flattens tool image blocks to markers without locators', () => {
    const request = buildSummaryRequest([toolImageMessage()]);
    const tool = request.messages[0];
    expect(tool?.role).toBe('tool');
    if (tool?.role !== 'tool') throw new Error('expected tool message');
    expect(typeof tool.content).toBe('string');
    expect(tool.content).toBe('Read image "x.png" (image/png, 8 bytes); image attached.\n[image image/png]');
    expect(tool.content).not.toContain('blob:abc');
  });

  it('flattens user image blocks too', () => {
    const request = buildSummaryRequest([
      { role: 'user', content: [{ type: 'image', mediaType: 'image/webp', locator: 'blob:x', sha256: 'y' }] },
    ]);
    expect(request.messages[0]).toEqual({ role: 'user', content: '[image image/webp]' });
  });
});

describe('capToolMessages with block content', () => {
  it('caps the text block and preserves image blocks', () => {
    const messages = capToolMessages([toolImageMessage()], 12);
    const capped = messages[0];
    expect(capped?.role).toBe('tool');
    if (capped?.role !== 'tool' || typeof capped.content === 'string') throw new Error('expected blocks');
    expect(capped.content).toHaveLength(2);
    expect(capped.content[0]).toMatchObject({ type: 'text' });
    if (capped.content[0]?.type === 'text') expect(capped.content[0].text).toContain('chars trimmed');
    expect(capped.content[1]).toEqual({
      type: 'image',
      mediaType: 'image/png',
      locator: 'blob:abc',
      sha256: 'def',
    });
  });
});

describe('collectSummary', () => {
  it('starts over after a passing model failure', async () => {
    const overloaded = new ModelRequestError('overloaded', { status: 503, transient: true, retryAfterMs: 0 });
    const model = new FakeModel([fail(overloaded, [{ type: 'text.delta', text: 'half a ' }]), say('the summary')]);
    expect(await collectSummary(model, buildSummaryRequest([]), new AbortController().signal)).toBe('the summary');
  });
});
