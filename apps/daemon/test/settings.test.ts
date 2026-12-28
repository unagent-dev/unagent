import { chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SETTINGS_TEMPLATE, allowAllRootWarning, applyEnvOverrides, defaultProfile, loadSettings, parseSettings } from '../src/index.ts';
import { selectedModel } from '../src/model-settings.ts';
import { DEFAULT_MEMORY_SETTINGS, readMemorySettings } from '../src/memory-settings.ts';

const tempDir = async (): Promise<string> => mkdtemp(join(tmpdir(), 'unagent-settings-'));
const MODEL = '[model]\nbase_url = "https://api.deepseek.com"\nmodel = "deepseek-flash"\napi_key = "sk-secret"\n';
const parse = (text: string) => parseSettings('s.toml', text);

describe('settings.toml', () => {
  it('creates a commented 0600 reference template on first run and asks for a model', async () => {
    const file = join(await tempDir(), 'settings.toml');
    expect(await loadSettings(file)).toEqual({ status: 'created', file });
    // POSIX permission bits are enforced; Windows maps ACLs to a permissive mode.
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, 'utf8')).toBe(SETTINGS_TEMPLATE);
    expect(SETTINGS_TEMPLATE).toContain('# context_window = 1000000');
    expect(SETTINGS_TEMPLATE).not.toMatch(/^context_window = /m);
    // The reference template ships no active model, so a second load fails with the clear no-model error.
    await expect(loadSettings(file)).rejects.toThrow(/no model is configured/);
  });


  it('reads snake_case keys, defaults and feeds the model plugin without the context window', () => {
    const settings = parse(`${MODEL}context_window = 1_000_000\nreasoning_effort = "max"\nthinking = "enabled"\n\n[model.headers]\n"x-team" = "a"\n\n[approval]\nmode = "allow-all"\ndeny_tools = ["shell"]\n`);
    expect(settings).toEqual({
      models: [{
        name: 'default', plugin: 'model-openai-compat', description: '', contextWindow: 1_000_000,
        config: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', apiKey: 'sk-secret', headers: { 'x-team': 'a' }, reasoningEffort: 'max', thinking: 'enabled' },
      }],
      selectedModel: 'default',
      approval: { mode: 'allow-all', allowTools: [], denyTools: ['shell'], allowCriticalRemoval: false },
      sandbox: { mode: 'auto', network: false, writable: [] }, backgroundTasks: { maxAgentTasks: 16, maxShellProcesses: 16 },
      memory: DEFAULT_MEMORY_SETTINGS,
    });
    // No [agent] table: the loop runs without a step limit.
    expect(defaultProfile('/data', settings).find((entry) => entry.plugin.name === 'loop-default')?.config).toBeUndefined();
    const limited = parse(`${MODEL}\n[agent]\nmax_steps = 200\n`);
    expect(limited.maxSteps).toBe(200);
    expect(defaultProfile('/data', limited).find((entry) => entry.plugin.name === 'loop-default')?.config).toEqual({ maxSteps: 200 });
    const model = defaultProfile('/data', settings).find((entry) => entry.plugin.name === 'model-openai-compat');
    const config = model?.plugin.resolveConfig(model.config) as Record<string, unknown>;
    expect(config).toMatchObject({ apiKey: 'sk-secret', thinking: 'enabled', reasoningEffort: 'max', headers: { 'x-team': 'a' } });
    expect(parse(`${MODEL}web_search = true\n`).models[0]?.config).toMatchObject({ webSearch: true });
    expect(config).not.toHaveProperty('contextWindow');
    expect(parse(MODEL)).toEqual({
      models: [{ name: 'default', plugin: 'model-openai-compat', description: '', contextWindow: 1_000_000, config: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', apiKey: 'sk-secret' } }],
      selectedModel: 'default',
      approval: { mode: 'read-only', allowTools: [], denyTools: [], allowCriticalRemoval: false },
      sandbox: { mode: 'auto', network: false, writable: [] }, backgroundTasks: { maxAgentTasks: 16, maxShellProcesses: 16 },
      memory: DEFAULT_MEMORY_SETTINGS,
    });
  });

  it('reports syntax errors with line and column, and bad fields by their file names', () => {
    expect(() => parse('[model\nx = 1')).toThrow(/s.toml: invalid TOML at line 1, column \d+/);
    expect(() => parse('[model]\nbase_url = "x"\nmodel = "m"\n')).toThrow(/set model.api_key or model.api_key_env/);
    expect(() => parse(`${MODEL}context_window = 10\n`)).toThrow(/model.context_window must be an integer/);
    expect(() => parse(`${MODEL}thinking = "maybe"\n`)).toThrow(/model.thinking must be/);
    expect(() => parse(`${MODEL}web_search = "yes"\n`)).toThrow(/model.web_search must be true or false/);
    expect(() => parse(`${MODEL}\n[agent]\nmax_steps = 0\n`)).toThrow(/agent.max_steps must be a positive integer/);
    expect(() => parse(`${MODEL}\n[agent]\nmax_script_calls = -1\n`)).toThrow(/agent.max_script_calls must be a positive integer/);
    expect(parse(`${MODEL}\n[agent]\nmax_script_calls = 40\n`).maxScriptCalls).toBe(40);
    expect(parse(`${MODEL}\n[agent]\nscript_hint_after = 0\n`).scriptHintAfter).toBe(0);
    expect(() => parse(`${MODEL}\n[agent]\nscript_hint_after = -1\n`)).toThrow(/agent.script_hint_after must be 0 or a positive integer/);
    expect(parse(`${MODEL}\n[agent]\ndefault_presentation = "code"\n`).defaultPresentation).toBe('code');
    expect(parse(`${MODEL}\n[agent]\ndefault_presentation = "auto"\n`).defaultPresentation).toBe('auto');
    expect(() => parse(`${MODEL}\n[agent]\ndefault_presentation = "everything"\n`)).toThrow(/agent.default_presentation must be one of native, code, auto/);
    expect(() => parse(`${MODEL}[approval]\nmode = "everything"\n`)).toThrow(/approval.mode must be one of ask, read-only, allow-all/);
    expect(() => parse(`${MODEL}[approval]\ndeny_tools = "shell"\n`)).toThrow(/approval.deny_tools must be a list of tool names/);
    expect(() => parse('model = "flat"\n')).toThrow(/\[model\] must be a table/);
  });

  it('never echoes the key in errors or warnings', async () => {
    const file = join(await tempDir(), 'settings.toml');
    await writeFile(file, MODEL);
    await chmod(file, 0o644);
    const loaded = await loadSettings(file);
    // The chmod warning is POSIX-only (Windows uses ACLs and emulated modes).
    if (process.platform !== 'win32') {
      expect(loaded.status === 'loaded' && loaded.warnings).toEqual([expect.stringContaining('chmod 600')]);
    } else {
      expect(loaded.status).toBe('loaded');
    }
    expect(JSON.stringify(loaded)).not.toMatch(/warnings.*sk-secret/);
    expect(() => parse(`${MODEL}[approval]\nmode = 1\n`)).not.toThrow(/sk-secret/);
  });

  it('converts an earlier settings.json once and keeps reading the TOML afterwards', async () => {
    const dir = await tempDir();
    const legacy = {
      model: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro', apiKey: 'sk-old', contextWindow: 500_000, thinking: 'disabled' },
      approval: { autoAllow: 'none', denyTools: ['shell'] },
    };
    await writeFile(join(dir, 'settings.json'), JSON.stringify(legacy), { mode: 0o600 });
    const file = join(dir, 'settings.toml');
    const loaded = await loadSettings(file);
    if (loaded.status !== 'loaded') throw new Error('expected loaded');
    expect(loaded.warnings).toEqual([expect.stringContaining('converted')]);
    expect(loaded.settings).toEqual({
      models: [{ name: 'default', plugin: 'model-openai-compat', description: '', contextWindow: 500_000, config: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro', apiKey: 'sk-old', thinking: 'disabled' } }],
      selectedModel: 'default',
      approval: { mode: 'ask', allowTools: [], denyTools: ['shell'], allowCriticalRemoval: false },
      sandbox: { mode: 'auto', network: false, writable: [] }, backgroundTasks: { maxAgentTasks: 16, maxShellProcesses: 16 },
      memory: DEFAULT_MEMORY_SETTINGS,
    });
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    const again = await loadSettings(file);
    expect(again.status === 'loaded' && again.warnings).toEqual([]);
  });


  it('lets environment variables override single fields', () => {
    const settings = parse(MODEL);
    expect(applyEnvOverrides(settings, { UNAGENT_MODEL: 'deepseek-v4-pro', UNAGENT_API_KEY_ENV: 'DS_KEY' }).models[0]?.config).toEqual({
      baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-pro', apiKeyEnv: 'DS_KEY',
    });
    expect(applyEnvOverrides(settings, { UNAGENT_ALLOW_CRITICAL_REMOVAL: '1' }).approval.allowCriticalRemoval).toBe(true);
    expect(applyEnvOverrides(settings, { UNAGENT_ALLOW_CRITICAL_REMOVAL: 'false' }).approval.allowCriticalRemoval).toBe(false);
    expect(applyEnvOverrides(settings, {})).toEqual(settings);
  });

  it('reads selected_model tuning and lets env override it', () => { const configured = parse(`${MODEL}[selected_model]\nname = "default"\ncontext_window = 200000\ntrigger_ratio = 0.6\n`); expect(configured.selectedContextWindow).toBe(200_000); expect(configured.selectedTriggerRatio).toBe(0.6); expect(selectedModel(configured).contextWindow).toBe(200_000); const env = applyEnvOverrides(configured, { UNAGENT_CONTEXT_WINDOW: '1M', UNAGENT_COMPACTION_TRIGGER_RATIO: '0.7' }); expect(selectedModel(env).contextWindow).toBe(1_000_000); expect(env.selectedTriggerRatio).toBe(0.7); expect(applyEnvOverrides(configured, { UNAGENT_MODEL_CONTEXT_WINDOW: '200k', UNAGENT_TRIGGER_RATIO: '0.8' }).selectedTriggerRatio).toBe(0.8); });

  it('warns only when allow-all runs as root', () => {
    expect(allowAllRootWarning(0, 'allow-all')).toContain('root');
    expect(allowAllRootWarning(1000, 'allow-all')).toBeNull();
    expect(allowAllRootWarning(0, 'ask')).toBeNull();
    expect(allowAllRootWarning(undefined, 'allow-all')).toBeNull();
  });
});

it('parses [sandbox] defaults, overrides and validation', () => {
    expect(parse(MODEL).sandbox).toEqual({ mode: 'auto', network: false, writable: [] });
    const custom = parse(`${MODEL}
[sandbox]
mode = "off"
network = true
writable = ["/tmp/x", "/data/w"]
`);
    expect(custom.sandbox).toEqual({ mode: 'off', network: true, writable: ['/tmp/x', '/data/w'] });
    expect(() => parse(`${MODEL}[sandbox]\nmode = "nope"\n`)).toThrow(/sandbox.mode/);
    expect(() => parse(`${MODEL}[sandbox]\nnetwork = "yes"\n`)).toThrow(/sandbox.network/);
  });

it('parses persistent approval sandbox/fs_scope isolation overrides', () => {
    expect(parse(MODEL).approval.sandbox).toBeUndefined();
    expect(parse(MODEL).approval.fsScope).toBeUndefined();
    const locked = parse(`${MODEL}
[approval]
mode = "allow-all"
sandbox = "on"
fs_scope = "workspace"
`);
    expect(locked.approval).toMatchObject({ mode: 'allow-all', sandbox: 'on', fsScope: 'workspace' });
    expect(() => parse(`${MODEL}[approval]\nsandbox = "maybe"\n`)).toThrow(/approval\.sandbox/);
    expect(() => parse(`${MODEL}[approval]\nfs_scope = "root"\n`)).toThrow(/approval\.fs_scope/);
  });

describe('[memory] settings', () => {
  it('fills every default when [memory] is absent', () => {
    expect(parse(MODEL).memory).toEqual({
      mode: 'manual',
      useMemories: true,
      registerTools: true,
      maxSectionChars: 12_000,
      extraction: {
        enabled: false,
        maxSessionAgeDays: 30,
        minSessionIdleHours: 6,
        maxSessionsPerTick: 2,
        redactSecrets: true,
        minConfidence: 0.55,
      },
      consolidation: {
        enabled: false,
        maxRecords: 128,
        cooldownMinutes: 60,
        summaryMaxChars: 10_000,
      },
    });
    expect(parse(MODEL).memory).toBe(DEFAULT_MEMORY_SETTINGS);
  });

  it('parses snake_case TOML keys into camelCase settings', () => {
    const settings = parse(`${MODEL}
[memory]
mode = "auto"
use_memories = false
register_tools = false
max_section_chars = 20000

[memory.extraction]
enabled = true
max_session_age_days = 7
min_session_idle_hours = 1.5
max_sessions_per_tick = 4
redact_secrets = false
min_confidence = 0.42

[memory.consolidation]
enabled = true
max_records = 64
cooldown_minutes = 30
summary_max_chars = 5000
`);
    expect(settings.memory).toEqual({
      mode: 'auto',
      useMemories: false,
      registerTools: false,
      maxSectionChars: 20_000,
      extraction: {
        enabled: true,
        maxSessionAgeDays: 7,
        minSessionIdleHours: 1.5,
        maxSessionsPerTick: 4,
        redactSecrets: false,
        minConfidence: 0.42,
      },
      consolidation: {
        enabled: true,
        maxRecords: 64,
        cooldownMinutes: 30,
        summaryMaxChars: 5000,
      },
    });
  });

  it('fills defaults inside partial tables and accepts boundary values', () => {
    const settings = parse(`${MODEL}
[memory]
mode = "off"
max_section_chars = 1000

[memory.extraction]
min_session_idle_hours = 0

[memory.consolidation]
max_records = 1000
cooldown_minutes = 10080
summary_max_chars = 100000
`);
    expect(settings.memory.mode).toBe('off');
    expect(settings.memory.maxSectionChars).toBe(1000);
    expect(settings.memory.useMemories).toBe(true);
    expect(settings.memory.extraction).toMatchObject({ minSessionIdleHours: 0, maxSessionAgeDays: 30 });
    expect(settings.memory.consolidation).toMatchObject({ maxRecords: 1000, cooldownMinutes: 10080, summaryMaxChars: 100_000 });
    const upper = parse(`${MODEL}[memory]\nmax_section_chars = 100000\n[memory.extraction]\nmax_session_age_days = 365\nmin_session_idle_hours = 168\nmax_sessions_per_tick = 20\n`);
    expect(upper.memory.maxSectionChars).toBe(100_000);
    expect(upper.memory.extraction).toMatchObject({ maxSessionAgeDays: 365, minSessionIdleHours: 168, maxSessionsPerTick: 20 });
  });

  it('ignores unknown keys like the other settings sections', () => {
    expect(() => parse(`${MODEL}[memory]\nfuture_flag = true\n[memory.extraction]\nunknown = 1\n`)).not.toThrow();
  });

  it('documents every default as commented reference in SETTINGS_TEMPLATE', () => {
    // All sections are present as documentation, but nothing is active by default.
    expect(SETTINGS_TEMPLATE).toContain('# [approval]');
    expect(SETTINGS_TEMPLATE).toContain('# mode = "read-only"');
    expect(SETTINGS_TEMPLATE).toContain('# [memory]');
    expect(SETTINGS_TEMPLATE).toContain('# mode = "manual"');
    expect(SETTINGS_TEMPLATE).toContain('# max_section_chars = 12000');
    expect(SETTINGS_TEMPLATE).toContain('# [memory.extraction]');
    expect(SETTINGS_TEMPLATE).toContain('# [memory.consolidation]');
    expect(SETTINGS_TEMPLATE).toContain('# [agent]');
    expect(SETTINGS_TEMPLATE).toContain('# [mcp.servers.');
    expect(SETTINGS_TEMPLATE).toContain('# [capabilities.');
    // No active (uncommented) configuration tables/values: a fresh template is a valid empty file.
    expect(SETTINGS_TEMPLATE).not.toMatch(/^mode = /m);
    expect(SETTINGS_TEMPLATE).not.toMatch(/^\[model\]/m);
    expect(SETTINGS_TEMPLATE).not.toContain('replace-with-your-key');
  });

  it('rejects invalid mode, table and boolean/number types with file and [memory] path', () => {
    const bad = (toml: string) => expect(() => parse(`${MODEL}\n${toml}`));
    bad('[memory]\nmode = "maybe"').toThrow(/s\.toml: \[memory\] mode must be one of off, manual, assist, auto/);
    bad('[memory]\nmode = 3').toThrow(/s\.toml: \[memory\] mode must be one of/);
    expect(() => readMemorySettings('s.toml', 'manual')).toThrow(/s\.toml: \[memory\] must be a table/);
    expect(() => readMemorySettings('s.toml', [])).toThrow(/s\.toml: \[memory\] must be a table/);
    bad('[memory]\nuse_memories = "yes"').toThrow(/s\.toml: \[memory\] use_memories must be true or false/);
    bad('[memory]\nregister_tools = 1').toThrow(/s\.toml: \[memory\] register_tools must be true or false/);
    bad('[memory]\nmax_section_chars = 12.5').toThrow(/s\.toml: \[memory\] max_section_chars must be an integer/);
    bad('[memory]\nmax_section_chars = 999').toThrow(/s\.toml: \[memory\] max_section_chars must be between 1000 and 100000/);
    bad('[memory]\nmax_section_chars = 100001').toThrow(/between 1000 and 100000/);
  });

  it('rejects invalid [memory.extraction] values with the nested path', () => {
    const bad = (toml: string) => expect(() => parse(`${MODEL}\n${toml}`));
    bad('[memory.extraction]\nenabled = "yes"').toThrow(/s\.toml: \[memory\.extraction\] enabled must be true or false/);
    bad('[memory.extraction]\nmax_session_age_days = 0').toThrow(/\[memory\.extraction\] max_session_age_days must be between 1 and 365/);
    bad('[memory.extraction]\nmax_session_age_days = 366').toThrow(/between 1 and 365/);
    bad('[memory.extraction]\nmax_session_age_days = 1.5').toThrow(/max_session_age_days must be an integer/);
    bad('[memory.extraction]\nmin_session_idle_hours = "6"').toThrow(/min_session_idle_hours must be a number/);
    bad('[memory.extraction]\nmin_session_idle_hours = -0.1').toThrow(/min_session_idle_hours must be between 0 and 168/);
    bad('[memory.extraction]\nmin_session_idle_hours = 169').toThrow(/between 0 and 168/);
    bad('[memory.extraction]\nmax_sessions_per_tick = 0').toThrow(/max_sessions_per_tick must be between 1 and 20/);
    bad('[memory.extraction]\nredact_secrets = 0').toThrow(/redact_secrets must be true or false/);
    bad('[memory]\nextraction = []').toThrow(/\[memory\.extraction\] must be a table/);
  });

  it('rejects invalid [memory.consolidation] values with the nested path', () => {
    const bad = (toml: string) => expect(() => parse(`${MODEL}\n${toml}`));
    bad('[memory.consolidation]\nenabled = 1').toThrow(/\[memory\.consolidation\] enabled must be true or false/);
    bad('[memory.consolidation]\nmax_records = 0').toThrow(/max_records must be between 1 and 1000/);
    bad('[memory.consolidation]\nmax_records = 1001').toThrow(/between 1 and 1000/);
    bad('[memory.consolidation]\nmax_records = 12.5').toThrow(/max_records must be an integer/);
    bad('[memory.consolidation]\ncooldown_minutes = 0').toThrow(/cooldown_minutes must be between 1 and 10080/);
    bad('[memory.consolidation]\ncooldown_minutes = 10081').toThrow(/between 1 and 10080/);
    bad('[memory.consolidation]\nsummary_max_chars = 999').toThrow(/summary_max_chars must be between 1000 and 100000/);
    bad('[memory.consolidation]\nsummary_max_chars = "many"').toThrow(/summary_max_chars must be an integer/);
    bad('[memory]\nconsolidation = false').toThrow(/\[memory\.consolidation\] must be a table/);
  });

  it('throws config_invalid carrying the given file name', () => {
    try {
      readMemorySettings('/home/u/.unAgent/settings.toml', { mode: 'nope' });
      throw new Error('expected readMemorySettings to throw');
    } catch (error) {
      expect((error as { code?: string }).code).toBe('config_invalid');
      expect((error as Error).message).toMatch(/^\/home\/u\/\.unAgent\/settings\.toml: \[memory\] /);
    }
  });

  it('parses [steer].envelope and rejects a non-boolean value', () => {
    expect(parse(`${MODEL}\n[steer]\nenvelope = false\n`).steer).toEqual({ envelope: false });
    expect(parse(`${MODEL}\n[steer]\n`).steer).toEqual({});
    expect(() => parse(`${MODEL}\n[steer]\nenvelope = "yes"\n`)).toThrow(/steer\.envelope must be a boolean/);
  });
});
