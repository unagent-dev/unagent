import type { ToolDefinition, Workspace } from '@unagent/contracts';
import { multiagentDefault } from '@unagent/plugin-multiagent-default';
import { FakeModel, allowAll, callTool, echoTool, eventsOfType, say, servicePlugin, testProfile } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type AgentCatalog, type Kernel } from '../src/index.ts';
import { rankTools } from '../src/tools/tool-search-rank.ts';

let kernel: Kernel | undefined;
afterEach(async () => {
  await kernel?.dispose();
  kernel = undefined;
});

const fetchTool: ToolDefinition = { ...echoTool, name: 'web_fetch', description: 'Fetches a URL and returns its text.' };
const searchTool: ToolDefinition = { ...echoTool, name: 'grep_tool_registry', description: 'Lists the tools of a project.' };
const coreTool: ToolDefinition = { ...echoTool, name: 'grep' };
const toolNames = (model: FakeModel, index = 0): string[] => (model.requests[index]?.tools ?? []).map((tool) => tool.name);

const boot = async (model: FakeModel, store = testProfile({ model }).store): Promise<Kernel> => {
  const { plugins } = testProfile({ model, tools: [fetchTool, searchTool, coreTool], store });
  kernel = await createKernel({ plugins, session: () => ({ toolDeferral: {} }) });
  return kernel;
};

describe('deferred tool loading', () => {
  it('withholds schemas, refuses a call until tool_search loads the tool, then sends it', async () => {
    const model = new FakeModel([
      callTool('web_fetch', { text: 'x' }, 'c1'),
      callTool('tool_search', { query: 'fetch a url' }, 'c2'),
      callTool('web_fetch', { text: 'y' }, 'c3'),
      say('done'),
    ]);
    const session = await (await boot(model)).sessions.create({ cwd: '/w' });
    await session.submit('go', 'test');
    await session.whenIdle();

    // The core set and tool_search are the only schemas; the deferred ones are named without descriptions.
    expect(toolNames(model, 0)).toEqual(['grep', 'tool_search']);
    expect(model.requests[0]?.system).toContain('Deferred tools: web_fetch, grep_tool_registry');
    expect(model.requests[0]?.system).not.toContain('Fetches a URL');

    const results = eventsOfType(session.log.events, 'tool/result').map((event) => event.result);
    expect(results[0]).toMatchObject({ status: 'error', code: 'unknown_tool' });
    expect(results[0]?.status === 'error' ? results[0].message : results[0]).toContain('"web_fetch" is not loaded; call tool_search');
    expect(eventsOfType(session.log.events, 'tool/started')).toHaveLength(2);

    // The search loads what it matched and says so; a request before that still lacks the schema.
    expect(toolNames(model, 1)).toEqual(['grep', 'tool_search']);
    expect(results[1]).toMatchObject({ status: 'ok' });
    expect(JSON.stringify(results[1])).toContain('Loaded 1 tool');
    expect(JSON.stringify(results[1])).toContain('- web_fetch: Fetches a URL and returns its text.');
    expect(eventsOfType(session.log.events, 'tool/loaded')).toMatchObject([{ callId: 'c2', names: ['web_fetch'] }]);

    // Loaded tools follow tool_search in the request, and the note drops them.
    expect(toolNames(model, 2)).toEqual(['grep', 'tool_search', 'web_fetch']);
    expect(model.requests[2]?.system).not.toContain('Deferred tools: web_fetch');
    expect(model.requests[2]?.system).toContain('Deferred tools: grep_tool_registry');
    expect(results[2]).toMatchObject({ status: 'ok' });
  });

  it('keeps what a session loaded across a restart', async () => {
    const first = new FakeModel([callTool('tool_search', { query: 'grep_tool_registry' }, 'c1'), say('done')]);
    const { plugins, store } = testProfile({ model: first, tools: [fetchTool, searchTool, coreTool] });
    kernel = await createKernel({ plugins, session: () => ({ toolDeferral: {} }) });
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.submit('go', 'test');
    await session.whenIdle();
    expect(eventsOfType(session.log.events, 'tool/loaded')[0]?.names).toEqual(['grep_tool_registry']);
    const id = session.id;
    await kernel.dispose();
    kernel = undefined;

    const second = new FakeModel([say('done')]);
    const { plugins: again } = testProfile({ model: second, tools: [fetchTool, searchTool, coreTool], store });
    kernel = await createKernel({ plugins: again, session: () => ({ toolDeferral: {} }) });
    const { session: resumed } = await kernel.sessions.resume(id);
    await resumed.submit('again', 'test');
    await resumed.whenIdle();
    expect(toolNames(second)).toEqual(['grep', 'tool_search', 'grep_tool_registry']);
  });

  it('keeps the tools named in alwaysLoaded in every request', async () => {
    const model = new FakeModel([callTool('web_fetch', { text: 'x' }, 'c1'), say('done')]);
    const { plugins } = testProfile({ model, tools: [fetchTool, searchTool, coreTool] });
    kernel = await createKernel({ plugins, session: () => ({ toolDeferral: { alwaysLoaded: ['web_fetch'] } }) });
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.submit('go', 'test');
    await session.whenIdle();

    expect(toolNames(model)).toEqual(['web_fetch', 'grep', 'tool_search']);
    expect(eventsOfType(session.log.events, 'tool/result')[0]?.result.status).toBe('ok');
    // The config is what the log keeps; what it loaded are the tool/loaded events.
    expect(eventsOfType(session.log.events, 'session/created')[0]?.runtimeConfig?.toolDeferral).toEqual({ alwaysLoaded: ['web_fetch'] });
  });
});

