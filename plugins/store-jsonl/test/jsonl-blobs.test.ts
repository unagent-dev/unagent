import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SESSION_FORMAT_VERSION, asSessionId, isHarnessError } from '@unagent/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { JsonlSessionStore } from '../src/jsonl-store.ts';

const roots: string[] = [];
const SESSION_ID = asSessionId('sess_blob_test');

const makeStore = async (): Promise<{ store: JsonlSessionStore; id: string; dir: string }> => {
  const dir = await mkdtemp(join(tmpdir(), 'unagent-blobs-'));
  roots.push(dir);
  const store = new JsonlSessionStore(dir);
  const id = 'sess_blob_test';
  const handle = await store.create({ formatVersion: SESSION_FORMAT_VERSION, sessionId: SESSION_ID, createdAt: 1 });
  await handle.close();
  return { store, id, dir };
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('JsonlSessionStore binary blobs', () => {
  it('round-trips bytes through <sha256>.bin and reports the content locator', async () => {
    const { store, id, dir } = await makeStore();
    const handle = await store.open(SESSION_ID);
    // Include bytes that are invalid UTF-8 to prove binary safety.
    const bytes = new Uint8Array([0x00, 0x01, 0x89, 0xff, 0xfe, 0x10, 0x20, 0x7f]);
    const result = await handle.putBlobBytes(bytes);
    const expectedHash = createHash('sha256').update(bytes).digest('hex');
    expect(result.sha256).toBe(expectedHash);
    expect(result.locator).toBe(`blob:${expectedHash}`);
    await expect(readFile(join(dir, id, 'blobs', `${expectedHash}.bin`))).resolves.toEqual(Buffer.from(bytes));
    const back = await handle.getBlobBytes(result.locator);
    expect(Buffer.from(back)).toEqual(Buffer.from(bytes));
    await handle.close();
  });

  it('coexists with UTF-8 text blobs using .txt', async () => {
    const { store } = await makeStore();
    const handle = await store.open(SESSION_ID);
    const textLocator = await handle.putBlob('spilled output');
    expect(textLocator).toMatch(/^blob:[a-f0-9]{64}$/);
    expect(await handle.getBlob(textLocator)).toBe('spilled output');

    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const binary = await handle.putBlobBytes(bytes);
    expect(binary.locator.endsWith('.bin')).toBe(false);
    expect(Buffer.from(await handle.getBlobBytes(binary.locator))).toEqual(Buffer.from(bytes));
    // The text blob is still readable after binary writes.
    expect(await handle.getBlob(textLocator)).toBe('spilled output');
    await handle.close();
  });

  it('throws log_corrupt for an invalid or missing binary locator', async () => {
    const { store } = await makeStore();
    const handle = await store.open(SESSION_ID);
    await expect(handle.getBlobBytes('not-a-locator')).rejects.toMatchObject({ code: 'log_corrupt' });
    const missing = `blob:${'b'.repeat(64)}`;
    try {
      await handle.getBlobBytes(missing);
      throw new Error('expected rejection');
    } catch (error) {
      expect(isHarnessError(error, 'log_corrupt')).toBe(true);
    }
    await handle.close();
  });
});
