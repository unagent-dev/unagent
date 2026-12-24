import { describe, expect, it } from 'vitest';
import { applyEnvOverrides, parseSettings } from '../src/settings.ts';

const MODEL = '[model]\nbase_url = "https://api.deepseek.com"\nmodel = "deepseek-flash"\napi_key = "sk-secret"\n';

describe('background task settings', () => {
  it('fills defaults and parses snake_case limits', () => {
    expect(parseSettings('s.toml', MODEL).backgroundTasks).toEqual({ maxAgentTasks: 16, maxShellProcesses: 16 });
    const custom = parseSettings('s.toml', `${MODEL}
[background_tasks]
max_agent_tasks = 32
max_shell_processes = 24
`);
    expect(custom.backgroundTasks).toEqual({ maxAgentTasks: 32, maxShellProcesses: 24 });
  });

  it('validates TOML and environment overrides', () => {
    expect(() => parseSettings('s.toml', `${MODEL}[background_tasks]\nmax_agent_tasks = 0\n`)).toThrow(/background_tasks.max_agent_tasks/);
    const settings = parseSettings('s.toml', MODEL);
    const env = applyEnvOverrides(settings, {
      UNAGENT_MAX_BACKGROUND_AGENT_TASKS: '40',
      UNAGENT_MAX_BACKGROUND_SHELL_PROCESSES: '24',
    });
    expect(env.backgroundTasks).toEqual({ maxAgentTasks: 40, maxShellProcesses: 24 });
    expect(() => applyEnvOverrides(settings, { UNAGENT_MAX_BACKGROUND_SHELL_PROCESSES: 'nope' })).toThrow(/UNAGENT_MAX_BACKGROUND_SHELL_PROCESSES/);
  });
});
