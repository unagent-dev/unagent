import type { ModelEvent } from '@unagent/contracts';
import { describe, expect, it } from 'vitest';
import {
  closingResponsesEvents,
  createResponsesStreamState,
  mapResponsesEvent,
} from '../src/responses-sse.ts';
import { RESPONSES_PROVIDER } from '../src/reasoning.ts';

const MODEL = 'gpt-5-test';

const collect = (events: unknown[], model = MODEL): ModelEvent[] => {
  const state = createResponsesStreamState({ model });
  const out: ModelEvent[] = [];
  for (const event of events) out.push(...mapResponsesEvent(event, state));
  out.push(...closingResponsesEvents(state));
  return out;
};

const rawEvents = (events: ModelEvent[]) => events.filter((event): event is Extract<ModelEvent, { type: 'message.raw' }> => event.type === 'message.raw');

describe('Responses SSE reasoning aggregation', () => {
  it('aggregates the reasoning item from output_item.done and response.completed into one raw block', () => {
    const events = [
      {
        type: 'response.output_item.added',
        item: { id: 'rs_1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'draft' }] },
      },
      {
        type: 'response.output_item.done',
        item: {
          id: 'rs_1',
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'draft' }],
          encrypted_content: 'enc-1',
        },
      },
      {
        type: 'response.completed',
        response: {
          id: 'resp_1',
          status: 'completed',
          output: [
            {
              id: 'rs_1',
              type: 'reasoning',
              summary: [{ type: 'summary_text', text: 'draft' }],
              encrypted_content: 'enc-1',
            },
            { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{}' },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ];
    const out = collect(events);
    const raw = rawEvents(out);
    expect(raw).toHaveLength(1);
    expect(raw[0]?.provider).toBe(RESPONSES_PROVIDER);
    const content = raw[0]?.content as { model: string; items: Record<string, unknown>[] };
    expect(content.model).toBe(MODEL);
    expect(content.items).toHaveLength(1);
    expect(content.items[0]).toMatchObject({ id: 'rs_1', type: 'reasoning', encrypted_content: 'enc-1' });
  });

  it('collects every reasoning item in order into a single raw block', () => {
    const events = [
      { type: 'response.output_item.done', item: { id: 'rs_1', type: 'reasoning', encrypted_content: 'a' } },
      { type: 'response.output_item.done', item: { id: 'rs_2', type: 'reasoning', encrypted_content: 'b' } },
      {
        type: 'response.completed',
        response: { status: 'completed', output: [{ id: 'rs_1', type: 'reasoning' }, { id: 'rs_2', type: 'reasoning' }] },
      },
    ];
    const out = collect(events);
    const raw = rawEvents(out);
    expect(raw).toHaveLength(1);
    const content = raw[0]?.content as { items: { id: string }[] };
    expect(content.items.map((item) => item.id)).toEqual(['rs_1', 'rs_2']);
  });

  it('merges the encrypted_content from the later completed snapshot by id', () => {
    const state = createResponsesStreamState({ model: MODEL });
    mapResponsesEvent({ type: 'response.output_item.added', item: { id: 'rs_9', type: 'reasoning' } }, state);
    const completedEvents = mapResponsesEvent(
      { type: 'response.completed', response: { status: 'completed', output: [{ id: 'rs_9', type: 'reasoning', encrypted_content: 'only-here' }] } },
      state,
    );
    const raw = rawEvents([...completedEvents, ...closingResponsesEvents(state)]);
    expect(raw).toHaveLength(1);
    const content = raw[0]?.content as { items: Record<string, unknown>[] };
    expect(content.items[0]?.encrypted_content).toBe('only-here');
  });

  it('emits the raw block exactly once even when completed and closing both run', () => {
    const state = createResponsesStreamState({ model: MODEL });
    const emitted: ModelEvent[] = [
      ...mapResponsesEvent({ type: 'response.output_item.done', item: { id: 'rs_1', type: 'reasoning' } }, state),
      ...mapResponsesEvent(
        { type: 'response.completed', response: { status: 'completed', output: [{ id: 'rs_1', type: 'reasoning' }] } },
        state,
      ),
      ...closingResponsesEvents(state),
    ];
    expect(rawEvents(emitted)).toHaveLength(1);
  });

  it('does not emit raw when there are no reasoning items', () => {
    const out = collect([
      { type: 'response.output_text.delta', delta: 'hello' },
      { type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', role: 'assistant' }] } },
    ]);
    expect(rawEvents(out)).toHaveLength(0);
    expect(out.some((event) => event.type === 'finish')).toBe(true);
  });

  it('still captures reasoning from response.incomplete', () => {
    const out = collect([
      {
        type: 'response.incomplete',
        response: { status: 'incomplete', output: [{ id: 'rs_x', type: 'reasoning', encrypted_content: 'cut' }] },
      },
    ]);
    const raw = rawEvents(out);
    expect(raw).toHaveLength(1);
    expect((raw[0]?.content as { items: { encrypted_content: string }[] }).items[0]?.encrypted_content).toBe('cut');
  });

  it('keeps explicit zero cached tokens while omitting cache when details are absent', () => {
    const zero = collect([
      {
        type: 'response.completed',
        response: { status: 'completed', usage: { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 0 } } },
      },
    ]);
    expect(zero.find((event) => event.type === 'usage')).toMatchObject({ cached: 0 });

    const absent = collect([
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 10, output_tokens: 2 } } },
    ]);
    expect(absent.find((event) => event.type === 'usage')).toEqual({ type: 'usage', input: 10, output: 2 });
  });
});
