import { definePlugin, type ModelProvider } from '@unagent/contracts';
import { FakeModel, say, testProfile } from '@unagent/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKernel, createModelDirectory, type Kernel, type ModelEntrySpec, type Scope } from '../src/index.ts';

const kernels: Kernel[] = [];
afterEach(async () => {
  for (const kernel of kernels.splice(0)) await kernel.dispose();
});

const tinyProvider = (id: string): ModelProvider => ({
  id,
  async *stream() {
    yield { type: 'finish', reason: 'stop' } as const;
  },
});

const entry = (name: string, providerId: string, modelId?: string): ModelEntrySpec => ({
  name,
  provider: 'p',
  description: name,
  contextWindow: 4096,
  ...(modelId === undefined ? {} : { info: { id: modelId } }),
  plugin: definePlugin({
    name: `mp-${name}`,
    provides: ['model'],
    resolveConfig: () => undefined,
    apply(ctx) {
      ctx.provide('model', tinyProvider(providerId));
    },
  }),
});

const makeDirectory = (scope: Scope) =>
  createModelDirectory(scope, [
    entry('fast-model', 'fast-id'),
    entry('strong-model', 'strong-id', 'strong-endpoint'),
  ]);

describe('ephemeral host model (issue #6)', () => {
  it('applies a named host model + effort, logs model/changed but never writes settings', async () => {
    const onChange = vi.fn();
    const { plugins } = testProfile({ model: new FakeModel([say('ok')]) });
    const kernel = await createKernel({
      plugins,
      onModelChange: onChange,
      resolveSessionModels: async (args) => ({ directory: makeDirectory(args.scope), defaultModel: 'fast-model' }),
    });
    kernels.push(kernel);

    const session = await kernel.sessions.create({
      cwd: '/w',
      host: { model: 'strong-model', reasoningEffort: 'high' },
    });

    expect(session.modelName()).toBe('strong-model');
    expect(session.reasoningEffort()).toBe('high');
    const changed = session.log.events.filter((e) => e.type === 'model/changed');
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ type: 'model/changed', model: 'strong-model', by: 'host' });
    // Ephemeral host selection must not trigger the daemon's settings write-back.
    expect(onChange).not.toHaveBeenCalled();
  });

  it('resolves a { provider, model } pair to a configured entry', async () => {
    const { plugins } = testProfile({ model: new FakeModel([say('ok')]) });
    const kernel = await createKernel({
      plugins,
      resolveSessionModels: async (args) => ({ directory: makeDirectory(args.scope) }),
    });
    kernels.push(kernel);

    const session = await kernel.sessions.create({
      cwd: '/w',
      host: { model: { provider: 'p', model: 'strong-endpoint' } },
    });
    expect(session.modelName()).toBe('strong-model');
  });

  it('fails session creation loudly for an unknown host model', async () => {
    const { plugins } = testProfile({ model: new FakeModel([say('ok')]) });
    const kernel = await createKernel({
      plugins,
      resolveSessionModels: async (args) => ({ directory: makeDirectory(args.scope) }),
    });
    kernels.push(kernel);

    await expect(
      kernel.sessions.create({ cwd: '/w', host: { model: 'does-not-exist' } }),
    ).rejects.toMatchObject({ code: 'model_unknown' });
  });
});
