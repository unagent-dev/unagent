import { createHash } from 'node:crypto';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asCallId, asSessionId, asTurnId, type ExecContext, type FsCapability, type ToolImageRef } from '@unagent/contracts';
import { createLocalWorkspace } from '@unagent/plugin-workspace-local';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileTool } from '../src/index.ts';

// A decodable 1x1 RGBA PNG.
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPQTLzcAAAD8gHeVOvN9gAAAABJRU5ErkJggg==',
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

  it('does not re-encode a small PNG at exactly 2000 px', async () => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);
    const bytes = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#cdf' } }).png().toBuffer();
    await writeFile(join(harness.dir, 'edge.png'), bytes);
    const result = await runRead(harness.ctx, 'edge.png');
    expect(result).toMatchObject({ status: 'ok', images: [{ sha256: createHash('sha256').update(bytes).digest('hex') }] });
    expect(harness.stored).toHaveLength(1);
  });

  it.each(['gif', 'jpeg', 'webp'] as const)('keeps small %s images byte-for-byte', async (format) => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);
    const bytes = await sharp(PNG_1X1).toFormat(format).toBuffer();
    await writeFile(join(harness.dir, `pixel.${format}`), bytes);
    const result = await runRead(harness.ctx, `pixel.${format}`);
    expect(result).toMatchObject({ status: 'ok', images: [{ mediaType: `image/${format}`, size: bytes.length }] });
    expect(harness.stored).toHaveLength(1);
    expect(Buffer.from(harness.stored[0]!.bytes)).toEqual(bytes);
  });

  it.each([
    [2001, 1000, 2000, 1000, '1.00'],
    [3840, 2160, 2000, 1125, '1.92'],
    [800, 6000, 267, 2000, '3.00'],
  ] as const)('fits %ix%i to the display bounds and archives the full-size PNG', async (w, h, dw, dh, scale) => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);
    const source = await sharp({ create: { width: w, height: h, channels: 3, background: '#cdf' } }).png().toBuffer();
    await writeFile(join(harness.dir, 'screen.png'), source);
    const result = await runRead(harness.ctx, 'screen.png');
    expect(result).toMatchObject({
      status: 'ok', images: [{ mediaType: 'image/png', original: { sha256: createHash('sha256').update(source).digest('hex') } }],
      output: expect.stringContaining(`original ${w}x${h}, displayed at ${dw}x${dh}. Multiply coordinates by ${scale}`),
    });
    const display = harness.stored[0]!.bytes;
    expect(await sharp(display).metadata()).toMatchObject({ width: dw, height: dh, format: 'png' });
  });

  it('fits a high-entropy 3072x2400 PNG into a decodable 2000x1563 JPEG', async () => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);
    const raw = Buffer.alloc(3072 * 2400 * 3);
    let seed = 357;
    for (let i = 0; i < raw.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      raw[i] = seed >>> 24;
    }
    const source = await sharp(raw, { raw: { width: 3072, height: 2400, channels: 3 } }).png().toBuffer();
    await writeFile(join(harness.dir, 'photo.png'), source);
    expect(await runRead(harness.ctx, 'photo.png')).toMatchObject({
      status: 'ok', images: [{ mediaType: 'image/jpeg', original: { mediaType: 'image/png', size: source.length } }],
      output: expect.stringContaining('Multiply coordinates by 1.54'),
    });
    const display = harness.stored[0]!.bytes;
    expect(display.length).toBeLessThanOrEqual(512000);
    expect(await sharp(display).metadata()).toMatchObject({ width: 2000, height: 1563, format: 'jpeg' });
    expect((await sharp(display).raw().toBuffer()).length).toBe(2000 * 1563 * 3);
  });

  it.each([[512000, 'image/png'], [512001, 'image/jpeg'], [3932160, 'image/jpeg'], [3932161, 'image/png']] as const)(
    'uses the display and re-encoding thresholds for a %i-byte small image', async (size, mediaType) => {
      const harness = await makeHarness();
      cleanup.push(harness.dir);
      const path = join(harness.dir, 'padded.png');
      await writeFile(path, PNG_1X1);
      await truncate(path, size);
      expect(await runRead(harness.ctx, path)).toMatchObject({ status: 'ok', images: [{ mediaType }] });
    },
  );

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

  it('accepts a local image exactly 128 MiB in size', async () => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);
    const path = join(harness.dir, 'at-limit.png');
    await writeFile(path, PNG_1X1);
    await truncate(path, 128 * 1024 * 1024);

    const result = await runRead(harness.ctx, path);
    expect(result).toMatchObject({ status: 'ok', images: [{ original: { size: 134217728, mediaType: 'image/png' } }] });
  });

  it.each(['large.png', 'cached'])('rejects %s one byte over the limit without reading its payload', async (name) => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);
    const path = join(harness.dir, name);
    await writeFile(path, PNG_HEADER);
    await truncate(path, 128 * 1024 * 1024 + 1);
    const readBytes = vi.fn(async () => { throw new Error('unexpected full read'); });
    const ctx = { ...harness.ctx, fs: { ...harness.ctx.fs, readBytes } };

    const result = await runRead(ctx, name);
    expect(result).toMatchObject({ status: 'error', message: expect.stringContaining('134217729 bytes') });
    expect(readBytes).not.toHaveBeenCalled();
    expect(harness.stored).toHaveLength(0);
  });

  it('still recognizes an extensionless PNG', async () => {
    const harness = await makeHarness();
    cleanup.push(harness.dir);
    await writeFile(join(harness.dir, 'noext'), PNG_1X1);
    expect(await runRead(harness.ctx, 'noext')).toMatchObject({ status: 'ok', images: [{ mediaType: 'image/png' }] });
  });

  it.each([['cache.bin', PNG_1X1], ['plain.bin', 'synthetic text'], ['cache.DAT', PNG_1X1]] as const)(
    'rejects %s by binary extension rather than attaching its contents', async (name, contents) => {
      const harness = await makeHarness();
      cleanup.push(harness.dir);
      await writeFile(join(harness.dir, name), contents);
      expect(await runRead(harness.ctx, name)).toMatchObject({ status: 'error', message: expect.stringContaining('binary') });
      expect(harness.stored).toHaveLength(0);
    },
  );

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
