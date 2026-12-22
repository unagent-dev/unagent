import { describe, expect, it } from 'vitest';
import { discoveryTimeoutMs, modelPollMs, modelRetryCount } from '../src/model-discovery-config.ts';

describe('model discovery env tuning', () => {
  it('uses defaults when unset/invalid', () => {
    expect(modelRetryCount({})).toBe(3);
    expect(discoveryTimeoutMs({})).toBe(5000);
    expect(modelPollMs({})).toBe(900);
    expect(modelRetryCount({ UNAGENT_MODEL_RETRIES: 'nope' })).toBe(3);
    expect(modelPollMs({ UNAGENT_MODEL_POLL_MS: '' })).toBe(900);
  });

  it('reads and clamps values', () => {
    expect(modelRetryCount({ UNAGENT_MODEL_RETRIES: '0' })).toBe(0);
    expect(modelRetryCount({ UNAGENT_MODEL_RETRIES: '99' })).toBe(10);
    expect(discoveryTimeoutMs({ UNAGENT_MODEL_DISCOVERY_TIMEOUT_MS: '200' })).toBe(500);
    expect(discoveryTimeoutMs({ UNAGENT_MODEL_DISCOVERY_TIMEOUT_MS: '999999' })).toBe(120000);
    expect(modelPollMs({ UNAGENT_MODEL_POLL_MS: '3000' })).toBe(3000);
    expect(modelPollMs({ UNAGENT_MODEL_POLL_MS: '50' })).toBe(200);
  });
});