const search = (query: string, id: string) => ({ type: 'tool.call' as const, id, name: 'tool_search', args: { query } });

describe('deferred tool loading', () => {
  it('logs a tool once when two searches in one message both load it', async () => {
    const model = new FakeModel([
      { events: [search('fetch', 'c1'), search('fetch a url', 'c2'), { type: 'finish', reason: 'tool_use' }] },
      say('done'),
    ]);
    const session = await (await boot(model)).sessions.create({ cwd: '/w' });
    await session.submit('go', 'test');
    await session.whenIdle();

    // The second search finds the tool already counted as loaded and writes no event of its own.
    expect(eventsOfType(session.log.events, 'tool/loaded').map((event) => [event.callId, event.names])).toEqual([['c1', ['web_fetch']]]);
    expect(toolNames(model, 1)).toEqual(['grep', 'tool_search', 'web_fetch']);
  });

  it('shows every tool directly where tool_search is not available', async () => {
    // Left out here by disabled_tools; a narrowed subagent's tool list leaves it out the same way.
    const model = new FakeModel([callTool('web_fetch', { text: 'x' }, 'c1'), say('done')]);
    const { plugins } = testProfile({ model, tools: [fetchTool, searchTool, coreTool] });
    kernel = await createKernel({ plugins, session: () => ({ toolDeferral: {}, disabledTools: ['tool_search'] }) });
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.submit('go', 'test');
    await session.whenIdle();

    expect(toolNames(model)).toEqual(['web_fetch', 'grep_tool_registry', 'grep']);
    expect(eventsOfType(session.log.events, 'tool/result')[0]?.result.status).toBe('ok');
    expect(model.requests[0]?.system).not.toContain('Deferred tools');
  });

  it('gives a subagent with a narrowed tool list its tools directly', async () => {
    const workspace = servicePlugin('workspace', {
      contract: 'workspace@1',
      open: async (cwd): Promise<Workspace> => ({
        root: cwd,
        fs: { resolve: async (path) => (path === '.' ? cwd : path), readText: async () => '', writeText: async () => undefined, glob: async () => [] },
        shell: { exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) },
      }),
    }, 'test-workspace-paths');
    const child = new FakeModel([say('ok')]);
    const catalog: AgentCatalog = { models: [{ name: 'cheap', description: 'cheap model', plugin: servicePlugin('model', child, 'cheap-model') }] };
    const model = new FakeModel([
      // The launcher has to load start_agent first, like any deferred tool.
      callTool('tool_search', { query: 'start_agent' }, 'c0'),
      callTool('start_agent', { task: 'x', name: 'w1', profile: { model: 'cheap' }, tools: ['echo', 'web_fetch'] }, 'c1'),
      say('done'),
    ]);
    const { plugins } = testProfile({ model, tools: [fetchTool, echoTool, coreTool], approver: allowAll });
    kernel = await createKernel({
      plugins: [...plugins.filter((entry) => entry.plugin.name !== 'test-workspace'), workspace, { plugin: multiagentDefault }],
      subagents: catalog,
      session: () => ({ toolDeferral: {} }),
    });
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.submit('go', 'test');
    await session.whenIdle();

    expect(eventsOfType(session.log.events, 'tool/result')[1]?.result.status).toBe('ok');
    expect(toolNames(child)).toEqual(expect.arrayContaining(['echo', 'web_fetch']));
    expect(toolNames(child)).not.toContain('tool_search');
  });

  it('keeps a session created with deferral off when it is resumed under the on default', async () => {
    const first = new FakeModel([say('done')]);
    const { plugins, store } = testProfile({ model: first, tools: [fetchTool, searchTool, coreTool] });
    kernel = await createKernel({ plugins, session: () => ({ toolDeferral: null }) });
    const session = await kernel.sessions.create({ cwd: '/w' });
    const id = session.id;
    await kernel.dispose();
    kernel = undefined;

    const second = new FakeModel([say('done')]);
    const { plugins: again } = testProfile({ model: second, tools: [fetchTool, searchTool, coreTool], store });
    kernel = await createKernel({ plugins: again, session: () => ({ toolDeferral: {} }) });
    const { session: resumed } = await kernel.sessions.resume(id);
    await resumed.submit('again', 'test');
    await resumed.whenIdle();
    expect(toolNames(second)).toEqual(['web_fetch', 'grep_tool_registry', 'grep']);
  });
});

