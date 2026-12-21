import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listCodexModels } from '../src/codex-models.ts';

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

describe('listCodexModels', () => {
  it('maps the codex catalog slugs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-models-')); dirs.push(dir);
    const file = join(dir, 'auth.json');
    const future = Math.floor(Date.now() / 1000) + 3600;
    const token = 'h.' + Buffer.from(JSON.stringify({ exp: future })).toString('base64url') + '.s';
    await writeFile(file, JSON.stringify({ tokens: { access_token: token, account_id: 'a' } }));
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).includes('/codex/models')) {
        return new Response(JSON.stringify({ models: [{ slug: 'gpt-5.6-sol', title: 'GPT-5.6 Sol' }, { id: 'gpt-6-luna' }] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });
    const models = await listCodexModels({ authFile: file, fetchImpl: fetchMock as unknown as typeof fetch });
    expect(models).toEqual([{ id: 'gpt-5.6-sol', displayName: 'GPT-5.6 Sol', contextWindow: undefined }, { id: 'gpt-6-luna', displayName: undefined, contextWindow: undefined }]);
  });
});