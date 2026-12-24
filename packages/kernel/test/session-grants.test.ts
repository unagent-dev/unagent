import { asSessionId } from '@unagent/contracts';
import { describe, expect, it } from 'vitest';
import { SessionGrantBroker } from '../src/tools/session-grants.ts';

describe('SessionGrantBroker', () => {
  it('shares a key within one root team but not across root sessions', () => {
    const grants = new SessionGrantBroker();
    const rootA = asSessionId('sess_a');
    const rootB = asSessionId('sess_b');

    grants.add(rootA, 'shell:/workspace');

    expect(grants.has(rootA, 'shell:/workspace')).toBe(true);
    expect(grants.has(rootB, 'shell:/workspace')).toBe(false);
    expect(grants.has(rootA, 'shell:/other')).toBe(false);
  });
});
