import { definePlugin, type ModelInfo, type ModelProvider } from '@unagent/contracts';
import { FakeModel, callTool, eventsOfType, hang, say, testProfile, type MemorySessionStore } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, localPrincipal, type Kernel, type ModelEntrySpec } from '../src/index.ts';
import { commandsCore } from '@unagent/plugin-commands-core';
import { multiagentDefault } from '@unagent/plugin-multiagent-default';
import type { PluginEntry, Services, SessionId } from '@unagent/contracts';

const me = localPrincipal('test');
const kernels: Kernel[] = [];
afterEach(async () => {
  for (const kernel of kernels.splice(0)) await kernel.dispose();
});

/** A model plugin standing in for model-openai-compat: it provides the provider it is given. */
const entry = (name: string, provider: ModelProvider, contextWindow = 128_000, description = '', info?: ModelInfo, providerName?: string): ModelEntrySpec => ({
  name,
  provider: providerName ?? name,
  description,
  contextWindow,
  ...(info === undefined ? {} : { info }),
  plugin: definePlugin({
    name: `model-${name}`,
    provides: ['model'],
    resolveConfig: () => undefined,
    apply(ctx) {
      ctx.provide('model', provider);
    },
  }),
});

/** Enough workspace for a subagent to spawn: it resolves a cwd and opens it. */
const openWorkspace: Services['workspace'] = {
  contract: 'workspace@1',
  open: async (cwd) => ({
    root: cwd,
    fs: {
      resolve: async (path) => (path.startsWith('/') ? path : `${cwd}/${path}`),
      readText: async () => '', writeText: async () => undefined, glob: async () => [],
    },
    shell: { exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) },
  }),
};

const boot = async (options: { models: ModelEntrySpec[]; selectedModel?: string; initialEffort?: string; store?: MemorySessionStore; model?: ModelProvider; extra?: PluginEntry[]; workspace?: Services['workspace'] }) => {
  const { plugins, store } = testProfile({
    model: options.model ?? new FakeModel([]), store: options.store,
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
  });
  const kernel = await createKernel({
    plugins: [...plugins, { plugin: commandsCore }, ...(options.extra ?? [])],
    models: options.models,
    ...(options.selectedModel === undefined ? {} : { selectedModel: options.selectedModel }),
    ...(options.initialEffort === undefined ? {} : { initialEffort: options.initialEffort }),
  });
  kernels.push(kernel);
  return { kernel, store: store as MemorySessionStore };
};

const ask = async (kernel: Kernel, sessionId: Parameters<Kernel['sessions']['require']>[0], text: string): Promise<void> => {
  await kernel.sessions.require(sessionId).submit(text, 'test');
  await kernel.sessions.require(sessionId).whenIdle();
};

