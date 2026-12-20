import { describe, expect, it } from 'vitest';
import {
  IMAGE_MEDIA_TYPES,
  MAX_IMAGES_PER_INPUT,
  inputToBlocks,
  userContentToBlocks,
  userContentToText,
  type ImageAttachment,
} from '../src/index.ts';

const attachment = (overrides: Partial<ImageAttachment> = {}): ImageAttachment => ({
  kind: 'image',
  id: 'att_1',
  mediaType: 'image/png',
  sha256: 'a'.repeat(64),
  size: 16,
  locator: `blob:${'a'.repeat(64)}`,
  ...overrides,
});

describe('userContentToBlocks', () => {
  it('wraps a plain string as one text block', () => {
    expect(userContentToBlocks('hello')).toEqual([{ type: 'text', text: 'hello' }]);
  });

  it('copies block content without mutating the input', () => {
    const blocks = [
      { type: 'text' as const, text: 'look' },
      { type: 'image' as const, mediaType: 'image/jpeg' as const, locator: 'blob:x', sha256: 'y' },
    ];
    const result = userContentToBlocks(blocks);
    expect(result).toEqual(blocks);
    expect(result[0]).not.toBe(blocks[0]);
  });
});

describe('userContentToText', () => {
  it('returns plain strings unchanged', () => {
    expect(userContentToText('hello')).toBe('hello');
  });

  it('degrades image blocks to a media-type marker and joins blocks', () => {
    const text = userContentToText([
      { type: 'text', text: 'look at this' },
      { type: 'image', mediaType: 'image/webp', locator: 'blob:x', sha256: 'y' },
    ]);
    expect(text).toBe('look at this\n[image image/webp]');
  });

  it('marks every supported media type', () => {
    for (const mediaType of IMAGE_MEDIA_TYPES) {
      expect(userContentToText([{ type: 'image', mediaType, locator: 'blob:x', sha256: 'y' }])).toBe(`[image ${mediaType}]`);
    }
  });
});

describe('inputToBlocks', () => {
  it('returns a text block when there are no attachments', () => {
    expect(inputToBlocks('hi', undefined)).toEqual([{ type: 'text', text: 'hi' }]);
    expect(inputToBlocks('hi', [])).toEqual([{ type: 'text', text: 'hi' }]);
  });

  it('orders text first then image metadata blocks', () => {
    const blocks = inputToBlocks('describe', [attachment()]);
    expect(blocks).toEqual([
      { type: 'text', text: 'describe' },
      { type: 'image', mediaType: 'image/png', locator: `blob:${'a'.repeat(64)}`, sha256: 'a'.repeat(64) },
    ]);
  });

  it('omits an empty text block for image-only input', () => {
    expect(inputToBlocks('', [attachment()])).toEqual([
      { type: 'image', mediaType: 'image/png', locator: `blob:${'a'.repeat(64)}`, sha256: 'a'.repeat(64) },
    ]);
  });

  it('caps the documented attachment count constant', () => {
    expect(MAX_IMAGES_PER_INPUT).toBe(10);
  });
});
