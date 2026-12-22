import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createLocalWorkspace } from '../src/index.ts';
import { resolveRgBinary, searchWithRg } from '../src/ripgrep.ts';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const createTree = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'unagent-rg-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
};

describe('ripgrep backend', () => {
  it('resolves a usable binary', async () => {
    const bin = await resolveRgBinary();
    // The workspace dependency or PATH provides rg in supported environments;
    // the JS fallback covers environments without one.
    if (bin === null) return;
    expect(bin).toMatch(/rg(\.exe)?$/);
  }, 15000);

  it('searches content', async () => {
    const root = await createTree({ 'src/a.ts': 'const needle = 1;\n', 'src/b.txt': 'nothing here\n' });
    const matches = await searchWithRg({ cwd: root, pattern: 'needle', maxMatches: 20 });
    expect(matches).not.toBeNull();
    expect(matches?.map((m) => m.path)).toEqual(['src/a.ts']);
    expect(matches?.[0]?.line).toBe(1);
  });

  it('honors .ignore by default and an explicit prefix overrides it', async () => {
    const bin = await resolveRgBinary();
    if (bin === null) return;
    const root = await createTree({
      '.ignore': 'cache/\n',
      'cache/a.txt': 'needle in cache\n',
      'src/b.ts': 'needle in source\n',
    });
    const { fs } = await createLocalWorkspace().open(root);

    const all = await fs.grep?.({ pattern: 'needle' });
    expect(all?.map((m) => m.path)).toEqual(['src/b.ts']);

    const explicit = await fs.grep?.({ pattern: 'needle', glob: 'cache/**' });
    expect(explicit?.map((m) => m.path)).toEqual(['cache/a.txt']);
  });

  it('returns an empty list for a missing literal prefix instead of scanning', async () => {
    const root = await createTree({ 'a.ts': 'needle\n' });
    const { fs } = await createLocalWorkspace().open(root);
    const result = await fs.grep?.({ pattern: 'needle', glob: 'does-not-exist/**' });
    expect(result).toEqual([]);
  });
});
