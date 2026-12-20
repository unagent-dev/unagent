import { mkdtemp, symlink, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveInside, resolveInsideAny } from '../src/boundary.ts';

const dirs: string[] = [];
const make = async () => { const d = await mkdtemp(join(tmpdir(), 'ua-roots-')); dirs.push(d); return d; };
afterEach(async () => { await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });

describe('resolveInsideAny additional read roots', () => {
  it('reads inside the workspace and granted roots', async () => {
    const root = await make(); const extra = await make();
    await writeFile(join(root, 'a.txt'), 'a');
    await writeFile(join(extra, 'b.png'), 'png');
    await expect(resolveInsideAny([root, extra], 'a.txt')).resolves.toBe(join(await realpath(root), 'a.txt'));
    await expect(resolveInsideAny([root, extra], join(extra, 'b.png'))).resolves.toBe(await realpath(join(extra, 'b.png')));
  });

  it('rejects paths outside every root', async () => {
    const root = await make(); const extra = await make(); const outside = await make();
    await expect(resolveInsideAny([root, extra], join(outside, 'x'))).rejects.toMatchObject({ code: 'workspace_escape' });
    await expect(resolveInsideAny([root, extra], '../escape')).rejects.toMatchObject({ code: 'workspace_escape' });
  });

  it('rejects a symlink inside a read root pointing outside', async () => {
    const root = await make(); const extra = await make(); const secret = await make();
    await writeFile(join(secret, 'secret.png'), 'x');
    await symlink(join(secret, 'secret.png'), join(extra, 'link.png'));
    await expect(resolveInsideAny([root, extra], join(extra, 'link.png'))).rejects.toMatchObject({ code: 'workspace_escape' });
  });

  it('root-only resolveInside still confines writes to the workspace', async () => {
    const root = await make(); const extra = await make();
    await expect(resolveInside(root, join(extra, 'x'))).rejects.toMatchObject({ code: 'workspace_escape' });
  });
});
