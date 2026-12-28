import type { ContextCompactor } from '@unagent/contracts';
import { describe, expect, it } from 'vitest';
import { measurePressure } from '../src/session/context-pressure.ts';

const compactor = {
  contract: 'context-compactor@1',
  owner: 'compaction',
  triggerRatio: 0.85,
  salvage: async () => false,
} as unknown as ContextCompactor;

describe('context pressure', () => {
  it('uses the configured context window for the auto-compaction trigger', () => {
    const env = { events: () => [], maxContextTokens: 200_000 };
    const state = {};

    expect(measurePressure(env, 169_999, compactor, state).salvageDue).toBe(false);
    expect(measurePressure(env, 170_001, compactor, state).salvageDue).toBe(true);
    expect(measurePressure({ ...env, compactionTriggerRatio: 0.6 }, 119_999, compactor, {}).salvageDue).toBe(false);
    expect(measurePressure({ ...env, compactionTriggerRatio: 0.6 }, 120_001, compactor, {}).salvageDue).toBe(true);
    expect(measurePressure({ ...env, compactionTriggerRatio: 0 }, 1, compactor, {}).salvageDue).toBe(true);
  });
});
