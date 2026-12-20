import { describe, expect, it } from 'vitest';
import { readSessionHostOptions } from '../src/params.ts';

describe('allowedReadRoots validation', () => {
  it('accepts absolute roots', () => {
    const host = readSessionHostOptions({ allowedReadRoots: ['/tmp/a', '/var/cache/b'] });
    expect(host?.allowedReadRoots).toEqual(['/tmp/a', '/var/cache/b']);
  });
  it('rejects relative paths', () => {
    expect(() => readSessionHostOptions({ allowedReadRoots: ['relative'] })).toThrow(/absolute/);
  });
  it('rejects non-arrays and too many entries', () => {
    expect(() => readSessionHostOptions({ allowedReadRoots: '/tmp' })).toThrow();
    expect(() => readSessionHostOptions({ allowedReadRoots: Array.from({ length: 33 }, (_, i) => `/tmp/${i}`) })).toThrow(/at most 32/);
  });
  it('omits when absent', () => {
    expect(readSessionHostOptions({})).toBeUndefined();
  });
});