describe('switching the model of a session', () => {
  it('starts on the window of the model the settings file selected', async () => {
    const alpha = new FakeModel([say('ok')]);
    // The session config says 1M (the default); the selected model says 128k and wins.
    const { kernel } = await boot({ model: alpha, models: [entry('alpha', alpha, 128_000)], selectedModel: 'alpha' });
    const session = await kernel.sessions.create({ cwd: '/w' });
    expect(session.info().contextLimit).toBe(128_000);
  });

  it('sends the next request to the new provider and follows its context window', async () => {
    const alpha = new FakeModel([say('from alpha')]);
    const beta = new FakeModel([say('from beta')]);
    const { kernel } = await boot({ model: alpha, models: [entry('alpha', alpha, 1_000_000), entry('beta', beta, 128_000)], selectedModel: 'alpha' });
    const session = await kernel.sessions.create({ cwd: '/w' });
    expect(session.modelName()).toBe('alpha');
    expect(session.info().contextLimit).toBe(1_000_000);

    await ask(kernel, session.id, 'hi');
    expect(alpha.requests).toHaveLength(1);
    // Two more switches in the same session: the old shadow is dropped before the new
    // one is provided, so the third model really serves the next request.
    expect(await session.setModel('beta', 'test')).toBe('now');
    expect(await session.setModel('alpha', 'test')).toBe('now');
    await ask(kernel, session.id, 'again');
    expect(alpha.requests).toHaveLength(2);
    expect(beta.requests).toHaveLength(0);

    expect(await session.setModel('beta', 'test')).toBe('now');
    expect(session.modelName()).toBe('beta');
    expect(session.info().contextLimit).toBe(128_000);
    const changed = eventsOfType(session.log.events, 'model/changed').at(-1);
    expect(changed).toMatchObject({ model: 'beta', provider: 'beta', contextWindow: 128_000, by: 'test' });

    await ask(kernel, session.id, 'again');
    expect(beta.requests).toHaveLength(1);
    // alpha served two turns before the last switch; nothing went to it after.
    expect(alpha.requests).toHaveLength(2);
  });

  it('applies and restores a context-window override', async () => { const alpha = new FakeModel([say('ok')]); const { kernel, store } = await boot({ model: alpha, models: [entry('alpha', alpha, 1_000_000)], selectedModel: 'alpha' }); const session = await kernel.sessions.create({ cwd: '/w' });
    expect(await session.setModel('alpha', 'test', null, 200_000)).toBe('now'); expect(session.info().contextLimit).toBe(200_000); expect(eventsOfType(session.log.events, 'model/changed').at(-1)).toMatchObject({ model: 'alpha', contextWindow: 200_000 });
    const second = await boot({ model: alpha, models: [entry('alpha', alpha, 1_000_000)], selectedModel: 'alpha', store }); const { session: resumed } = await second.kernel.sessions.resume(session.id); expect(resumed.info().contextLimit).toBe(200_000); });

  it('waits for the turn boundary, so one assistant message never mixes providers', async () => {
    const alpha = new FakeModel([hang([{ type: 'text.delta', text: 'thinking' }])]);
    const beta = new FakeModel([say('from beta')]);
    const { kernel } = await boot({ model: alpha, models: [entry('alpha', alpha), entry('beta', beta)], selectedModel: 'alpha' });
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.submit('hi', 'test');
    await alpha.hanging();

    expect(await session.setModel('beta', 'test')).toBe('next-turn');
    expect(session.modelName()).toBe('alpha');
    expect(eventsOfType(session.log.events, 'model/changed')).toHaveLength(0);

    session.interrupt();
    await session.whenIdle();
    // The boundary came and the pending switch was applied there.
    expect(session.modelName()).toBe('beta');
    expect(eventsOfType(session.log.events, 'model/changed')).toHaveLength(1);
  });

  it('changes nothing for a name it does not have', async () => {
    const alpha = new FakeModel([say('ok')]);
    const { kernel } = await boot({ model: alpha, models: [entry('alpha', alpha)], selectedModel: 'alpha' });
    const session = await kernel.sessions.create({ cwd: '/w' });
    await expect(session.setModel('nope', 'test')).rejects.toMatchObject({ code: 'model_unknown' });
    expect(session.modelName()).toBe('alpha');
    expect(eventsOfType(session.log.events, 'model/changed')).toHaveLength(0);
  });

  it('keeps the model across a daemon restart', async () => {
    const alpha = new FakeModel([say('from alpha')]);
    const beta = new FakeModel([say('from beta'), say('after resume')]);
    const first = await boot({ model: alpha, models: [entry('alpha', alpha), entry('beta', beta)], selectedModel: 'alpha' });
    const session = await first.kernel.sessions.create({ cwd: '/w' });
    await session.setModel('beta', 'test');
    await ask(first.kernel, session.id, 'before');

    const second = await boot({ model: alpha, models: [entry('alpha', alpha), entry('beta', beta)], selectedModel: 'alpha', store: first.store });
    const { session: resumed } = await second.kernel.sessions.resume(session.id);
    expect(resumed.modelName()).toBe('beta');
    expect(resumed.info().contextLimit).toBe(128_000);
    await ask(second.kernel, resumed.id, 'after');
    expect(beta.requests).toHaveLength(2);
    expect(alpha.requests).toHaveLength(0);
  });

  it('resolves an old normalized log name using the logged provider when raw ids collide', async () => {
    const codex = new FakeModel([say('from codex')]);
    const gateway = new FakeModel([say('from gateway')]);
    const models = [
      entry('codex/demo-1.2', codex, 272_000, '', { id: 'demo-1.2' }, 'codex'),
      entry('gateway/demo-1.2', gateway, 272_000, '', { id: 'demo-1.2' }, 'gateway'),
    ];
    const first = await boot({ model: codex, models, selectedModel: 'codex/demo-1.2' });
    const session = await first.kernel.sessions.create({ cwd: '/w' });
    await session.log.append({
      type: 'model/changed',
      model: 'demo-1-2',
      provider: 'codex',
      contextWindow: 272_000,
      by: 'test',
    });

    const second = await boot({ model: codex, models, selectedModel: 'codex/demo-1.2', store: first.store });
    const { session: resumed } = await second.kernel.sessions.resume(session.id);
    expect(resumed.modelName()).toBe('codex/demo-1.2');
    await ask(second.kernel, resumed.id, 'after');
    expect(codex.requests).toHaveLength(1);
    expect(gateway.requests).toHaveLength(0);
  });

  it.each([
    { reason: 'the recorded provider is gone', candidates: [['gateway', 'demo-1.2']] },
    { reason: 'two ids normalize alike', candidates: [['codex', 'demo-1.2'], ['codex', 'demo-1-2']] },
  ])('refuses to guess a legacy model when $reason', async ({ candidates }) => {
    const first = await boot({ models: [entry('default', new FakeModel())] });
    const session = await first.kernel.sessions.create({ cwd: '/w' });
    await session.log.append({ type: 'model/changed', model: 'demo-1-2', provider: 'codex', contextWindow: 128_000, by: 'test' });
    const models = candidates.map(([provider, id]) => entry(`${provider}/${id}`, new FakeModel(), 128_000, '', { id }, provider));
    const second = await boot({ models, store: first.store });
    await expect(second.kernel.sessions.resume(session.id)).rejects.toMatchObject({ code: 'config_invalid' });
  });

  it('persists the tool presentation and restores it on resume', async () => {
    const alpha = new FakeModel([say('ok')]);
    const first = await boot({ model: alpha, models: [entry('alpha', alpha)], selectedModel: 'alpha' });
    const session = await first.kernel.sessions.create({ cwd: '/w' });
    expect(session.presentation()).toBe('native');
    await session.setPresentation('code', 'test');
    expect(session.presentation()).toBe('code');
    expect(eventsOfType(session.log.events, 'presentation/changed').at(-1)).toMatchObject({ presentation: 'code' });

    const second = await boot({ model: alpha, models: [entry('alpha', alpha)], selectedModel: 'alpha', store: first.store });
    const { session: resumed } = await second.kernel.sessions.resume(session.id);
    expect(resumed.presentation()).toBe('code');
  });

  it('refuses to resume on a model the daemon no longer has', async () => {
    const alpha = new FakeModel([say('ok')]);
    const beta = new FakeModel();
    const first = await boot({ model: alpha, models: [entry('alpha', alpha), entry('beta', beta)], selectedModel: 'alpha' });
    const session = await first.kernel.sessions.create({ cwd: '/w' });
    await session.setModel('beta', 'test');

    const second = await boot({ model: alpha, models: [entry('alpha', alpha)], selectedModel: 'alpha', store: first.store });
    await expect(second.kernel.sessions.resume(session.id)).rejects.toMatchObject({ code: 'config_invalid' });
  });



  it('refuses to switch a subagent, whose model is what its launcher composed', async () => {
    const alpha = new FakeModel([callTool('subagent', { task: 't' }, 'c1'), say('child'), say('parent')]);
    const beta = new FakeModel();
    const { kernel, store } = await boot({
      model: alpha, models: [entry('alpha', alpha), entry('beta', beta)], selectedModel: 'alpha',
      extra: [{ plugin: multiagentDefault }], workspace: openWorkspace,
    });
    const parent = await kernel.sessions.create({ cwd: '/w' });
    await parent.submit('go', 'test');
    await parent.whenIdle();
    const childId = (await store.list()).find((id) => id !== parent.id);
    const child = childId === undefined ? undefined : kernel.sessions.get(childId as SessionId);
    expect(child?.depth).toBe(1);
    await expect(child?.setModel('beta', 'user')).rejects.toThrow(/follows its launcher/);
  });

  it('adopts the persisted [selected_model] effort only before the session logs its own switch', async () => {
    const alpha = new FakeModel([say('alpha')]);
    const models = [entry('alpha', alpha)];
    const kernel = await boot({ model: alpha, models, selectedModel: 'alpha', initialEffort: 'max' });

    // A fresh session starts on the daemon's persisted effort without a synthetic model/changed event.
    const session = await kernel.kernel.sessions.create({ cwd: '/w' });
    expect(session.reasoningEffort()).toBe('max');
    expect(session.info().reasoning).toBe('max');
    expect(eventsOfType(session.log.events, 'model/changed')).toHaveLength(0);
  });

  it('sends the initial effort with requests and lets an in-session reset win on resume', async () => {
    const alpha = new FakeModel([say('alpha one'), say('alpha two')]);
    const models = [entry('alpha', alpha)];
    const first = await boot({ model: alpha, models, selectedModel: 'alpha', initialEffort: 'max' });
    const session = await first.kernel.sessions.create({ cwd: '/w' });
    await ask(first.kernel, session.id, 'one');
    expect(alpha.requests.at(-1)?.reasoningEffort).toBe('max');

    // An explicit reset is logged as null and must beat the persisted initial effort on resume.
    await session.setModel('alpha', 'test', null);
    expect(session.reasoningEffort()).toBeNull();
    const second = await boot({ model: alpha, models, selectedModel: 'alpha', initialEffort: 'max', store: first.store });
    const { session: resumed } = await second.kernel.sessions.resume(session.id);
    expect(resumed.reasoningEffort()).toBeNull();
    await ask(second.kernel, resumed.id, 'two');
    expect(alpha.requests.at(-1)?.reasoningEffort).toBeUndefined();
  });

  it('sends the chosen thinking effort with every request and restores it on resume', async () => {
    const alpha = new FakeModel([say('alpha')]);
    const beta = new FakeModel([say('beta one'), say('beta two')]);
    const models = [
      entry('alpha', alpha),
      entry('beta', beta, 128_000, 'The careful one.', { effortLevels: ['low', 'medium', 'high'] }),
    ];
    const first = await boot({ model: alpha, models, selectedModel: 'alpha' });
    const session = await first.kernel.sessions.create({ cwd: '/w' });
    await session.setModel('beta', 'test', 'high');
    expect(session.reasoningEffort()).toBe('high');
    expect(session.info().reasoning).toBe('high');
    await ask(first.kernel, session.id, 'one');
    expect(beta.requests.at(-1)?.reasoningEffort).toBe('high');
    expect(eventsOfType(session.log.events, 'model/changed').at(-1)).toMatchObject({ model: 'beta', effort: 'high' });

    const second = await boot({ model: alpha, models, selectedModel: 'alpha', store: first.store });
    const { session: resumed } = await second.kernel.sessions.resume(session.id);
    expect(resumed.reasoningEffort()).toBe('high');
    await ask(second.kernel, resumed.id, 'two');
    expect(beta.requests.at(-1)?.reasoningEffort).toBe('high');
  });

  it('offers a model effort ladder before switching and can reset to the configured default', async () => {
    const alpha = new FakeModel([say('alpha')]);
    const beta = new FakeModel();
    const { kernel } = await boot({
      model: alpha,
      models: [entry('alpha', alpha), entry('beta', beta, 128_000, '', { effortLevels: ['low', 'medium', 'high'] })],
      selectedModel: 'alpha',
    });
    const session = await kernel.sessions.create({ cwd: '/w' });

    const prompted = await kernel.bus.runCommand(me, session.id, 'model', 'beta');
    const menu = (prompted.actions[0] as unknown as { type: string; menu: { title: string; highlight?: string; items: { label: string; command?: string; detail?: string }[] } });
    expect(menu.type).toBe('menu');
    expect(menu.menu.title).toContain('Thinking effort · [beta] beta');
    expect(menu.menu.highlight).toBe('default');
    expect(menu.menu.items.map((item) => item.label)).toEqual(['default', 'low', 'medium', 'high']);
    expect(menu.menu.items[0]?.command).toBe('tui:form beta --default');

    const switched = await kernel.bus.runCommand(me, session.id, 'model', 'beta high');
    expect(switched.actions).toEqual([{ type: 'print', text: 'model: [beta] beta (128k) · effort: high · switched' }]);
    expect(session.reasoningEffort()).toBe('high');

    const marked = await kernel.bus.runCommand(me, session.id, 'model', 'beta');
    const markedMenu = (marked.actions[0] as unknown as { menu: { items: { label: string; detail?: string }[] } }).menu;
    expect(markedMenu.items.find((item) => item.label === 'high')?.detail).toBe('current');

    const reset = await kernel.bus.runCommand(me, session.id, 'model', 'beta --default');
    expect(reset.actions).toEqual([{ type: 'print', text: 'model: [beta] beta (128k) · effort: default · switched' }]);
    expect(session.reasoningEffort()).toBeNull();
    expect(eventsOfType(session.log.events, 'model/changed').at(-1)).toMatchObject({ model: 'beta', effort: null });
  });

  it('lists the models through /model and switches by name', async () => {
    const alpha = new FakeModel([say('ok')]);
    const beta = new FakeModel([say('ok')]);
    const { kernel } = await boot({
      model: alpha,
      models: [entry('alpha', alpha, 1_000_000, 'The fast one.'), entry('beta', beta, 128_000, 'The careful one.')],
      selectedModel: 'alpha',
    });
    const session = await kernel.sessions.create({ cwd: '/w' });

    const listed = await kernel.bus.runCommand(me, session.id, 'model', '');
    const menu = (listed.actions[0] as unknown as { type: string; menu: { title: string; tabs: { label: string; command: string; active: boolean }[]; items: { label: string; command?: string; preview?: string[] }[] } });
    expect(menu.type).toBe('menu');
    expect(menu.menu.title).toContain('now alpha');
    // One tab per provider, the session's own one active; the list holds that tab's models.
    expect(menu.menu.tabs.map((tab) => [tab.label, tab.command, tab.active])).toEqual([['alpha', 'model #alpha', true], ['beta', 'model #beta', false]]);
    expect(menu.menu.items.map((item) => item.label)).toEqual(['[alpha] alpha  ✓', '↻ Reload alpha']);

    const other = await kernel.bus.runCommand(me, session.id, 'model', '#beta');
    const betaTab = (other.actions[0] as unknown as { menu: { items: { label: string; command?: string; preview?: string[] }[] } }).menu;
    expect(betaTab.items.map((item) => item.label)).toEqual(['[beta] beta', '↻ Reload beta']);
    const betaItem = betaTab.items.find((item) => item.label === '[beta] beta');
    expect(betaItem?.command).toBe('tui:form beta default');
    // The preview carries the description and what the endpoint said.
    expect(betaItem?.preview).toEqual(['The careful one.', 'provider: beta', 'context window: 128k']);

    const switched = await kernel.bus.runCommand(me, session.id, 'model', 'beta');
    expect(switched.actions).toEqual([{ type: 'print', text: 'model: [beta] beta (128k) · switched' }]);
    expect(session.modelName()).toBe('beta');

    const unknown = await kernel.bus.runCommand(me, session.id, 'model', 'nope');
    expect(JSON.stringify(unknown.actions)).toContain('there is no model named');
    expect(JSON.stringify(unknown.actions)).toContain('available: [alpha] alpha, [beta] beta');
  });
});
