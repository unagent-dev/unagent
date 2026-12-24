import { describe, expect, it } from 'vitest';
import type { SessionId } from '@unagent/contracts';
import { BackgroundTaskRegistry } from '../src/session/background-tasks.ts';

describe('BackgroundTaskRegistry limits', () => {
  it('accepts an operator-configured cap', () => {
    const registry = new BackgroundTaskRegistry(() => 1_000, 2);
    const parent = 'p-config' as SessionId;
    const first = registry.reserve(parent);
    const second = registry.reserve(parent);
    registry.begin(parent, 'c1' as SessionId, 'a1', new AbortController());
    registry.begin(parent, 'c2' as SessionId, 'a2', new AbortController());
    first.release();
    second.release();
    expect(() => registry.reserve(parent)).toThrow(/at most 2 background tasks/);
  });
});
