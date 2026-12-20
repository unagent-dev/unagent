import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Buffer } from 'node:buffer';
import { provideAttachmentReader, SessionAttachmentRegistry, sniffImageMediaType, readImageDimensions } from '@unagent/daemon';
import { RpcError } from '@unagent/protocol';
import { FakeModel, say } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { startTestDaemon, type TestDaemon } from '../../../test/support/daemon.ts';
import type { ImageAttachment, SessionId } from '@unagent/contracts';

const testCwd = realpathSync(tmpdir());

const png = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};

const gif = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(13);
  bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
  const view = new DataView(bytes.buffer);
  view.setUint16(6, width, true);
  view.setUint16(8, height, true);
  return bytes;
};

const jpeg = (width: number, height: number): Uint8Array => {
  // FFD8 + APP0 marker/length/payload, then SOF0 frame with dimensions.
  const bytes = new Uint8Array(4 + 2 + 2 + 14 + 4 + 17);
  let offset = 0;
  bytes[offset++] = 0xff;
  bytes[offset++] = 0xd8;
  bytes[offset++] = 0xff;
  bytes[offset++] = 0xe0;
  bytes[offset++] = 0x00;
  bytes[offset++] = 0x10;
  offset += 14; // APP0 payload
  bytes[offset++] = 0xff;
  bytes[offset++] = 0xc0;
  bytes[offset++] = 0x00;
  bytes[offset++] = 0x11;
  bytes[offset++] = 0x08; // precision
  const view = new DataView(bytes.buffer);
  view.setUint16(offset, height, false);
  offset += 2;
  view.setUint16(offset, width, false);
  return bytes;
};

const webpLossless = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(25);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  bytes.set([0x56, 0x50, 0x38, 0x4c], 12);
  bytes[20] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  new DataView(bytes.buffer).setUint32(21, packed >>> 0, true);
  return bytes;
};

describe('image sniffing and dimensions', () => {
  it('sniffs all four supported formats', () => {
    expect(sniffImageMediaType(png(1, 1))).toBe('image/png');
    expect(sniffImageMediaType(gif(1, 1))).toBe('image/gif');
    expect(sniffImageMediaType(jpeg(1, 1))).toBe('image/jpeg');
    expect(sniffImageMediaType(webpLossless(1, 1))).toBe('image/webp');
    expect(sniffImageMediaType(new Uint8Array([0, 1, 2, 3]))).toBeUndefined();
  });

  it('parses dimensions for PNG/GIF/JPEG/WebP-lossless', () => {
    expect(readImageDimensions(png(120, 80), 'image/png')).toEqual({ width: 120, height: 80 });
    expect(readImageDimensions(gif(64, 48), 'image/gif')).toEqual({ width: 64, height: 48 });
    expect(readImageDimensions(jpeg(320, 240), 'image/jpeg')).toEqual({ width: 320, height: 240 });
    expect(readImageDimensions(webpLossless(100, 50), 'image/webp')).toEqual({ width: 100, height: 50 });
  });
});

describe('SessionAttachmentRegistry', () => {
  const attachment = (id: string): ImageAttachment => ({
    kind: 'image', id, mediaType: 'image/png', sha256: 'a'.repeat(64), size: 1, locator: `blob:${'a'.repeat(64)}`,
  });

  it('resolves refs in order and rejects unknown ids with invalid_params', () => {
    const registry = new SessionAttachmentRegistry();
    const sessionId = 's1' as SessionId;
    registry.register(sessionId, attachment('att_1'));
    registry.register(sessionId, attachment('att_2'));
    expect(registry.resolve(sessionId, [{ id: 'att_2' }, { id: 'att_1' }]).map((a) => a.id)).toEqual(['att_2', 'att_1']);
    expect(() => registry.resolve(sessionId, [{ id: 'att_nope' }])).toThrow(RpcError);
  });
});

let daemon: TestDaemon | undefined;
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
});

describe('attachment.put / turn.submit RPC slice', () => {
  it('uploads bytes, resolves refs and sends resolved images to the model', async () => {
    const model = new FakeModel([say('seen')]);
    daemon = await startTestDaemon({
      model,
      provideSessionServices: (scope, _config, _host, context) => {
        if (context !== undefined) provideAttachmentReader(scope, context.log);
      },
    });
    const raw = await daemon.connect();
    await raw.initialize();
    const { sessionId } = await raw.client.call('session.create', { cwd: testCwd });

    const image = png(12, 8);
    const dataBase64 = Buffer.from(image).toString('base64');
    const put = await raw.client.call('attachment.put', { sessionId, data: dataBase64, mediaType: 'image/png', name: 'shot.png' });
    expect(put.attachment).toMatchObject({
      mediaType: 'image/png', width: 12, height: 8, size: image.length, name: 'shot.png',
      locator: `blob:${put.attachment.sha256}`,
    });

    await raw.client.call('turn.submit', { sessionId, text: 'describe', attachments: [{ id: put.attachment.id }] });
    await raw.waitFor('turn/completed');

    const request = model.requests[0];
    expect(request).toBeDefined();
    const user = request?.messages.find((message) => message.role === 'user');
    expect(user?.role).toBe('user');
    if (user?.role !== 'user' || typeof user.content === 'string') throw new Error('expected blocks');
    expect(user.content).toEqual([
      { type: 'text', text: 'describe' },
      {
        type: 'image',
        mediaType: 'image/png',
        locator: put.attachment.locator,
        sha256: put.attachment.sha256,
        data: dataBase64,
      },
    ]);
  });

  it('rejects submit refs that were never uploaded', async () => {
    daemon = await startTestDaemon({ model: new FakeModel([say('ok')]) });
    const raw = await daemon.connect();
    await raw.initialize();
    const { sessionId } = await raw.client.call('session.create', { cwd: testCwd });
    await expect(
      raw.client.call('turn.submit', { sessionId, text: 'hi', attachments: [{ id: 'att_missing' }] }),
    ).rejects.toMatchObject({ data: { kind: 'invalid_params' } });
  });

  it('rejects non-image bytes at attachment.put', async () => {
    daemon = await startTestDaemon({ model: new FakeModel([say('ok')]) });
    const raw = await daemon.connect();
    await raw.initialize();
    const { sessionId } = await raw.client.call('session.create', { cwd: testCwd });
    await expect(
      raw.client.call('attachment.put', { sessionId, data: Buffer.from('plain text').toString('base64') }),
    ).rejects.toMatchObject({ data: { kind: 'invalid_params' } });
  });
});
