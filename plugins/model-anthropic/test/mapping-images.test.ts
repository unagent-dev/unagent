import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '@unagent/contracts';
import { toMessages } from '../src/mapping.ts';

describe('anthropic image mapping', () => {
  it('maps resolved image blocks to base64 image source blocks', () => {
    const history: ChatMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe' },
          {
            type: 'image',
            mediaType: 'image/webp',
            locator: `blob:${'a'.repeat(64)}`,
            sha256: 'a'.repeat(64),
            data: 'QUJD',
          },
        ],
      },
    ];
    expect(toMessages(history)).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe' },
          { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'QUJD' } },
        ],
      },
    ]);
  });

  it('keeps plain string user messages unchanged', () => {
    expect(toMessages([{ role: 'user', content: 'hello' }])).toEqual([{ role: 'user', content: 'hello' }]);
  });

  it('throws for an unresolved image block instead of sending empty data', () => {
    const history: ChatMessage[] = [
      {
        role: 'user',
        content: [{ type: 'image', mediaType: 'image/gif', locator: 'blob:x', sha256: 'y' }],
      },
    ];
    expect(() => toMessages(history)).toThrow(/no resolved base64 data/);
  });
});
