import { describe, expect, it } from 'vitest';
import { asCallId, type ChatMessage } from '@unagent/contracts';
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

  it('maps tool block content to a tool_result with text and base64 image blocks', () => {
    const history: ChatMessage[] = [
      {
        role: 'tool',
        callId: asCallId('call_1'),
        content: [
          { type: 'text', text: 'Read image "x.png" (image/png, 8 bytes); image attached.' },
          {
            type: 'image',
            mediaType: 'image/png',
            locator: `blob:${'b'.repeat(64)}`,
            sha256: 'b'.repeat(64),
            data: 'QUJD',
          },
        ],
      },
    ];
    expect(toMessages(history)).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_1',
            content: [
              { type: 'text', text: 'Read image "x.png" (image/png, 8 bytes); image attached.' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
            ],
          },
        ],
      },
    ]);
  });

  it('keeps string tool results as strings and still merges consecutive results', () => {
    const history: ChatMessage[] = [
      { role: 'tool', callId: asCallId('c1'), content: 'first' },
      { role: 'tool', callId: asCallId('c2'), content: [{ type: 'text', text: 'second' }] },
    ];
    expect(toMessages(history)).toEqual([
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'c1', content: 'first' },
          { type: 'tool_result', tool_use_id: 'c2', content: [{ type: 'text', text: 'second' }] },
        ],
      },
    ]);
  });

  it('throws for an unresolved tool image block', () => {
    const history: ChatMessage[] = [
      {
        role: 'tool',
        callId: asCallId('call_1'),
        content: [{ type: 'image', mediaType: 'image/jpeg', locator: 'blob:x', sha256: 'y' }],
      },
    ];
    expect(() => toMessages(history)).toThrow(/no resolved base64 data/);
  });
});
