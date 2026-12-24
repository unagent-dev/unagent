import type { SessionId } from '@unagent/contracts';

/**
 * Interactive "allow for this session" grants shared by one agent tree.
 * The key is pipeline-specific (tool name plus argument/domain scope), so a
 * child grant does not broaden unrelated calls in the parent or siblings.
 */
export class SessionGrantBroker {
  private readonly grants = new Map<SessionId, Set<string>>();

  has(rootSessionId: SessionId, key: string): boolean {
    return this.grants.get(rootSessionId)?.has(key) === true;
  }

  add(rootSessionId: SessionId, key: string): void {
    const set = this.grants.get(rootSessionId) ?? new Set<string>();
    set.add(key);
    this.grants.set(rootSessionId, set);
  }
}
