import { describe, expect, it } from 'vitest';
import type { ModelRequest } from '@unagent/contracts';
import { buildBody } from '../src/mapping.ts';

const imageRequest = (): ModelRequest => ({
  system: '',
  tools: [],
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'what is this?' },
        {
          type: 'image',
          mediaType: 'image/png',
          locator: `blob:${'a'.repeat(64)}`,
          sha256: 'a'.repeat(64),
          data: 'QUJD',
        },
      ],
    },
  ],
});

describe('openai-compat image mapping', () => {
  it('maps resolved image blocks to image_url data URLs and keeps text blocks', () => {
    const body = buildBody(imageRequest(), 'gpt-test', false) as { messages: unknown[] };
    expect(body.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
        ],
      },
    ]);
  });

  it('keeps the plain string content path unchanged', () => {
    const request: ModelRequest = { system: '', tools: [], messages: [{ role: 'user', content: 'hello' }] };
    const body = buildBody(request, 'gpt-test', false) as { messages: unknown[] };
    expect(body.messages).toEqual([{ role: 'user', content: 'hello' }]);
  });

  it('throws a contract error for an unresolved image block', () => {
    const request: ModelRequest = {
      system: '',
      tools: [],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', mediaType: 'image/jpeg', locator: 'blob:x', sha256: 'y' },
          ],
        },
      ],
    };
    expect(() => buildBody(request, 'gpt-test', false)).toThrow(/no resolved base64 data/);
  });

  it('includes the system message as a plain string when present', () => {
    const request: ModelRequest = {
      system: 'be helpful',
      tools: [],
      messages: [{ role: 'user', content: 'hi' }],
    };
    const body = buildBody(request, 'gpt-test', false) as { messages: unknown[] };
    expect(body.messages[0]).toEqual({ role: 'system', content: 'be helpful' });
  });
});
