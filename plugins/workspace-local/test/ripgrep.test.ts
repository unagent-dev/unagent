import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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
    if (!(await resolveRgBinary())) return; // environments without rg rely on the JS fallback
    const root = await createTree({ 'src/a.ts': 'const needle = 1;\n', 'src/b.txt': 'nothing here\n' });
    const matches = await searchWithRg({ cwd: root, pattern: 'needle', maxMatches: 20 });
    expect(matches).not.toBeNull();
    expect(matches?.map((m) => m.path)).toEqual(['src/a.ts']);
    expect(matches?.[0]?.line).toBe(1);
  });

  it('returns the first matches by path when there are more than the limit', async () => {
    if (!(await resolveRgBinary())) return;
    const names = Array.from({ length: 400 }, (_, i) => `d${i % 20}/f${String(i).padStart(3, '0')}.txt`);
    const root = await createTree(Object.fromEntries(names.map((name) => [name, 'needle\n'])));
    const search = async (): Promise<string[] | undefined> =>
      (await searchWithRg({ cwd: root, pattern: 'needle', maxMatches: 30 }))?.map((match) => match.path);
    const first = [...names].sort().slice(0, 30);
    for (let run = 0; run < 5; run += 1) expect(await search()).toEqual(first);
  });

  it('keeps the text of lines that are not valid UTF-8', async () => {
    if (!(await resolveRgBinary())) return;
    const root = await createTree({});
    await writeFile(join(root, 'latin1.txt'), Buffer.from('caf\xe9 needle\n', 'latin1'));
    expect(await searchWithRg({ cwd: root, pattern: 'needle' })).toEqual([{ path: 'latin1.txt', line: 1, text: 'caf\ufffd needle' }]);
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

  it('covers hidden files of a git work tree, but not what git ignores', async () => {
    if (!(await resolveRgBinary())) return;
    const root = await createTree({
      '.gitignore': '.config/cache/\n.env\n',
      '.env': 'needle\n',
      '.config/doc.md': 'needle\n',
      '.config/cache/a.md': 'needle\n',
      '.github/workflows/ci.yml': 'needle\n',
      '.git/hooks/note': 'needle\n',
      'src/a.ts': 'needle\n',
    });
    execFileSync('git', ['init', '-q'], { cwd: root });
    const { fs } = await createLocalWorkspace().open(root);
    const found = async (glob?: string): Promise<string[] | undefined> => (await fs.grep?.({ pattern: 'needle', glob }))?.map((match) => match.path);

    expect(await found()).toEqual(['.config/doc.md', '.github/workflows/ci.yml', 'src/a.ts']);
    expect(await found('**/*.yml')).toEqual(['.github/workflows/ci.yml']);
    // Naming a hidden folder is not asking for the ignored files in it.
    expect(await found('.config/**')).toEqual(['.config/doc.md']);
    expect(await fs.glob('.config/**')).toEqual(['.config/doc.md']);
    expect(await fs.glob('**/*.yml')).toEqual(['.github/workflows/ci.yml']);
  });

  it('skips hidden folders outside a git work tree unless they are named', async () => {
    if (!(await resolveRgBinary())) return;
    const root = await createTree({ '.cache/a.txt': 'needle\n', 'b.txt': 'needle\n' });
    const { fs } = await createLocalWorkspace().open(root);
    expect((await fs.grep?.({ pattern: 'needle' }))?.map((match) => match.path)).toEqual(['b.txt']);
    expect((await fs.grep?.({ pattern: 'needle', glob: '.cache/**' }))?.map((match) => match.path)).toEqual(['.cache/a.txt']);
  });

  it('returns an empty list for a missing literal prefix instead of scanning', async () => {
    const root = await createTree({ 'a.ts': 'needle\n' });
    const { fs } = await createLocalWorkspace().open(root);
    const result = await fs.grep?.({ pattern: 'needle', glob: 'does-not-exist/**' });
    expect(result).toEqual([]);
  });

  it('hard-skips node_modules/.git even when the pattern names them explicitly', async () => {
    const root = await createTree({
      'node_modules/pkg/index.js': 'needle in dep\n',
      '.git/config': 'needle in git\n',
      'src/a.ts': 'needle in source\n',
    });
    const { fs } = await createLocalWorkspace().open(root);
    expect(await fs.grep?.({ pattern: 'needle', glob: 'node_modules/**' })).toEqual([]);
    expect(await fs.grep?.({ pattern: 'needle', glob: '.git/**' })).toEqual([]);
    expect(await fs.glob('node_modules/**')).toEqual([]);
    expect(await fs.glob('.git/**')).toEqual([]);
    const normal = await fs.grep?.({ pattern: 'needle' });
    expect(normal?.map((m) => m.path)).toEqual(['src/a.ts']);
  });

  it('does not follow an escaping symlink prefix in confined mode', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'unagent-link-'));
    dirs.push(parent);
    const outside = join(parent, 'outside');
    const workspace = join(parent, 'workspace');
    await mkdir(outside, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await writeFile(join(outside, 'secret.txt'), 'needle-secret\n');
    await symlink(join('..', 'outside'), join(workspace, 'link'));

    const { fs } = await createLocalWorkspace().open(workspace);
    // The rg fast path must refuse the escaping prefix and signal the safe JS fallback.
    expect(await fs.grep?.({ pattern: 'needle-secret', glob: 'link/**' })).toBeNull();
    // The capability glob itself falls back and never lists the sibling file.
    expect(await fs.glob('link/**')).toEqual([]);
  });

  it('normalizes a leading ./ glob prefix', async () => {
    const root = await createTree({ 'src/a.ts': 'needle\n' });
    const { fs } = await createLocalWorkspace().open(root);
    expect(await fs.glob('./**/*.ts')).toEqual(['src/a.ts']);
    const matches = await fs.grep?.({ pattern: 'needle', glob: './**/*.ts' });
    expect(matches?.map((m) => m.path)).toEqual(['src/a.ts']);
  });

  it('matches non-ASCII text with dot patterns', async () => {
    if (!(await resolveRgBinary())) return;
    const root = await createTree({ 'u.txt': '中\n' });
    const { fs } = await createLocalWorkspace().open(root);
    const matches = await fs.grep?.({ pattern: '^.$', glob: 'u.txt' });
    expect(matches?.map((m) => m.path)).toEqual(['u.txt']);
  });

  it('does not leak ignored files through a broad alternative in a brace pattern', async () => {
    const root = await createTree({
      '.gitignore': 'dist/\n.env\n',
      '.env': 'SECRET=1\n',
      'dist/a.js': 'needle\n',
      'src/b.ts': 'needle\n',
    });
    execFileSync('git', ['init', '-q'], { cwd: root });
    const { fs } = await createLocalWorkspace().open(root);
    const files = await fs.glob('{dist/**,**/*}');
    expect(files).not.toContain('.env');
    expect(files).toContain('dist/a.js');
    expect(files).toContain('src/b.ts');
    const secrets = await fs.grep?.({ pattern: 'SECRET', glob: '{dist/**,**/*}' });
    expect(secrets ?? []).toEqual([]);
  });
});
