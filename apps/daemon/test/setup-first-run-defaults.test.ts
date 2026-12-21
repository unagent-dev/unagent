import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { saveSetupDraft } from '../src/setup.ts';
import { SETTINGS_REFERENCE_TEMPLATE } from '../src/settings-reference.ts';
import { parseSettings } from '../src/settings.ts';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const draft = () => ({
  provider: 'deepseek',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  credentialMode: 'inline',
  apiKey: 'sk-test-secret',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  kind: 'model' as const,
});

describe('first-run feature defaults', () => {
  it('enables memory and asks for approval over the pristine commented template', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ua-firstrun-'));
    dirs.push(dir);
    const file = join(dir, 'settings.toml');
    // loadSettings/createSettings writes the all-comment reference template first.
    await writeFile(file, SETTINGS_REFERENCE_TEMPLATE);

    await saveSetupDraft(file, draft());
    const text = await readFile(file, 'utf8');

    expect(text).toContain('[approval]');
    expect(text).toMatch(/mode = "ask"/);
    expect(text).toContain('[memory]');
    expect(text).toMatch(/mode = "auto"/);
    expect(text).toContain('[memory.extraction]');
    expect(text).toContain('enabled = true');
    expect(text).toContain('[memory.consolidation]');
    // The reference manual is regenerated exactly once, not duplicated.
    expect(text.match(/# FULL SETTINGS REFERENCE/g)).toHaveLength(1);

    const settings = parseSettings(file, text);
    expect(settings.approval.mode).toBe('ask');
    expect(settings.memory.mode).toBe('auto');
    expect(settings.memory.useMemories).toBe(true);
    expect(settings.memory.registerTools).toBe(true);
    expect(settings.memory.extraction.enabled).toBe(true);
    expect(settings.memory.consolidation.enabled).toBe(true);
    expect(settings.selectedModel).toBe('setup');
  });

  it('does not override an existing active approval/memory configuration', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ua-firstrun-existing-'));
    dirs.push(dir);
    const file = join(dir, 'settings.toml');
    await writeFile(
      file,
      '# user comment\n[approval]\nmode = "allow-all"\n[memory]\nmode = "off"\n',
    );

    await saveSetupDraft(file, draft());
    const text = await readFile(file, 'utf8');
    expect(text).toContain('# user comment');
    expect(text).toContain('mode = "allow-all"');
    expect(text).toMatch(/\[memory\][\s\S]*?mode = "off"/);
    const settings = parseSettings(file, text);
    expect(settings.approval.mode).toBe('allow-all');
    expect(settings.memory.mode).toBe('off');
  });
});
