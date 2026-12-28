import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import {
  renderAutoCompactTokens,
  renderSelectedModel,
  renderSelectedTriggerRatio,
  writeAutoCompactTokens,
  writeSelectedModel,
} from '../src/settings-write.ts';

const FILE = `# keep this comment
[providers.deepseek]
base_url = "https://api.deepseek.com"
api_key_env = "DEEPSEEK_API_KEY"

[selected_model]
name = "deepseek-flash"

[approval]
mode = "allow-all"
`;

describe('writing selected_model back', () => {

  it('replaces the short inline form', () => {
    const next = renderSelectedModel('selected_model = "a"\n\n[models.a]\nbase_url = "x"\n', { name: 'b' });
    expect(next).toBe('[selected_model]\nname = "b"\n\n[models.a]\nbase_url = "x"\n');
  });

  it('appends the table when the file has none', () => {
    expect(renderSelectedModel('[providers.x]\nbase_url = "x"\n', { name: 'a' })).toBe('[providers.x]\nbase_url = "x"\n\n[selected_model]\nname = "a"\n');
    expect(renderSelectedModel('', { name: 'a' })).toBe('[selected_model]\nname = "a"\n');
  });



  it('writes nothing when the file already says it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'unagent-settings-'));
    const file = join(dir, 'settings.toml');
    const text = '[selected_model]\nname = "a"\n';
    await writeFile(file, text, { mode: 0o600 });
    await writeSelectedModel(file, { name: 'a' });
    expect(await readFile(file, 'utf8')).toBe(text);
  });
});

describe('writing context_window inside [selected_model]', () => {
  it('adds and replaces the context window while preserving effort', () => {
    const next = renderSelectedModel(FILE, { provider: 'relay', model: 'm' }, 'high', 200_000);
    expect(next).toContain('[selected_model]\nprovider = "relay"\nmodel = "m"\nreasoning_effort = "high"\ncontext_window = 200000\n');

    const replaced = renderSelectedModel(next, { provider: 'relay', model: 'm' }, 'high', 1_000_000);
    expect(replaced.match(/context_window/g)).toHaveLength(1);
    expect(replaced).toContain('context_window = 1000000');
  });

  it('removes a stale context window when the daemon does not persist an override', () => {
    const text = '[selected_model]\nname = "a"\ncontext_window = 200000\n';
    expect(renderSelectedModel(text, { name: 'a' })).toBe('[selected_model]\nname = "a"\n');
  });

  it('writes trigger_ratio into [selected_model] only', () => {
    const next = renderSelectedTriggerRatio(FILE, 0.6);
    expect(next).toContain('[selected_model]\nname = "deepseek-flash"\ntrigger_ratio = 0.6');
    expect(next).not.toContain('[compaction]');
  });
});

describe('writing reasoning_effort inside [selected_model]', () => {
  it('adds the effort to the rewritten provider block', () => {
    const next = renderSelectedModel(FILE, { provider: 'relay', model: 'm' }, 'max');
    expect(next).toContain('[selected_model]\nprovider = "relay"\nmodel = "m"\nreasoning_effort = "max"\n');
    // It never revives the legacy [model] table.
    expect(next).not.toMatch(/^\[model\]\s*$/m);
  });

  it('replaces an existing effort in the block', () => {
    const text = '[selected_model]\nname = "a"\nreasoning_effort = "high"\n\n[approval]\nmode = "ask"\n';
    const next = renderSelectedModel(text, { name: 'a' }, 'max');
    expect(next).toContain('[selected_model]\nname = "a"\nreasoning_effort = "max"\n');
    expect(next).toContain('[approval]\nmode = "ask"');
    expect(next.match(/reasoning_effort/g)).toHaveLength(1);
  });

  it('removes the effort on an explicit null reset', () => {
    const text = '[selected_model]\nname = "a"\nreasoning_effort = "high"\n';
    const next = renderSelectedModel(text, { name: 'a' }, null);
    expect(next).toBe('[selected_model]\nname = "a"\n');
  });

  it('clears a stale effort on a model-only switch (undefined), matching the session reset', () => {
    const text = '[selected_model]\nprovider = "relay"\nmodel = "old"\nreasoning_effort = "max"\n';
    const next = renderSelectedModel(text, { provider: 'relay', model: 'new' });
    expect(next).toBe('[selected_model]\nprovider = "relay"\nmodel = "new"\n');
  });

  it('adds no effort when the block had none and none is given', () => {
    const text = '[selected_model]\nname = "a"\n[approval]\nmode = "ask"\n';
    expect(renderSelectedModel(text, { name: 'b' })).toBe('[selected_model]\nname = "b"\n[approval]\nmode = "ask"\n');
  });

  // Regression: persisting effort used to append a bare `[model] reasoning_effort=...`
  // table to a file on the provider/new format whose [model] was only a commented
  // template. parseSettings then failed with "model.base_url is required" and the
  // daemon could not start. Writing into [selected_model] must keep the file valid.

  it('round-trips an effort choice through an atomic write', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'unagent-effort-'));
    const file = join(dir, 'settings.toml');
    await writeFile(file, FILE, { mode: 0o600 });
    await writeSelectedModel(file, { name: 'deepseek-flash' }, 'high');
    const text = await readFile(file, 'utf8');
    expect(text).toContain('[selected_model]\nname = "deepseek-flash"\nreasoning_effort = "high"\n');
    await writeSelectedModel(file, { name: 'deepseek-flash' }, null);
    expect(await readFile(file, 'utf8')).not.toContain('reasoning_effort');
  });
});

