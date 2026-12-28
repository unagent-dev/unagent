import { describe, expect, it, vi } from 'vitest';
import type { CommandContext, ModelChoice, ModelProviderStatus } from '@unagent/contracts';
import { compactionRatioCommand } from '../src/compaction-ratio.ts';
import { modelCommand } from '../src/model.ts';

const choice = (provider: string, id: string): ModelChoice => ({
  name: `${provider}/${id}`,
  provider,
  description: '',
  contextWindow: 128_000,
});

const runModel = async (args: string, session: Record<string, unknown>) => {
  const ctx = { args, session } as unknown as CommandContext;
  return modelCommand.run(ctx);
};

const baseSession = (overrides: Record<string, unknown> = {}) => ({
  models: () => [choice('p', 'm1')],
  model: () => 'p/m1',
  reasoningEffort: () => null,
  syncModels: vi.fn(async () => undefined),
  modelProviderStatuses: vi.fn(async () => [] as ModelProviderStatus[]),
  refreshModelProvider: vi.fn(async () => ({ name: 'p', state: 'ready' as const, modelCount: 1 })),
  ...overrides,
});

const menuOf = (result: Awaited<ReturnType<typeof runModel>>) => {
  const action = result.actions[0];
  if (action?.type !== 'menu') throw new Error(`expected menu, got ${JSON.stringify(action)}`);
  return action.menu;
};

describe('/model context window', () => {
  it('parses k/M suffixes and passes the window to setModel', async () => {
    const setModel = vi.fn(async () => 'now' as const);
    const session = baseSession({ setModel });

    await runModel('p/m1 200k', session);
    expect(setModel).toHaveBeenLastCalledWith('p/m1', null, 200_000);

    await runModel('p/m1 high 1M', session);
    expect(setModel).toHaveBeenLastCalledWith('p/m1', 'high', 1_000_000);
  });

  it('opens the two-field panel form after choosing a model', async () => {
    const menu = menuOf(await runModel('', baseSession()));
    expect(menu.items.some((item) => item.command === 'tui:form p/m1 default')).toBe(true);
  });
});

describe('/compaction-ratio', () => {
  it('accepts 0 < ratio <= 1 and rejects out-of-range values', async () => {
    const setRatio = vi.fn(async () => undefined);
    const session = baseSession({ setCompactionTriggerRatio: setRatio });
    const ctx = { args: '0.6', session } as unknown as CommandContext;
    await compactionRatioCommand.run(ctx);
    expect(setRatio).toHaveBeenCalledWith(0.6);

    await compactionRatioCommand.run({ ...ctx, args: '0' });
    expect(setRatio).toHaveBeenLastCalledWith(0);
    for (const args of ['-0.1', '1.5', 'abc']) {
      await compactionRatioCommand.run({ ...ctx, args });
    }
    expect(setRatio).toHaveBeenCalledTimes(2);
  });
});

describe('/model provider status menu', () => {
  it('opens immediately with a loading row, spinner flag, reload item and live poll hint', async () => {
    const statuses: ModelProviderStatus[] = [{ name: 'p', state: 'loading', modelCount: 1 }];
    const session = baseSession({ modelProviderStatuses: vi.fn(async () => statuses) });
    const menu = menuOf(await runModel('', session));

    expect(menu.items.some((item) => item.loading === true && item.label.includes('Loading'))).toBe(true);
    expect(menu.items.some((item) => item.command === 'model reload p')).toBe(true);
    expect(menu.live?.pollMs).toBe(900);
    expect((session as { syncModels: ReturnType<typeof vi.fn> }).syncModels).toHaveBeenCalled();
  });

  it('shows the failure reason and stops polling on error', async () => {
    const statuses: ModelProviderStatus[] = [
      { name: 'p', state: 'error', modelCount: 1, error: 'p: GET http://x returned 500', stale: true },
    ];
    const session = baseSession({ modelProviderStatuses: vi.fn(async () => statuses) });
    const menu = menuOf(await runModel('', session));

    const errorItem = menu.items.find((item) => item.tone === 'error');
    expect(errorItem?.label).toContain('500');
    expect(menu.items.some((item) => item.label.includes('cached'))).toBe(true);
    expect(menu.live).toBeUndefined();
  });

  it('reloads only the named provider via the reload command', async () => {
    const refresh = vi.fn(async () => ({ name: 'p', state: 'ready' as const, modelCount: 1 }));
    const session = baseSession({ refreshModelProvider: refresh });
    const result = await runModel('reload p', session);
    expect(refresh).toHaveBeenCalledWith('p');
    expect(result.actions[0]?.type).toBe('menu');
  });

  it('includes a still-loading provider as a tab before its models arrive', async () => {
    const statuses: ModelProviderStatus[] = [{ name: 'slow', state: 'loading', modelCount: 0 }];
    const session = baseSession({
      models: () => [choice('p', 'm1')],
      modelProviderStatuses: vi.fn(async () => statuses),
    });
    const menu = menuOf(await runModel('', session));
    expect(menu.tabs?.map((tab) => tab.label)).toContain('slow');
  });
});
