import type { JsonSchema } from '@unagent/contracts';
import { createAjvValidator } from '@unagent/plugin-validator-ajv';
import { FakeModel, say, servicePlugin, testProfile } from '@unagent/testkit';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel, type Session } from '../src/index.ts';

const kernels: Kernel[] = [];
afterEach(async () => {
  for (const kernel of kernels.splice(0)) await kernel.dispose();
});

const schema: JsonSchema = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
  additionalProperties: false,
};

const kernelWith = async (responses: Parameters<typeof say>[0][]) => {
  const profile = testProfile({ model: new FakeModel(responses.map((text) => say(text))) });
  // Replace the permissive test validator with the real AJV implementation.
  const plugins = profile.plugins.filter((entry) => entry.plugin.name !== 'test-validator');
  plugins.push(servicePlugin('validator', createAjvValidator(), 'ajv-validator'));
  const kernel = await createKernel({ plugins });
  kernels.push(kernel);
  return kernel;
};

const completedOutcome = (session: Session) => {
  const event = [...session.log.events].reverse().find((entry) => entry.type === 'turn/completed');
  if (!event || event.type !== 'turn/completed') throw new Error('no turn/completed event');
  return event.outcome;
};

describe('outputSchema structured output (issue #5)', () => {
  it('accepts valid JSON on the first attempt and returns it on turn/completed', async () => {
    const kernel = await kernelWith(['{"answer":"42"}']);
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.submit('give answer', 'test', undefined, { outputSchema: schema });
    await session.whenIdle();
    const outcome = completedOutcome(session);
    expect(outcome.status).toBe('completed');
    if (outcome.status !== 'completed') throw new Error('not completed');
    expect(outcome.output).toEqual({ answer: '42' });
    expect(outcome.structured).toMatchObject({ attempts: 1, repaired: 0, source: 'final-text' });
    expect(session.log.events.some((e) => e.type === 'output/repair')).toBe(false);
  });

  it('feeds AJV errors back and accepts a corrected fenced JSON on the next attempt', async () => {
    const fence = String.fromCharCode(96).repeat(3);
    const kernel = await kernelWith([
      '{"answer": 123}',
      fence + 'json' + String.fromCharCode(10) + '{"answer":"ok"}' + String.fromCharCode(10) + fence,
    ]);
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.submit('give answer', 'test', undefined, { outputSchema: schema });
    await session.whenIdle();
    const outcome = completedOutcome(session);
    expect(outcome.status).toBe('completed');
    if (outcome.status !== 'completed') throw new Error('not completed');
    expect(outcome.output).toEqual({ answer: 'ok' });
    expect(outcome.structured).toMatchObject({ attempts: 2, repaired: 1 });
    const repairs = session.log.events.filter((e) => e.type === 'output/repair');
    expect(repairs).toHaveLength(1);
    if (repairs[0]?.type !== 'output/repair') throw new Error('bad repair event');
    expect(repairs[0].errors.join(' ')).toContain('answer');
  });

  it('fails clearly with output_schema_retries_exhausted after the repair budget', async () => {
    const kernel = await kernelWith(['not json', 'still not json', 'nope']);
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.submit('give answer', 'test', undefined, { outputSchema: schema });
    await session.whenIdle();
    const outcome = completedOutcome(session);
    expect(outcome.status).toBe('failed');
    if (outcome.status !== 'failed') throw new Error('not failed');
    expect(outcome.code).toBe('output_schema_retries_exhausted');
    expect(outcome.validationErrors?.length).toBeGreaterThan(0);
    expect(session.log.events.filter((e) => e.type === 'output/repair')).toHaveLength(2);
  });

  it('leaves outcomes unchanged when no schema is active', async () => {
    const kernel = await kernelWith(['plain prose']);
    const session = await kernel.sessions.create({ cwd: '/w' });
    await session.submit('hello', 'test');
    await session.whenIdle();
    expect(completedOutcome(session)).toEqual({ status: 'completed' });
  });

  it('applies a session-level host schema to every turn', async () => {
    const kernel = await kernelWith(['{"answer":"host"}']);
    const session = await kernel.sessions.create({ cwd: '/w', host: { outputSchema: schema } });
    await session.submit('give answer', 'test');
    await session.whenIdle();
    const outcome = completedOutcome(session);
    expect(outcome.status).toBe('completed');
    if (outcome.status !== 'completed') throw new Error('not completed');
    expect(outcome.output).toEqual({ answer: 'host' });
  });
});