describe('minimal settings edit preserves comments and the reference manual', () => {
  const MANUAL = [
    '# -----------------------------------------------------------------------------',
    '# FULL SETTINGS REFERENCE — every option below is documented but commented out.',
    '# [selected_model]',
    '# name = "example"',
    '# [approval]',
    '# mode = "ask"',
  ].join('\n');

  it('keeps a trailing commented reference appendix when selected_model is the last live table', () => {
    const text = [
      '[providers.setup]',
      'base_url = "https://x"',
      'api_key_env = "K"',
      '',
      '[selected_model]',
      'provider = "setup"',
      'model = "m1"',
      '',
      MANUAL,
      '',
    ].join('\n');

    const next = renderSelectedModel(text, { provider: 'setup', model: 'm2' });

    expect(next).toContain('provider = "setup"');
    expect(next).toContain('model = "m2"');
    expect(next).toContain('FULL SETTINGS REFERENCE');
    expect(next).toContain('# name = "example"');
    expect(next).toContain('# [approval]');
    // The active block is updated, not duplicated.
    expect(next.match(/^\[selected_model\]/gm)).toHaveLength(1);
    expect(next.match(/^model = /gm)).toHaveLength(1);
  });

  it('preserves comments and unknown keys inside the selected_model block', () => {
    const text = [
      '[selected_model]',
      '# choose the fast one',
      'name = "a"',
      'custom_note = "keep me"',
      'reasoning_effort = "low"',
      '',
      '[approval]',
      'mode = "ask"',
    ].join('\n');

    const next = renderSelectedModel(text, { name: 'b' }, 'high');

    expect(next).toContain('# choose the fast one');
    expect(next).toContain('custom_note = "keep me"');
    expect(next).toContain('name = "b"');
    expect(next).toContain('reasoning_effort = "high"');
    expect(next).toContain('[approval]\nmode = "ask"');
  });

  it('drops stale identity keys when switching between name and provider forms without touching comments', () => {
    const nameToProvider = renderSelectedModel(
      '[selected_model]\nname = "old"\n# note\n',
      { provider: 'p', model: 'm' },
    );
    expect(nameToProvider).toContain('provider = "p"');
    expect(nameToProvider).toContain('model = "m"');
    expect(nameToProvider).not.toMatch(/^name = /m);
    expect(nameToProvider).toContain('# note');

    const providerToName = renderSelectedModel(
      '[selected_model]\nprovider = "p"\nmodel = "old"\n',
      { name: 'n' },
    );
    expect(providerToName).toBe('[selected_model]\nname = "n"\n');
  });

  it('does not rewrite the file when only comments differ around an unchanged choice', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'unagent-settings-min-'));
    const file = join(dir, 'settings.toml');
    const text = '[selected_model]\nname = "a"\n\n# manual\n# x = 1\n';
    await writeFile(file, text, { mode: 0o600 });
    await writeSelectedModel(file, { name: 'a' });
    expect(await readFile(file, 'utf8')).toBe(text);
  });
});

