import { describe, expect, it } from 'vitest';
import { modelEntries } from '../src/profile.ts';
import { DEFAULT_MEMORY_SETTINGS } from '../src/memory-settings.ts';
import { DEFAULT_BACKGROUND_TASKS_SETTINGS } from '../src/background-tasks-settings.ts';
import type { Settings } from '../src/settings.ts';

const settings = (models: Settings['models'], providers: Settings['providers'] = []): Settings => ({
  models,
  selectedModel: models[0]?.name ?? 'claude',
  approval: { mode: 'read-only', allowTools: [], denyTools: [] },
  sandbox: { mode: 'auto', network: false, writable: [] },
  backgroundTasks: DEFAULT_BACKGROUND_TASKS_SETTINGS,
  memory: DEFAULT_MEMORY_SETTINGS,
  providers,
});

describe('model entry capabilities', () => {
  it('gives an Anthropic model its plugin effort ladder', () => {
    const [entry] = modelEntries(settings([
      { name: 'claude', plugin: 'model-anthropic', description: '', contextWindow: 200_000, config: { model: 'claude-opus-5-5' } },
    ]));
    expect(entry?.info?.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('leaves endpoints without a declared ladder to discovery', () => {
    const [entry] = modelEntries(settings([
      { name: 'deepseek', plugin: 'model-openai-compat', description: '', contextWindow: 128_000, config: { model: 'deepseek-flash' } },
    ]));
    expect(entry?.info).toBeUndefined();
  });


});
