import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKernel } from '@unagent/kernel';
import { RemoteError, socketEndpoint, type SetupDraft } from '@unagent/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { connectRaw } from '../../../test/support/daemon.ts';
import { startServer } from '../src/server.ts';
import { createSetupController, saveSetupDraft, testSetupDraft } from '../src/setup.ts';
import { setupProfile } from '../src/setup-profile.ts';
import { parseSettings } from '../src/settings.ts';

const tempDirs: string[] = [];
const makeHome = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'unagent-setup-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const draft = (overrides: Record<string, unknown> = {}): SetupDraft =>
  ({
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    credentialMode: 'inline',
    apiKey: 'sk-test-secret',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    ...overrides,
  }) as SetupDraft;

describe('setup draft persistence', () => {
  it('writes a valid setup model while preserving non-model tables and 0600 permissions', async () => {
    const dir = await makeHome();
    const file = join(dir, 'settings.toml');
    await writeFile(
      file,
      '# keep this comment\n[approval]\nmode = "read-only"\nallow_tools = ["read_file"]\n\n[memory]\nmode = "off"\n',
      { mode: 0o600 },
    );

    const result = await saveSetupDraft(file, draft());

    expect(result).toMatchObject({ restartRequired: true, setupRequired: false, settingsPath: file });
    const text = await readFile(file, 'utf8');
    expect(text).toContain('[models.setup]');
    expect(text).toContain('base_url = "https://api.deepseek.com"');
    expect(text).toContain('model = "deepseek-flash"');
    expect(text).toContain('api_key = "sk-test-secret"');
    expect(text).toContain('selected_model = "setup"');
    expect(text).toContain('[approval]');
    expect(text).toContain('mode = "read-only"');
    expect(text).toContain('[memory]');
    // POSIX permission bits are enforced; Windows relies on ACLs.
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);

    const settings = parseSettings(file, text);
    expect(settings.selectedModel).toBe('setup');
    expect(settings.models.find((model) => model.name === 'setup')?.config).toMatchObject({
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash',
      apiKey: 'sk-test-secret',
    });
  });

  it('appends the full commented settings manual and does not stack it on re-save', async () => {
    const dir = await makeHome();
    const file = join(dir, 'settings.toml');

    await saveSetupDraft(file, draft());
    let text = await readFile(file, 'utf8');
    expect(text).toContain('# FULL SETTINGS REFERENCE');
    // Every settings area is shipped as a commented example.
    for (const anchor of [
      '# [models.deepseek]',
      '# [providers.deepseek]',
      '# [approval]',
      '# [agent]',
      '# [memory]',
      '# [mcp.servers.notes]',
      '# [capabilities.shell]',
    ]) {
      expect(text).toContain(anchor);
    }
    // The live wizard selection stays above the manual and remains valid.
    expect(text.indexOf('selected_model = "setup"')).toBeLessThan(text.indexOf('# FULL SETTINGS REFERENCE'));
    expect(parseSettings(file, text).selectedModel).toBe('setup');

    await saveSetupDraft(file, draft({ model: 'deepseek-chat' }));
    text = await readFile(file, 'utf8');
    expect(text.match(/# FULL SETTINGS REFERENCE/g)).toHaveLength(1);
    expect(text).toContain('model = "deepseek-chat"');
    expect(parseSettings(file, text).selectedModel).toBe('setup');
  });

  it('preserves operator comments when saving over an existing file', async () => {
    const dir = await makeHome();
    const file = join(dir, 'settings.toml');
    await writeFile(file, '# keep this comment\n[approval]\nmode = "ask"\n', { mode: 0o600 });
    await saveSetupDraft(file, draft());
    const text = await readFile(file, 'utf8');
    expect(text).toContain('# keep this comment');
    expect(text).toContain('[approval]');
    expect(text).toContain('[models.setup]');
    expect(parseSettings(file, text).selectedModel).toBe('setup');
  });

  it('writes env credentials and never stores an inline key in status', async () => {
    const dir = await makeHome();
    const file = join(dir, 'settings.toml');

    await saveSetupDraft(file, draft({ credentialMode: 'env', apiKey: '', apiKeyEnv: 'TEST_MODEL_KEY' }));
    const text = await readFile(file, 'utf8');
    expect(text).toContain('api_key_env = "TEST_MODEL_KEY"');
    // The commented manual may document api_key, but no active inline key is written.
    expect(text).not.toMatch(/^api_key = /m);

    const status = await createSetupController(file).status();
    expect(status).toMatchObject({ setupRequired: true, reason: 'configured', hasApiKeyEnv: true, hasInlineKey: false });
    expect(status.draft).toMatchObject({ credentialMode: 'env', apiKeyEnv: 'TEST_MODEL_KEY', apiKey: '' });
    expect(JSON.stringify(status)).not.toContain('TEST_MODEL_KEY_VALUE');
  });

  it('prefills a custom invalid model from raw TOML without exposing a placeholder key', async () => {
    const dir = await makeHome();
    const file = join(dir, 'settings.toml');
    await writeFile(
      file,
      '[model]\nbase_url = "http://localhost:11434/v1"\nmodel = "qwen2"\napi_key = "replace-with-your-key"\n',
    );

    const status = await createSetupController(file).status();
    expect(status.reason).toBe('invalid_model');
    expect(status.draft).toMatchObject({
      provider: 'custom',
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen2',
      credentialMode: 'inline',
    });
    expect(status.hasInlineKey).toBe(false);
    expect(JSON.stringify(status)).not.toContain('replace-with-your-key');
  });

  it('keeps an existing inline key when the wizard submits a blank secret', async () => {
    const dir = await makeHome();
    const file = join(dir, 'settings.toml');
    await saveSetupDraft(file, draft({ apiKey: 'sk-existing' }));

    await saveSetupDraft(file, draft({ apiKey: '', model: 'deepseek-chat' }));
    const text = await readFile(file, 'utf8');
    expect(text).toContain('api_key = "sk-existing"');
    expect(text).toContain('model = "deepseek-chat"');
    expect(parseSettings(file, text).models[0]?.config.apiKey).toBe('sk-existing');
  });

  it('rejects invalid drafts and invalid TOML without replacing the file', async () => {
    const dir = await makeHome();
    const file = join(dir, 'settings.toml');
    await writeFile(file, 'this is = = not toml [', { mode: 0o600 });
    const before = await readFile(file, 'utf8');

    await expect(saveSetupDraft(file, draft({ baseUrl: 'not-a-url' }))).rejects.toThrow(/valid http/i);
    await expect(saveSetupDraft(file, draft({ credentialMode: 'env', apiKeyEnv: 'bad-name' }))).rejects.toThrow(/environment variable/i);
    await expect(saveSetupDraft(file, draft({ provider: 'bogus' }))).rejects.toMatchObject({ name: 'RpcError' });
    await expect(saveSetupDraft(file, draft({ kind: 'bogus' }))).rejects.toThrow(/kind must be "model" or "provider"/);
    await expect(saveSetupDraft(file, draft())).rejects.toThrow(/invalid TOML/i);
    expect(await readFile(file, 'utf8')).toBe(before);
  });

  it('creates settings for a missing file and reports missing status', async () => {
    const dir = await makeHome();
    const file = join(dir, 'nested', 'settings.toml');
    const status = await createSetupController(file).status();
    expect(status.reason).toBe('missing');
    await saveSetupDraft(file, draft());
    expect(await stat(file)).toBeDefined();
  });

  it('writes the provider shape ([providers.setup] + selected_model provider/model)', async () => {
    const dir = await makeHome();
    const file = join(dir, 'settings.toml');
    await writeFile(
      file,
      '[providers.other]\nbase_url = "https://other.example/v1"\napi_key_env = "OTHER_KEY"\n',
      { mode: 0o600 },
    );

    await saveSetupDraft(file, draft({ kind: 'provider' }));
    const text = await readFile(file, 'utf8');

    expect(text).toContain('[providers.setup]');
    expect(text).toContain('base_url = "https://api.deepseek.com"');
    expect(text).toContain('api_key = "sk-test-secret"');
    expect(text).toContain('provider = "setup"');
    expect(text).toContain('model = "deepseek-flash"');
    // The model id belongs to [selected_model], never to the provider table.
    const providerBlock = text.slice(text.indexOf('[providers.setup]'), text.indexOf('[selected_model]'));
    expect(providerBlock).not.toContain('model =');
    // Unrelated tables survive.
    expect(text).toContain('[providers.other]');
    expect(text).toContain('api_key_env = "OTHER_KEY"');

    const settings = parseSettings(file, text);
    expect(settings.providers?.map((provider) => provider.name)).toContain('setup');
    const entry = settings.models.find((model) => model.config.baseUrl === 'https://api.deepseek.com');
    expect(entry?.config.model).toBe('deepseek-flash');
    expect(settings.selectedModel).toBe(entry?.name);

    const status = await createSetupController(file).status();
    expect(status.draft).toMatchObject({ kind: 'provider', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' });
  });

  it('switches between model and provider shapes without leaving the wizard-owned twin', async () => {
    const dir = await makeHome();
    const file = join(dir, 'settings.toml');

    await saveSetupDraft(file, draft());
    expect(await readFile(file, 'utf8')).toContain('[models.setup]');

    await saveSetupDraft(file, draft({ kind: 'provider' }));
    let text = await readFile(file, 'utf8');
    expect(text).toContain('[providers.setup]');
    expect(text).not.toContain('[models.setup]');
    expect(parseSettings(file, text).selectedModel).toBeTruthy();

    await saveSetupDraft(file, draft({ kind: 'model' }));
    text = await readFile(file, 'utf8');
    expect(text).toContain('[models.setup]');
    expect(text).not.toContain('[providers.setup]');
    expect(parseSettings(file, text).selectedModel).toBe('setup');
  });
});

describe('setup connection test', () => {
  it('accepts a successful minimal chat completion', async () => {
    const dir = await makeHome();
    const file = join(dir, 'settings.toml');
    const fetchImpl: typeof fetch = async (input) => {
      const url = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
      expect(url).toContain('/chat/completions');
      return new Response('{"choices":[{"message":{"content":"ok"}}]}', { status: 200 });
    };
    await expect(testSetupDraft(file, draft(), { fetchImpl })).resolves.toMatchObject({ ok: true, model: 'deepseek-flash' });
  });

  it('reports HTTP failures without echoing the API key', async () => {
    const dir = await makeHome();
    const file = join(dir, 'settings.toml');
    const secret = 'sk-super-secret-value';
    const fetchImpl = async () =>
      new Response(`{"error":{"message":"invalid ${secret}"}}`, { status: 401 });
    const error = await testSetupDraft(file, draft({ apiKey: secret }), { fetchImpl }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('HTTP 401');
    expect((error as Error).message).not.toContain(secret);
  });

  it('reads api_key_env from the daemon environment', async () => {
    const dir = await makeHome();
    const file = join(dir, 'settings.toml');
    const seen: RequestInit[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      seen.push(init ?? {});
      return new Response('{}', { status: 200 });
    };
    await testSetupDraft(
      file,
      draft({ credentialMode: 'env', apiKey: '', apiKeyEnv: 'SETUP_TEST_KEY' }),
      { env: { SETUP_TEST_KEY: 'env-secret' }, fetchImpl },
    );
    expect(String((seen[0]?.headers as Record<string, string>)?.authorization)).toBe('Bearer env-secret');
  });
});

describe('setup RPC guard', () => {
  it('serves setup methods and structured setup_required for normal methods', async () => {
    const dir = await makeHome();
    const file = join(dir, 'settings.toml');
    await chmod(dir, 0o700);
    const kernel = await createKernel({ plugins: setupProfile(dir) });
    const server = await startServer(kernel, socketEndpoint(dir), {
      info: { name: 'unagent-daemon' },
      shutdown: () => undefined,
      mode: 'setup',
      setup: createSetupController(file, { reason: 'missing' }),
    });
    const raw = await connectRaw(server.socketPath);
    try {
      const init = await raw.initialize();
      expect(init).toMatchObject({ setupRequired: true });
      const status = await raw.client.call('setup.status', {});
      expect(status.settingsPath).toBe(file);
      await expect(raw.client.call('session.list', {})).rejects.toMatchObject({ data: { kind: 'setup_required' } });
      await expect(raw.client.call('session.create', { cwd: dir })).rejects.toBeInstanceOf(RemoteError);
      const saved = await raw.client.call('setup.save', { draft: draft() });
      expect(saved).toMatchObject({ restartRequired: true });
      await expect(raw.client.call('daemon.shutdown', { reason: 'test' })).resolves.toMatchObject({ accepted: true });
    } finally {
      raw.close();
      await server.close();
      await kernel.dispose();
    }
  });
});
