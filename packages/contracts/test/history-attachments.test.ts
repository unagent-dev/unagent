import { describe, expect, it } from 'vitest';
import { deriveMessages } from '../src/history.ts';
import type { ImageAttachment, SessionEvent } from '../src/index.ts';

const image = (): ImageAttachment => ({
  kind: 'image',
  id: 'att_1',
  mediaType: 'image/png',
  sha256: 'a'.repeat(64),
  size: 8,
  locator: `blob:${'a'.repeat(64)}`,
});

const inputEvent = (overrides: Partial<Extract<SessionEvent, { type: 'input/accepted' }>> = {}): SessionEvent =>
  ({
    seq: 1,
    at: 1,
    sessionId: 's1',
    type: 'input/accepted',
    inputId: 'in1',
    text: 'describe',
    source: 'local',
    ...overrides,
  }) as SessionEvent;

const started = (): SessionEvent =>
  ({ seq: 2, at: 2, sessionId: 's1', type: 'turn/started', turnId: 't1', inputIds: ['in1'] }) as SessionEvent;

describe('deriveMessages image attachments', () => {
  it('keeps text-only user content as a plain string', () => {
    const messages = deriveMessages([inputEvent({ attachments: undefined }), started()]);
    expect(messages).toEqual([{ role: 'user', content: 'describe' }]);
  });

  it('builds ordered text + image blocks from attachments', () => {
    const messages = deriveMessages([inputEvent({ attachments: [image()] }), started()]);
    expect(messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe' },
          { type: 'image', mediaType: 'image/png', locator: `blob:${'a'.repeat(64)}`, sha256: 'a'.repeat(64) },
        ],
      },
    ]);
  });

  it('produces image-only blocks without an empty text part', () => {
    const messages = deriveMessages([inputEvent({ text: '', attachments: [image()] }), started()]);
    expect(messages[0]).toEqual({
      role: 'user',
      content: [{ type: 'image', mediaType: 'image/png', locator: `blob:${'a'.repeat(64)}`, sha256: 'a'.repeat(64) }],
    });
  });

  it('prepends the steer envelope to the text block', () => {
    const steered = {
      seq: 2, at: 2, sessionId: 's1', type: 'turn/steered', turnId: 't1', inputIds: ['in1'],
    } as SessionEvent;
    const messages = deriveMessages([inputEvent({ intent: 'steer', attachments: [image()] }), steered]);
    expect(messages[0]?.role).toBe('user');
    const content = messages[0]?.content;
    expect(Array.isArray(content)).toBe(true);
    if (!Array.isArray(content)) throw new Error('expected blocks');
    expect(content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('运行中补充') });
    expect(content[1]).toMatchObject({ type: 'image' });
  });
});
