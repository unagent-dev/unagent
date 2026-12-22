import { describe, expect, it, vi } from 'vitest';
import { beginUpgrade } from '../src/upgrade.ts';

describe('beginUpgrade', () => {
  it('notifies all attached clients and returns force restart timing', () => {
    const notify = vi.fn();
    const result = beginUpgrade({ notify }, { info: { name: 'test', version: '0.3.5' }, shutdown: () => {} }, { mode: 'force', to: '0.3.6' });
    expect(result).toEqual({ accepted: true, mode: 'force', restartInMs: 2500 });
    expect(notify).toHaveBeenCalledWith('server.upgrading', { from: '0.3.5', to: '0.3.6', mode: 'force' });
  });

  it('defaults unknown mode to force and waits mode has no timer', () => {
    const result = beginUpgrade({ notify() {} }, { info: { name: 'test', version: '0.3.5' }, shutdown: () => {} }, { to: '0.3.6' });
    expect(result).toEqual({ accepted: true, mode: 'force', restartInMs: 2500 });
    const waiting = beginUpgrade({ notify() {} }, { info: { name: 'test', version: '0.3.5' }, shutdown: () => {} }, { mode: 'wait' });
    expect(waiting).toEqual({ accepted: true, mode: 'wait' });
  });
});
