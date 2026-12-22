import type { ExecContext, FsCapability, ToolResult } from '@unagent/contracts';
import { describe, expect, it } from 'vitest';
import { grepTool } from '../src/index.ts';

const contextWith = (fs: Partial<FsCapability>): ExecContext =>
  ({ cwd: '/work', signal: new AbortController().signal, fs } as unknown as ExecContext);

const outputOf = async (fs: Partial<FsCapability>, input: Record<string, unknown>): Promise<string> => {
  const result: ToolResult = await grepTool.execute(input as never, contextWith(fs));
  if (result.status !== 'ok') throw new Error(result.message);
  return result.output as string;
};

describe('grep JS fallback', () => {
  it('scans with glob/readText when fs.grep is absent (minimal FsCapability)', async () => {
    const fs = {
      glob: async () => ['a.txt', 'dir/b.ts'],
      readText: async (path: string) => (path === 'a.txt' ? 'needle here\n' : 'other\n'),
    } as unknown as FsCapability;

    expect(await outputOf(fs, { pattern: 'needle' })).toBe('a.txt:1: needle here');
  });

  it('falls back when the native engine reports it cannot run (null)', async () => {
    const fs = {
      grep: async () => null,
      glob: async () => ['a.txt'],
      readText: async () => 'needle\n',
    } as unknown as FsCapability;

    expect(await outputOf(fs, { pattern: 'needle' })).toBe('a.txt:1: needle');
  });

  it('returns no matches when the native engine ran empty', async () => {
    const fs = {
      grep: async () => [],
      glob: async () => ['a.txt'],
      readText: async () => 'nothing\n',
    } as unknown as FsCapability;

    expect(await outputOf(fs, { pattern: 'needle' })).toBe('no matches');
  });
});
