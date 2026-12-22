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
