import { describe, expect, it } from 'vitest';
import { deriveMessages } from '../src/history.ts';
import type { SessionEvent, ToolImageRef } from '../src/index.ts';

const imageRef = (overrides: Partial<ToolImageRef> = {}): ToolImageRef => ({
  kind: 'image',
  mediaType: 'image/png',
  locator: `blob:${'b'.repeat(64)}`,
  sha256: 'b'.repeat(64),
  size: 1234,
  ...overrides,
});

const toolResultEvent = (result: Extract<SessionEvent, { type: 'tool/result' }>['result']): SessionEvent =>
  ({
    seq: 3,
    at: 3,
    sessionId: 's1',
    type: 'tool/result',
    callId: 'call_1',
    result,
  }) as SessionEvent;

describe('deriveMessages tool images', () => {
  it('projects image-bearing ok results as text + locator-only image blocks', () => {
    const messages = deriveMessages([
      toolResultEvent({
        status: 'ok',
        output: 'Read image "x.png" (image/png, 1234 bytes); image attached.',
        images: [imageRef({ original: imageRef({ locator: 'blob:archival-only', mediaType: 'image/jpeg' }) })],
      }),
    ]);
    expect(messages).toEqual([
      {
        role: 'tool',
        callId: 'call_1',
        content: [
          { type: 'text', text: 'Read image "x.png" (image/png, 1234 bytes); image attached.' },
          { type: 'image', mediaType: 'image/png', locator: `blob:${'b'.repeat(64)}`, sha256: 'b'.repeat(64) },
        ],
      },
    ]);
  });

  it('keeps string content for results without images, including truncation text', () => {
    const plain = deriveMessages([toolResultEvent({ status: 'ok', output: 'hello' })]);
    expect(plain).toEqual([{ role: 'tool', callId: 'call_1', content: 'hello' }]);

    const truncated = deriveMessages([
      toolResultEvent({ status: 'ok', output: 'head', truncated: { locator: 'blob:abc', totalChars: 999 } }),
    ]);
    expect(truncated[0]).toEqual({
      role: 'tool',
      callId: 'call_1',
      content: 'head\n[output truncated: 999 chars total]',
    });
  });

  it('never attaches images to error results', () => {
    const messages = deriveMessages([toolResultEvent({ status: 'error', code: 'failed', message: 'boom' })]);
    expect(messages).toEqual([{ role: 'tool', callId: 'call_1', content: '[error:failed] boom' }]);
  });
});
