import type { ToolDefinition } from '@unagent/contracts';
import { echoTool, FakeModel, say, testProfile } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '../src/index.ts';

const kernels: Kernel[] = [];
afterEach(async () => {
  for (const kernel of kernels.splice(0)) await kernel.dispose();
});

const hostTool: ToolDefinition = {
  name: 'host_only_tool',
  description: 'registered by a session service after compose',
  input: { type: 'object', properties: {} },
  annotations: { readOnly: true },
  execute: async () => ({ status: 'ok', output: 'host' }),
};

describe('ephemeral host controls (issue #7)', () => {
  it('disabledTools hides tools from the session registry including later registrations', async () => {
    const { plugins } = testProfile({ model: new FakeModel([say('ok')]), tools: [echoTool] });
    const kernel = await createKernel({
      plugins,
      provideSessionServices: (scope) => {
        scope.get('tools').register(hostTool);
      },
    });
    kernels.push(kernel);

    const session = await kernel.sessions.create({
      cwd: '/w',
      host: { disabledTools: ['host_only_tool', 'ask_human'] },
    });

    const tools = session.scope.get('tools');
    expect(tools.get('host_only_tool')).toBeUndefined();
    expect(tools.list().some((tool) => tool.name === 'host_only_tool')).toBe(false);
    expect(tools.get('ask_human')).toBeUndefined();
    // Non-disabled profile tools remain available.
    expect(tools.get(echoTool.name)?.name).toBe(echoTool.name);

    await kernel.sessions.close(session.id, 'test', 'done');
  });

  it('uses host approval as the session baseline wholesale', async () => {
    let baseline: unknown;
    const { plugins } = testProfile({ model: new FakeModel([say('ok')]) });
    const kernel = await createKernel({
      plugins,
      provideSessionServices: (_scope, config) => {
        baseline = config.approvalBaseline;
      },
    });
    kernels.push(kernel);

    await kernel.sessions.create({
      cwd: '/w',
      host: { approval: { mode: 'allow-all', denyTools: ['shell:rm'] } },
    });

    // Host policy replaces the settings-derived baseline; omitted lists normalize empty.
    expect(baseline).toEqual({ mode: 'allow-all', allowTools: [], denyTools: ['shell:rm'] });
  });

  it('keeps every tool when disabledTools is omitted', async () => {
    const { plugins } = testProfile({ model: new FakeModel([say('ok')]), tools: [echoTool] });
    const kernel = await createKernel({
      plugins,
      provideSessionServices: (scope) => {
        scope.get('tools').register(hostTool);
      },
    });
    kernels.push(kernel);

    const session = await kernel.sessions.create({ cwd: '/w' });
    expect(session.scope.get('tools').get('host_only_tool')?.name).toBe('host_only_tool');
    await kernel.sessions.close(session.id, 'test', 'done');
  });
});