describe('writing the /autocompact limit', () => {
  it('adds, replaces and removes [agent] auto_compact, leaving the rest of the file as written', () => {
    const withAgent = `${FILE}[agent]\nmax_steps = 200\n`;
    const set = `${FILE}\n[agent]\nauto_compact = 400000\n`;
    expect(renderAutoCompactTokens(FILE, 400_000)).toBe(set);
    expect(renderAutoCompactTokens(withAgent, 400_000)).toBe(`${FILE}[agent]\nmax_steps = 200\nauto_compact = 400000\n`);
    expect(renderAutoCompactTokens(set, 1_000_000)).toBe(`${FILE}\n[agent]\nauto_compact = 1000000\n`);
    // Clearing keeps a table that still has keys and drops one this command created.
    expect(renderAutoCompactTokens(`${FILE}[agent]\nmax_steps = 200\nauto_compact = 400000\n`, null)).toBe(withAgent);
    expect(renderAutoCompactTokens(set, null)).toBe(FILE);
    expect(renderAutoCompactTokens(FILE, null)).toBe(FILE);
  });

  it('keeps a following table, trailing comments and a missing final newline intact', () => {
    const file = '# top comment\n[agent]\n# keep the agents table\nmax_steps = 200\n# about approval\n\n[approval]\nmode = "ask"';
    const next = renderAutoCompactTokens(file, 400_000);
    // The key follows the table's last key, above the comment that describes the next table.
    expect(next).toBe('# top comment\n[agent]\n# keep the agents table\nmax_steps = 200\nauto_compact = 400000\n# about approval\n\n[approval]\nmode = "ask"');
    // A table with a comment of its own survives clearing.
    expect(renderAutoCompactTokens(next, null)).toBe(file.replace('max_steps = 200\n', 'max_steps = 200\n'));
    expect(renderAutoCompactTokens('# only this command\n[agent]\nauto_compact = 400000', null)).toBe('# only this command');
    // The root-level dotted form names the same key.
    const dotted = `${FILE}agent.auto_compact = 1\n`;
    expect(renderAutoCompactTokens(dotted, 400_000)).toBe(`${FILE}agent.auto_compact = 400000\n`);
    expect(renderAutoCompactTokens(dotted, null)).toBe(FILE);
  });

  it('never splits a value written over several lines', () => {
    const multiLine = `${FILE}[agent]\nmax_steps = 200\ndisabled_tools = [\n  "channel_open",\n  "web_fetch",\n]\n`;
    const next = renderAutoCompactTokens(multiLine, 400_000);
    expect(next).toBe(`${multiLine}auto_compact = 400000\n`);
    // The result must still load: a key inside the array would stop the daemon at its next start.
    expect(parse(next)).toMatchObject({ agent: { max_steps: 200, disabled_tools: ['channel_open', 'web_fetch'], auto_compact: 400_000 } });
    expect(renderAutoCompactTokens(next, null)).toBe(multiLine);
  });

  it('serializes edits of one file so two commands cannot lose each other\'s change', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'unagent-settings-lock-'));
    const file = join(dir, 'settings.toml');
    await writeFile(file, FILE);
    await Promise.all([
      writeAutoCompactTokens(file, 400_000),
      writeSelectedModel(file, { name: 'b' }),
      writeAutoCompactTokens(file, 1_000_000),
    ]);
    const text = await readFile(file, 'utf8');
    expect(text).toContain('auto_compact = 1000000');
    expect(text).not.toContain('auto_compact = 400000');
    expect(text).toContain('name = "b"');
    expect(text).not.toContain('deepseek-flash');
  });

  it('writes the file atomically and skips the write when nothing changes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'unagent-autocompact-'));
    const file = join(dir, 'settings.toml');
    await writeFile(file, FILE);
    await writeAutoCompactTokens(file, 400_000);
    expect(await readFile(file, 'utf8')).toContain('auto_compact = 400000');
    await writeAutoCompactTokens(file, null);
    expect(await readFile(file, 'utf8')).toBe(FILE);
  });
});
