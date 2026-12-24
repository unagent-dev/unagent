import { asInputId, asTurnId, type InputId } from '@unagent/contracts';
import { expect, it } from 'vitest';
import { createDefaultLoop } from '../src/index.ts';

it('leaves late steers and notifications unclaimed when a terminal answer uses the last step', async () => {
  const pending: InputId[] = [];
  const late = [asInputId('steer'), asInputId('notification')];
  const loop = createDefaultLoop({ maxSteps: null, parallelTools: true });
  const outcome = await loop.runTurn({
    turnId: asTurnId('turn'),
    maxSteps: 1,
    signal: new AbortController().signal,
    history: async () => [],
    drainSteers: async () => pending.splice(0),
    callModel: async () => {
      pending.push(...late);
      return { kind: 'message', step: 0, message: { text: 'done', toolCalls: [] } };
    },
    runTool: async () => { throw new Error('unexpected tool call'); },
  });
  expect(outcome).toEqual({ status: 'completed' });
  expect(pending).toEqual(late);
});
