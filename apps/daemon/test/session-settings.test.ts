import { describe, expect, it } from 'vitest';
import { parseSettings } from '../src/settings.ts';
import { sessionConfigFromSettings } from '../src/session-settings.ts';

const MODEL = '[model]\nbase_url = "https://api.deepseek.com"\nmodel = "deepseek-flash"\napi_key = "sk-secret"\n';
const parse = (text: string) => parseSettings('s.toml', text);

describe('sessionConfigFromSettings', () => {
  it('maps [agent] max_steps to maxSteps and omits the key when unset', () => {
    const configured = sessionConfigFromSettings(parse(`${MODEL}\n[agent]\nmax_steps = 200\n`));
    expect(configured.maxSteps).toBe(200);
    expect(configured.maxContextTokens).toBe(1_000_000);
    expect(Object.keys(configured).sort()).toEqual(['approvalBaseline', 'maxContextTokens', 'maxSteps', 'pluginSettings', 'toolDeferral']);

    const absent = sessionConfigFromSettings(parse(MODEL));
    expect(absent.maxSteps).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(absent, 'maxSteps')).toBe(false);
    expect(Object.keys(absent).sort()).toEqual(['approvalBaseline', 'maxContextTokens', 'pluginSettings', 'toolDeferral']);
  });

  it('uses selected_model context and ratio for compaction limits', () => {
    const settings = parse(`${MODEL}[selected_model]\nname = "default"\ncontext_window = 200000\ntrigger_ratio = 0.6\n`);
    const config = sessionConfigFromSettings(settings);
    expect(config.maxContextTokens).toBe(200_000);
    expect(config.compactionTriggerRatio).toBe(0.6);
  });

  it('maps [agent] disabled_tools, omits it when unset and rejects anything but tool names', () => {
    const settings = (value: string) => parse(`${MODEL}\n[agent]\ndisabled_tools = ${value}\n`);
    expect(sessionConfigFromSettings(settings('["channel_open", "github.search", "channel_open"]')).disabledTools).toEqual(['channel_open', 'github.search']);
    expect(sessionConfigFromSettings(parse(MODEL))).not.toHaveProperty('disabledTools');
    for (const bad of ['"channel_open"', '[1]', '["channel_*"]']) {
      expect(() => settings(bad)).toThrow(/agent.disabled_tools must be a list of exact tool names/);
    }
  });

  it('maps [agent] defer_tools (on unless set to false) and always_loaded_tools', () => {
    expect(sessionConfigFromSettings(parse(MODEL)).toolDeferral).toEqual({});
    expect(sessionConfigFromSettings(parse(`${MODEL}\n[agent]\ndefer_tools = true\nalways_loaded_tools = ["web_fetch", "web_fetch"]\n`)).toolDeferral).toEqual({ alwaysLoaded: ['web_fetch'] });
    // Off wins over the extra names, which then mean nothing.
    // Off is an explicit null, so a resumed session keeps it off over the on-by-default setting.
    expect(sessionConfigFromSettings(parse(`${MODEL}\n[agent]\ndefer_tools = false\nalways_loaded_tools = ["web_fetch"]\n`)).toolDeferral).toBeNull();
    for (const bad of ['defer_tools = "true"', 'always_loaded_tools = ["web_*"]']) {
      expect(() => parse(`${MODEL}\n[agent]\n${bad}\n`)).toThrow(/agent\.(defer_tools must be true or false|always_loaded_tools must be a list of exact tool names)/);
    }
  });

  it('maps [agent] auto_compact to autoCompactTokens, omits it when unset and rejects anything but a positive integer', () => {
    expect(sessionConfigFromSettings(parse(`${MODEL}\n[agent]\nauto_compact = 400000\n`)).autoCompactTokens).toBe(400_000);
    const absent = sessionConfigFromSettings(parse(MODEL));
    expect(Object.prototype.hasOwnProperty.call(absent, 'autoCompactTokens')).toBe(false);
    for (const bad of ['0', '999', '-5', '1.5', '"400k"', '1e30']) {
      expect(() => parse(`${MODEL}\n[agent]\nauto_compact = ${bad}\n`)).toThrow(/agent\.auto_compact must be a whole number of tokens of at least 1000/);
    }
  });

  it('maps tool deferral and auto compaction together without dropping either setting', () => {
    const config = sessionConfigFromSettings(parse(`${MODEL}\n[agent]\ndefer_tools = true\nalways_loaded_tools = ["web_fetch"]\nauto_compact = 400000\n`));
    expect(config.toolDeferral).toEqual({ alwaysLoaded: ['web_fetch'] });
    expect(config.autoCompactTokens).toBe(400_000);
  });

  it('maps [agent] default_presentation to defaultPresentation and omits it when unset', () => {
    const code = sessionConfigFromSettings(parse(`${MODEL}\n[agent]\ndefault_presentation = "code"\n`));
    expect(code.defaultPresentation).toBe('code');
    const absent = sessionConfigFromSettings(parse(MODEL));
    expect(absent.defaultPresentation).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(absent, 'defaultPresentation')).toBe(false);
  });

  it.each(['ask', 'read-only', 'allow-all'])('maps approval mode "%s" plus lists into approvalBaseline', (mode) => {
    const result = sessionConfigFromSettings(parse(`${MODEL}
[approval]
mode = "${mode}"
allow_tools = ["read_file", "grep"]
deny_tools = ["shell"]
`));
    expect(result.approvalBaseline).toEqual({ mode, allowTools: ['read_file', 'grep'], denyTools: ['shell'], allowCriticalRemoval: false });
  });

  it('returns a fresh partial carrying only maxSteps and the full approval baseline', () => {
    const settings = parse(`${MODEL}
[agent]
max_steps = 200
max_script_calls = 4
script_hint_after = 2

[approval]
mode = "ask"
allow_tools = ["read_file"]
deny_tools = ["shell"]

[mcp.servers.github]
command = "npx"
args = ["-y", "server-github"]
`);
    expect(settings.maxSteps).toBe(200);
    expect(settings.models).toHaveLength(1);
    expect(settings.mcp).toHaveLength(1);

    const first = sessionConfigFromSettings(settings);
    const second = sessionConfigFromSettings(settings);
    expect(first).not.toBe(second);
    expect(first.maxSteps).toBe(200);
    expect(first.maxContextTokens).toBe(1_000_000);
    expect(first.approvalBaseline).toEqual({ mode: 'ask', allowTools: ['read_file'], denyTools: ['shell'], allowCriticalRemoval: false });
    expect(Object.keys(first).sort()).toEqual(['approvalBaseline', 'maxContextTokens', 'maxSteps', 'pluginSettings', 'toolDeferral']);
    expect(first.pluginSettings).toEqual({
      'memory-local': { mode: 'manual', useMemories: true, maxSectionChars: 12000, registerTools: true },
    });

    // Process-level and plugin-only operator settings must not leak into the session partial.
    for (const key of [
      'maxScriptCalls',
      'scriptHintEvery',
      'models',
      'selectedModel',
      'providers',
      'mcp',
      'memory',
      'agents',
      'approval',
    ] as const) {
      expect(first).not.toHaveProperty(key);
    }

    // Each call builds fresh arrays; mutating one cannot affect the source or another call.
    first.approvalBaseline?.allowTools.push('mutated');
    expect(second.approvalBaseline?.allowTools).toEqual(['read_file']);
    expect(sessionConfigFromSettings(settings).approvalBaseline?.allowTools).toEqual(['read_file']);
  });
});
