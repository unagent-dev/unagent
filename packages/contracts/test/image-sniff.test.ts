import { describe, expect, it } from 'vitest';
import { imageMediaTypeFromExtension, sniffImageMediaType } from '../src/index.ts';

const png = (): Uint8Array => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const jpeg = (): Uint8Array => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const gif87 = (): Uint8Array => new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 1, 2]);
const gif89 = (): Uint8Array => new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 2]);
const webp = (): Uint8Array => new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]);

describe('sniffImageMediaType', () => {
  it('sniffs every supported magic signature', () => {
    expect(sniffImageMediaType(png())).toBe('image/png');
    expect(sniffImageMediaType(jpeg())).toBe('image/jpeg');
    expect(sniffImageMediaType(gif87())).toBe('image/gif');
    expect(sniffImageMediaType(gif89())).toBe('image/gif');
    expect(sniffImageMediaType(webp())).toBe('image/webp');
  });

  it('returns null for non-image and truncated headers', () => {
    expect(sniffImageMediaType(new Uint8Array([0, 1, 2, 3]))).toBeNull();
    expect(sniffImageMediaType(new TextEncoder().encode('not an image'))).toBeNull();
    expect(sniffImageMediaType(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    expect(sniffImageMediaType(new Uint8Array([0xff, 0xd8]))).toBeNull();
    expect(sniffImageMediaType(new Uint8Array())).toBeNull();
  });
});

describe('imageMediaTypeFromExtension', () => {
  it('maps supported extensions case-insensitively', () => {
    expect(imageMediaTypeFromExtension('a.png')).toBe('image/png');
    expect(imageMediaTypeFromExtension('A.JPG')).toBe('image/jpeg');
    expect(imageMediaTypeFromExtension('a.jpeg')).toBe('image/jpeg');
    expect(imageMediaTypeFromExtension('a.gif')).toBe('image/gif');
    expect(imageMediaTypeFromExtension('a.WEBP')).toBe('image/webp');
  });

  it('handles directories and separators', () => {
    expect(imageMediaTypeFromExtension('dir/sub/photo.PNG')).toBe('image/png');
    expect(imageMediaTypeFromExtension('dir\\sub\\photo.jpg')).toBe('image/jpeg');
  });

  it('returns null for unknown or missing extensions', () => {
    expect(imageMediaTypeFromExtension('a.txt')).toBeNull();
    expect(imageMediaTypeFromExtension('a')).toBeNull();
    expect(imageMediaTypeFromExtension('.png')).toBe('image/png');
  });
});
