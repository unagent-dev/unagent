import type { AttachmentReader, ImageAttachment } from '@unagent/contracts';
import { FakeModel, say, servicePlugin, testProfile } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '../src/index.ts';

const kernels: Kernel[] = [];
afterEach(async () => {
  for (const kernel of kernels.splice(0)) await kernel.dispose();
});

const attachment = (): ImageAttachment => ({
  kind: 'image',
  id: 'att_1',
  mediaType: 'image/png',
  sha256: 'a'.repeat(64),
  size: 8,
  locator: `blob:${'a'.repeat(64)}`,
});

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

describe('image attachment request resolution', () => {
  it('inlines image bytes into the ModelRequest through the attachments reader', async () => {
    const model = new FakeModel([say('I see it')]);
    const reader = fakeReader();
    const profile = testProfile({ model });
    profile.plugins.push(servicePlugin('attachments', reader, 'test-attachments'));
    const kernel = await createKernel({ plugins: profile.plugins });
    kernels.push(kernel);
    const session = await kernel.sessions.create({ cwd: '/w' });

    await session.submit('describe this', 'test', undefined, { attachments: [attachment()] });
    await session.whenIdle();

    expect(reader.reads).toEqual([`blob:${'a'.repeat(64)}`]);
    const request = model.requests[0];
    expect(request).toBeDefined();
    const userMessage = request?.messages.find((message) => message.role === 'user');
    expect(userMessage?.role).toBe('user');
    if (userMessage?.role !== 'user' || typeof userMessage.content === 'string') throw new Error('expected block content');
    expect(userMessage.content).toEqual([
      { type: 'text', text: 'describe this' },
      {
        type: 'image',
        mediaType: 'image/png',
        locator: `blob:${'a'.repeat(64)}`,
        sha256: 'a'.repeat(64),
        data: 'QUJDREVGRw==',
      },
    ]);

    // The durable event keeps metadata only — never base64 bytes.
    const accepted = session.log.events.find((event) => event.type === 'input/accepted');
    expect(accepted?.type).toBe('input/accepted');
    if (accepted?.type === 'input/accepted') {
      expect(accepted.attachments).toEqual([attachment()]);
      expect(JSON.stringify(accepted)).not.toContain('QUJDREVGRw==');
    }
  });

  it('fails the turn with a clear contract error when an image has no reader', async () => {
    const model = new FakeModel([say('should not be used')]);
    const profile = testProfile({ model });
    const kernel = await createKernel({ plugins: profile.plugins });
    kernels.push(kernel);
    const session = await kernel.sessions.create({ cwd: '/w' });

    await session.submit('describe this', 'test', undefined, { attachments: [attachment()] });
    await session.whenIdle();

    const completed = [...session.log.events].reverse().find((event) => event.type === 'turn/completed');
    expect(completed?.type).toBe('turn/completed');
    if (completed?.type !== 'turn/completed') throw new Error('missing turn/completed');
    expect(completed.outcome.status).toBe('failed');
    if (completed.outcome.status !== 'failed') throw new Error('expected failed outcome');
    expect(completed.outcome.error).toMatch(/attachments reader|cannot be resolved/);
    expect(model.requests).toHaveLength(0);
  });
});
