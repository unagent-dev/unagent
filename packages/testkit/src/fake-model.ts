import type { JsonValue, ModelEvent, ModelProvider, ModelRequest } from '@unagent/contracts';

export type FakeReply =
  | { events: ModelEvent[] }
  | { hang: true; before: ModelEvent[] }
  | { fail: string | Error; before: ModelEvent[] }
  | ((request: ModelRequest) => FakeReply);

export const say = (text: string, chunks = 1): FakeReply => {
  const size = Math.ceil(text.length / chunks);
  const deltas: ModelEvent[] = [];
  for (let start = 0; start < text.length; start += size) deltas.push({ type: 'text.delta', text: text.slice(start, start + size) });
  return { events: [...deltas, { type: 'finish', reason: 'stop' }] };
};

export const callTool = (name: string, args: JsonValue, id = `call_${name}_${Math.random().toString(36).slice(2, 8)}`, text = ''): FakeReply => {
  // Legacy kernel tests explicitly exercise synchronous delegation unless they
  // opt into detached work. Production defaults omitted `background` to true.
  const normalizedArgs = (name === 'subagent' || name === 'start_agent')
    && typeof args === 'object' && args !== null && !Array.isArray(args) && !('background' in args)
    ? { ...(args as Record<string, JsonValue>), background: false }
    : args;
  return {
    events: [...(text === '' ? [] : [{ type: 'text.delta', text } as const]), { type: 'tool.call', id, name, args: normalizedArgs }, { type: 'finish', reason: 'tool_use' }],
  };
};

/** Emits `before`, then waits until the turn is aborted. */
export const hang = (before: ModelEvent[] = []): FakeReply => ({ hang: true, before });

export const fail = (message: string | Error, before: ModelEvent[] = []): FakeReply => ({ fail: message, before });

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const abortError = (): Error => Object.assign(new Error('aborted'), { name: 'AbortError' });

/** Scripted model: each request consumes the next reply. Records every request. */
export class FakeModel implements ModelProvider {
  readonly id = 'fake';
  readonly requests: ModelRequest[] = [];
  private readonly replies: FakeReply[];
  private readonly hangWaiters: (() => void)[] = [];

  constructor(replies: FakeReply[] = []) {
    this.replies = [...replies];
  }

  push(...replies: FakeReply[]): void {
    this.replies.push(...replies);
  }

  /** Resolves once a `hang` reply has emitted its `before` events. */
  hanging(): Promise<void> {
    return new Promise((resolve) => this.hangWaiters.push(resolve));
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    this.requests.push(structuredClone(request));
    let reply = this.replies.shift();
    if (reply === undefined) throw new Error('fake model script exhausted');
    while (typeof reply === 'function') reply = reply(request);
    const events = 'events' in reply ? reply.events : reply.before;
    for (const event of events) {
      await tick();
      if (signal.aborted) throw abortError();
      yield event;
    }
    if ('fail' in reply) throw typeof reply.fail === 'string' ? new Error(reply.fail) : reply.fail;
    if ('hang' in reply) {
      await tick();
      for (const resolve of this.hangWaiters.splice(0)) resolve();
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      throw abortError();
    }
  }
}
