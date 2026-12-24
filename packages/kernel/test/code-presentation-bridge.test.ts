import { FakeModel, say, testProfile } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '../src/index.ts';

const kernels: Kernel[] = [];
afterEach(async () => {
  for (const kernel of kernels.splice(0)) await kernel.dispose();
});

/** A placeholder for the run_script bridge; projection only checks presence. */
const bridgeTool = {
  name: 'run_script',
  description: 'bridge',
  input: { type: 'object' as const, properties: {}, additionalProperties: false },
  annotations: {},
  execute: async () => ({ status: 'ok' as const, output: '' }),
};

const dataTool = {
  name: 'read_file',
  description: 'read',
  input: { type: 'object' as const, properties: {}, additionalProperties: false },
  annotations: { readOnly: true },
  execute: async () => ({ status: 'ok' as const, output: '' }),
};

describe('code presentation without the run_script bridge', () => {
  it('keeps data tools direct when code is selected but run_script is absent', async () => {
    const model = new FakeModel([say('done')]);
    const { plugins } = testProfile({ model, tools: [dataTool] });
    const kernel = await createKernel({ plugins });
    kernels.push(kernel);
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.setPresentation('code', 'test');
    await session.submit('go', 'test');
    await session.whenIdle();
    expect(model.requests[0]?.tools.map((tool) => tool.name)).toContain('read_file');
    expect(model.requests[0]?.system ?? '').not.toContain('Code mode (PTC presentation)');
  });

  it('projects data tools behind the bridge when run_script exists', async () => {
    const model = new FakeModel([say('done')]);
    const { plugins } = testProfile({ model, tools: [dataTool, bridgeTool] });
    const kernel = await createKernel({ plugins });
    kernels.push(kernel);
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.setPresentation('code', 'test');
    await session.submit('go', 'test');
    await session.whenIdle();
    const names = model.requests[0]?.tools.map((tool) => tool.name) ?? [];
    expect(names).toContain('run_script');
    expect(names).not.toContain('read_file');
    expect(model.requests[0]?.system ?? '').toContain('Code mode (PTC presentation)');
  });

  it('keeps the user task as the auto route when a background notification wakes the session', async () => {
    const model = new FakeModel([say('ready'), say('noted')]);
    const { plugins } = testProfile({ model, tools: [dataTool, bridgeTool] });
    const kernel = await createKernel({ plugins });
    kernels.push(kernel);
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.setPresentation('auto', 'test');
    await session.submit('read README.md', 'local');
    await session.whenIdle();
    await session.notifyTask({ taskId: 'bg-1', agentName: 'tester', status: 'failed' }, 'fix the failing CI build');
    await session.whenIdle();
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]?.tools.map((tool) => tool.name)).toContain('read_file');
  });
});
