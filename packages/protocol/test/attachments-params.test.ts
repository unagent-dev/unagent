import { MAX_IMAGE_BYTES, MAX_IMAGES_PER_INPUT } from '@unagent/contracts';
import { describe, expect, it } from 'vitest';
import { RpcError } from '../src/errors.ts';
import { readAttachmentPutParams } from '../src/attachment-params.ts';
import { readTurnSubmitParams } from '../src/params.ts';

const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

const expectInvalidParams = (fn: () => unknown): void => {
  try {
    fn();
    throw new Error('expected invalid_params');
  } catch (error) {
    expect(error).toBeInstanceOf(RpcError);
    expect((error as RpcError).data.kind).toBe('invalid_params');
  }
};

describe('readAttachmentPutParams', () => {
  it('accepts valid base64 and returns decoded bytes', () => {
    const result = readAttachmentPutParams({
      sessionId: 'sess_1',
      data: pngBytes.toString('base64'),
      mediaType: 'image/png',
      name: 'shot.png',
    });
    expect(result.sessionId).toBe('sess_1');
    expect(Buffer.from(result.bytes)).toEqual(pngBytes);
    expect(result.mediaType).toBe('image/png');
    expect(result.name).toBe('shot.png');
  });

  it('accepts unpadded base64', () => {
    const data = pngBytes.toString('base64').replace(/=+$/, '');
    const result = readAttachmentPutParams({ sessionId: 's1', data });
    expect(result.bytes.length).toBe(pngBytes.length);
  });

  it('rejects malformed base64', () => {
    expectInvalidParams(() => readAttachmentPutParams({ sessionId: 's1', data: 'not base64!!!' }));
    expectInvalidParams(() => readAttachmentPutParams({ sessionId: 's1', data: '' }));
    expectInvalidParams(() => readAttachmentPutParams({ sessionId: 's1', data: 123 }));
  });

  it('rejects an invalid media type', () => {
    expectInvalidParams(() =>
      readAttachmentPutParams({ sessionId: 's1', data: pngBytes.toString('base64'), mediaType: 'image/bmp' }),
    );
  });

  it('rejects bytes over the decoded size limit', () => {
    const huge = Buffer.alloc(MAX_IMAGE_BYTES + 1, 7);
    expectInvalidParams(() => readAttachmentPutParams({ sessionId: 's1', data: huge.toString('base64') }));
  });

  it('accepts bytes exactly at the limit', () => {
    const atLimit = Buffer.alloc(MAX_IMAGE_BYTES, 7);
    const result = readAttachmentPutParams({ sessionId: 's1', data: atLimit.toString('base64') });
    expect(result.bytes.length).toBe(MAX_IMAGE_BYTES);
  });

  it('rejects a missing/empty session id', () => {
    expectInvalidParams(() => readAttachmentPutParams({ sessionId: '', data: pngBytes.toString('base64') }));
    expectInvalidParams(() => readAttachmentPutParams({ data: pngBytes.toString('base64') }));
  });
});

describe('readTurnSubmitParams attachments', () => {
  const base = { sessionId: 's1', text: 'hello' };

  it('reads and returns valid attachment refs', () => {
    const result = readTurnSubmitParams({ ...base, attachments: [{ id: 'att_1' }, { id: 'att_2' }] });
    expect(result.attachments).toEqual([{ id: 'att_1' }, { id: 'att_2' }]);
  });

  it('allows an empty text when attachments are present (image-only)', () => {
    const result = readTurnSubmitParams({ sessionId: 's1', text: '', attachments: [{ id: 'att_1' }] });
    expect(result.text).toBe('');
    expect(result.attachments).toHaveLength(1);
  });

  it('still rejects empty text without attachments', () => {
    expectInvalidParams(() => readTurnSubmitParams({ sessionId: 's1', text: '' }));
  });

  it('rejects more than the maximum number of images', () => {
    const attachments = Array.from({ length: MAX_IMAGES_PER_INPUT + 1 }, (_, i) => ({ id: `att_${i}` }));
    expectInvalidParams(() => readTurnSubmitParams({ ...base, attachments }));
  });

  it('rejects malformed attachment entries and ids', () => {
    expectInvalidParams(() => readTurnSubmitParams({ ...base, attachments: [{ id: '' }] }));
    expectInvalidParams(() => readTurnSubmitParams({ ...base, attachments: [{ id: 5 }] }));
    expectInvalidParams(() => readTurnSubmitParams({ ...base, attachments: ['att_1'] }));
    expectInvalidParams(() => readTurnSubmitParams({ ...base, attachments: 'nope' }));
  });

  it('ignores unknown fields in the established style', () => {
    const result = readTurnSubmitParams({ ...base, unexpected: true, attachments: [{ id: 'att_1', extra: 1 }] });
    expect(result.sessionId).toBe('s1');
  });
});
