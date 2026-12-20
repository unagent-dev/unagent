import type { AttachmentReader, ToolDefinition } from '@unagent/contracts';
import { FakeModel, callTool, say, servicePlugin, testProfile } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '../src/index.ts';

const kernels: Kernel[] = [];
afterEach(async () => {
  for (const kernel of kernels.splice(0)) await kernel.dispose();
});

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

/** Tool that exercises the kernel-provided storeImage path, like image-aware read_file. */
const imageTool: ToolDefinition = {
  name: 'read_image',
  description: 'returns an image ref',
  input: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  annotations: { readOnly: true },
  execute: async (_input, ctx) => {
    if (ctx.storeImage === undefined) throw new Error('storeImage missing');
    const image = await ctx.storeImage({ mediaType: 'image/png', bytes: PNG_BYTES });
    return {
      status: 'ok',
      output: `Read image "x.png" (image/png, ${PNG_BYTES.length} bytes); image attached.`,
      images: [image],
    };
  },
};

const fakeReader = (): AttachmentReader & { reads: string[] } => {
  const reads: string[] = [];
  return {
    reads,
    async readImage(locator) {
      reads.push(locator);
      return { mediaType: 'image/png', dataBase64: 'QUJDREVGRw==' };
    },
  };
};

describe('tool image request resolution', () => {
  it('resolves tool image locators into base64 blocks on the next ModelRequest', async () => {
    const model = new FakeModel([callTool('read_image', { path: 'x.png' }, 'c1'), say('done')]);
    const reader = fakeReader();
    const profile = testProfile({ model, tools: [imageTool] });
    profile.plugins.push(servicePlugin('attachments', reader, 'test-attachments'));
    const kernel = await createKernel({ plugins: profile.plugins });
    kernels.push(kernel);
    const session = await kernel.sessions.create({ cwd: '/w' });

    await session.submit('look at x.png', 'test');
    await session.whenIdle();

    expect(model.requests).toHaveLength(2);
    const second = model.requests[1];
    expect(second).toBeDefined();
    const toolMessage = second?.messages.find((message) => message.role === 'tool');
    expect(toolMessage?.role).toBe('tool');
    if (toolMessage?.role !== 'tool' || typeof toolMessage.content === 'string') {
      throw new Error('expected block tool content');
    }
    expect(toolMessage.content).toEqual([
      { type: 'text', text: `Read image "x.png" (image/png, ${PNG_BYTES.length} bytes); image attached.` },
      {
        type: 'image',
        mediaType: 'image/png',
        locator: expect.stringMatching(/^blob:[a-f0-9]{64}$/),
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        data: 'QUJDREVGRw==',
      },
    ]);
    const imageBlock = toolMessage.content[1];
    expect(imageBlock?.type).toBe('image');
    if (imageBlock?.type !== 'image') throw new Error('expected image block');
    expect(imageBlock.locator).toMatch(/^blob:[a-f0-9]{64}$/);
    expect(reader.reads).toEqual([imageBlock.locator]);
    // The pipeline stored the exact bytes in the session blob handle.
    const storedBytes = await session.log.getBlobBytes(imageBlock.locator);
    expect(Buffer.from(storedBytes).equals(PNG_BYTES)).toBe(true);

    // The durable tool/result event keeps metadata only — never base64 bytes.
    const resultEvent = session.log.events.find((event) => event.type === 'tool/result');
    expect(resultEvent?.type).toBe('tool/result');
    if (resultEvent?.type !== 'tool/result') throw new Error('missing tool/result');
    expect(resultEvent.result.status).toBe('ok');
    if (resultEvent.result.status !== 'ok') throw new Error('expected ok result');
    expect(resultEvent.result.images?.[0]).toMatchObject({ kind: 'image', mediaType: 'image/png', size: PNG_BYTES.length });
    expect(JSON.stringify(resultEvent)).not.toContain('QUJDREVGRw==');
  });

  it('fails the turn when a tool image has no attachments reader', async () => {
    const model = new FakeModel([callTool('read_image', { path: 'x.png' }, 'c1'), say('done')]);
    const profile = testProfile({ model, tools: [imageTool] });
    const kernel = await createKernel({ plugins: profile.plugins });
    kernels.push(kernel);
    const session = await kernel.sessions.create({ cwd: '/w' });

    await session.submit('look at x.png', 'test');
    await session.whenIdle();

    // The first request precedes the tool; the second build fails on unresolved tool image.
    expect(model.requests).toHaveLength(1);
    const completed = [...session.log.events].reverse().find((event) => event.type === 'turn/completed');
    expect(completed?.type).toBe('turn/completed');
    if (completed?.type !== 'turn/completed') throw new Error('missing turn/completed');
    expect(completed.outcome.status).toBe('failed');
    if (completed.outcome.status !== 'failed') throw new Error('expected failed outcome');
    expect(completed.outcome.error).toMatch(/attachments reader|cannot be resolved/);
  });
});
