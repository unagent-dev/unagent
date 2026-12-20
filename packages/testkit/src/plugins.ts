import {
  definePlugin,
  type ApprovalRequest,
  type ApprovalResponse,
  type PluginEntry,
  type ServiceKey,
  type Services,
  type ToolDefinition,
  type Workspace,
} from '@unagent/contracts';
import { contextDefault } from '@unagent/plugin-context-default';
import { loopDefault } from '@unagent/plugin-loop-default';
import { MemorySessionStore } from './memory-store.ts';

/** Provides one fixed service implementation. */
export const servicePlugin = <K extends ServiceKey>(key: K, impl: Services[K], name = `test-${key}`): PluginEntry => ({
  plugin: definePlugin({ name, provides: [key], resolveConfig: () => undefined, apply: (ctx) => ctx.provide(key, impl) }),
});

export const toolsPlugin = (tools: ToolDefinition[], name = 'test-tools'): PluginEntry => ({
  plugin: definePlugin({
    name,
    inject: ['tools'],
    resolveConfig: () => undefined,
    apply(ctx) {
      for (const tool of tools) ctx.effect(() => ctx.get('tools').register(tool));
    },
  }),
});

export const acceptAllValidator: Services['validator'] = { validate: () => null };

const unavailable = (): never => {
  throw new Error('workspace capability not available in this test');
};

export const nullWorkspace: Services['workspace'] = {
  contract: 'workspace@1',
  open: async (cwd): Promise<Workspace> => ({
    root: cwd,
    fs: { resolve: unavailable, readText: unavailable, readBytes: unavailable, writeText: unavailable, glob: unavailable },
    shell: { exec: unavailable },
  }),
};

export type ApprovalScript = (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalResponse>;

export const allowAll: ApprovalScript = async () => ({ decision: 'allow', scope: 'once', by: 'test' });

export interface TestProfileOptions {
  model: Services['model'];
  tools?: ToolDefinition[];
  approver?: ApprovalScript | null;
  workspace?: Services['workspace'];
  store?: Services['store'];
  /** Replaces the default agent loop, e.g. to run a conformance suite against another implementation. */
  loop?: PluginEntry;
}

/** A complete profile for kernel tests; pass `approver: null` to test fail-closed behavior. */
export const testProfile = (options: TestProfileOptions): { plugins: PluginEntry[]; store: Services['store'] } => {
  const store = options.store ?? new MemorySessionStore();
  const plugins = [
    servicePlugin('model', options.model),
    servicePlugin('store', store),
    servicePlugin('validator', acceptAllValidator),
    servicePlugin('workspace', options.workspace ?? nullWorkspace),
    toolsPlugin(options.tools ?? []),
    options.loop ?? { plugin: loopDefault },
    { plugin: contextDefault },
  ];
  const approver = options.approver === undefined ? allowAll : options.approver;
  if (approver !== null) plugins.push(servicePlugin('approver', { request: approver }));
  return { plugins, store };
};

export const echoTool: ToolDefinition = {
  name: 'echo',
  description: 'Returns its input.',
  input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  annotations: { readOnly: true },
  execute: async (input) => ({ status: 'ok', output: input }),
};

/** Tool that blocks until aborted (or `release` is called); for interrupt and crash tests. */
export const blockingTool = (name = 'block'): ToolDefinition & { started: Promise<void>; release: () => void } => {
  let markStarted = (): void => undefined;
  let release = (): void => undefined;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  return {
    name,
    description: 'Blocks until released.',
    input: { type: 'object' },
    annotations: {},
    started,
    release,
    async execute() {
      markStarted();
      await released;
      return { status: 'ok', output: 'released' };
    },
  };
};
