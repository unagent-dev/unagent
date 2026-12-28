import { definePlugin, type ContextCompactor, type ModelEvent, type PluginEntry, type SalvageContext, type Workspace } from '@unagent/contracts';
import { servicePlugin } from '@unagent/testkit';

/** The context window of the fake model every test here runs on. */
export const WINDOW = 1_000_000;

export const compactorPlugin = (compactor: ContextCompactor): PluginEntry => ({
  plugin: definePlugin({
    name: compactor.owner,
    provides: ['contextCompactor'],
    resolveConfig: () => undefined,
    apply: (ctx) => ctx.provide('contextCompactor', compactor),
  }),
});

/**
 * A compactor that records every salvage and claims success without logging an
 * event, so the session stays over the limit unless the test shrinks the history
 * another way. It finishes only once `release` is called, so a test can observe
 * a run in flight.
 */
export const recordingCompactor = (calls: SalvageContext[]): { compactor: ContextCompactor; release: () => void } => {
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    release,
    compactor: {
      contract: 'context-compactor@1',
      owner: 'probe-compactor',
      triggerRatio: 0.85,
      async salvage(ctx) {
        calls.push(ctx);
        await gate;
        return true;
      },
    },
  };
};

/** Paths resolve inside `/w` only, as workspace-local does; a subagent's cwd is checked against it. */
export const fakeWorkspace = servicePlugin('workspace', {
  contract: 'workspace@1',
  open: async (cwd): Promise<Workspace> => ({
    root: cwd,
    fs: {
      resolve: async (path) => (path === '.' ? cwd : path.startsWith('/') ? path : `${cwd}/${path}`),
      readText: async () => '',
      writeText: async () => undefined,
      glob: async () => [],
    },
    shell: { exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) },
  }),
});

/** One reply whose logged usage reports `input` prompt tokens. */
export const usedReply = (input: number, events: ModelEvent[] = [{ type: 'text.delta', text: 'ok' }]): { events: ModelEvent[] } => ({
  events: [
    { type: 'usage' as const, input, output: 10 },
    ...events,
    { type: 'finish' as const, reason: 'stop' as const },
  ],
});