describe('tool search ranking', () => {
  it('ranks a name match over a description match and leaves out tools that match nothing', () => {
    expect(rankTools([fetchTool, searchTool, coreTool], 'grep').map((tool) => tool.name)).toEqual(['grep', 'grep_tool_registry']);
    expect(rankTools([fetchTool, searchTool, coreTool], 'url')).toEqual([fetchTool]);
    expect(rankTools([fetchTool, searchTool, coreTool], 'fetch url')).toEqual([fetchTool]);
    expect(rankTools([fetchTool, searchTool, coreTool], 'fetch a url')).toEqual([fetchTool]);
    expect(rankTools([fetchTool, searchTool, coreTool], 'calendar')).toEqual([]);
    expect(rankTools([fetchTool], 'text')).toEqual([fetchTool]);
    expect(rankTools([fetchTool], 'cp')).toEqual([]);
    // The whole tool name is a search word too, as in Codex, so a camelCase name is found unsplit.
    const camelTool: ToolDefinition = { ...echoTool, name: 'readPage', description: 'Opens a page.' };
    expect(rankTools([camelTool, fetchTool], 'readPage')).toEqual([camelTool]);
    expect(rankTools([camelTool, fetchTool], 'readpage')).toEqual([camelTool]);
    // A tool matching one word of two is not loaded next to one matching both.
    const listDir: ToolDefinition = { ...echoTool, name: 'list_dir', description: 'List one directory level.' };
    const taskList: ToolDefinition = { ...echoTool, name: 'task_list', description: 'List tasks.' };
    expect(rankTools([taskList, listDir], 'list directory')).toEqual([listDir]);
    expect(rankTools([taskList, listDir], 'list').map((tool) => tool.name)).toEqual(['list_dir', 'task_list']);
  });
});
