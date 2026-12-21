import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asCallId, asSessionId, asTurnId, type ExecContext, type FsCapability, type ToolImageRef } from '@unagent/contracts';
import { createLocalWorkspace } from '@unagent/plugin-workspace-local';
import { afterEach, describe, expect, it } from 'vitest';
import { readFileTool } from '../src/index.ts';

// A real 1x1 transparent PNG; only the header is sniffed, but the bytes are valid PNG.
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface Harness {
  dir: string;
  ctx: ExecContext;
  stored: { mediaType: string; bytes: Uint8Array }[];
}

const makeHarness = async (): Promise<Harness> => {
  const dir = await mkdtemp(join(tmpdir(), 'unagent-read-image-'));
  const workspace = await createLocalWorkspace().open(dir);
  const stored: Harness['stored'] = [];
  const storeImage: ExecContext['storeImage'] = async ({ mediaType, bytes }) => {
    stored.push({ mediaType, bytes });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const ref: ToolImageRef = { kind: 'image', mediaType, locator: `blob:${sha256}`, sha256, size: bytes.length };
    return ref;
  };
  const ctx: ExecContext = {
    sessionId: asSessionId('s'),
    turnId: asTurnId('t'),
    callId: asCallId('c'),
    cwd: dir,
    signal: new AbortController().signal,
    fs: workspace.fs,
    shell: workspace.shell,
    storeImage,
  };
  return { dir, ctx, stored };
};

const cleanup: string[] = [];
afterEach(async () => {
  for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true, force: true });
});

const runRead = (ctx: ExecContext, path: string, extra: Record<string, unknown> = {}) =>
  readFileTool.execute({ path, ...extra }, ctx);

describe('read_file images with real workspace-local fs', () => {
  it('returns an image ref and a text description for a PNG', async () => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);
    await writeFile(join(harness.dir, 'pixel.png'), PNG_1X1);

    const result = await runRead(harness.ctx, 'pixel.png');

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('expected ok');
    expect(result.output).toBe(`Read image "pixel.png" (image/png, ${PNG_1X1.length} bytes); image attached.`);
    expect(result.images).toHaveLength(1);
    const image = result.images?.[0];
    expect(image).toMatchObject({ kind: 'image', mediaType: 'image/png', size: PNG_1X1.length });
    expect(image?.locator).toBe(`blob:${image?.sha256}`);
    expect(harness.stored).toHaveLength(1);
    expect(harness.stored[0]?.mediaType).toBe('image/png');
    expect(Buffer.from(harness.stored[0]?.bytes ?? []).equals(PNG_1X1)).toBe(true);
  });

  it('keeps the text path (including offset/limit) unchanged', async () => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);
    await writeFile(join(harness.dir, 'a.txt'), 'l1\nl2\nl3\n');

    expect(await runRead(harness.ctx, 'a.txt')).toEqual({ status: 'ok', output: 'l1\nl2\nl3\n' });
    expect(await runRead(harness.ctx, 'a.txt', { offset: 2, limit: 1 })).toEqual({ status: 'ok', output: 'l2' });
  });

  it('rejects an image extension whose magic bytes are not a supported image', async () => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);
    await writeFile(join(harness.dir, 'fake.png'), 'this is plain text, not an image');

    const result = await runRead(harness.ctx, 'fake.png');
    expect(result).toMatchObject({ status: 'error', code: 'failed' });
    if (result.status === 'error') expect(result.message).toMatch(/not a supported image/);
    expect(harness.stored).toHaveLength(0);
  });

  it('rejects images over MAX_IMAGE_BYTES', async () => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);
    const oversized = Buffer.concat([PNG_HEADER, Buffer.alloc(20 * 1024 * 1024 + 1 - PNG_HEADER.length)]);
    await writeFile(join(harness.dir, 'big.png'), oversized);

    const result = await runRead(harness.ctx, 'big.png');
    expect(result).toMatchObject({ status: 'error', code: 'failed' });
    if (result.status === 'error') expect(result.message).toMatch(/exceeding the 20971520 byte limit/);
    expect(harness.stored).toHaveLength(0);
  });

  it('sniffs image bytes behind a generic .bin extension (Feishu image cache)', async () => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);
    await writeFile(join(harness.dir, 'image-abc-image.bin'), PNG_1X1);

    const result = await runRead(harness.ctx, 'image-abc-image.bin');
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('expected ok');
    expect(result.images).toHaveLength(1);
    expect(result.images?.[0]).toMatchObject({ kind: 'image', mediaType: 'image/png' });
    expect(harness.stored[0]?.mediaType).toBe('image/png');
  });

  it('keeps a non-image generic .bin file on the text path', async () => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);
    await writeFile(join(harness.dir, 'data.bin'), 'plain binary-ish text');

    const result = await runRead(harness.ctx, 'data.bin');
    expect(result).toEqual({ status: 'ok', output: 'plain binary-ish text' });
    expect(harness.stored).toHaveLength(0);
  });

  it('fails clearly when the workspace lacks readBytes', async () => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);
    await writeFile(join(harness.dir, 'x.png'), PNG_1X1);
    const fs: FsCapability = {
      resolve: harness.ctx.fs.resolve,
      readText: harness.ctx.fs.readText,
      writeText: harness.ctx.fs.writeText,
      glob: harness.ctx.fs.glob,
    };
    const ctx: ExecContext = { ...harness.ctx, fs };

    const result = await runRead(ctx, 'x.png');
    expect(result).toMatchObject({ status: 'error', code: 'failed' });
    if (result.status === 'error') expect(result.message).toMatch(/does not support binary file reads/);
  });

  it('fails clearly when storeImage is unavailable', async () => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);
    await writeFile(join(harness.dir, 'x.png'), PNG_1X1);
    const ctx: ExecContext = { ...harness.ctx, storeImage: undefined };

    const result = await runRead(ctx, 'x.png');
    expect(result).toMatchObject({ status: 'error', code: 'failed' });
    if (result.status === 'error') expect(result.message).toMatch(/image storage is not available/);
  });

  it('keeps workspace path escape protection for images', async () => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);

    const result = await runRead(harness.ctx, '../outside.png');
    expect(result).toMatchObject({ status: 'error', code: 'failed' });
    if (result.status === 'error') expect(result.message).toMatch(/outside the workspace/);
  });
});
