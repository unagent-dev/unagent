import type { CompactProgress, SessionEvent, TurnId } from '@unagent/contracts';

export type SessionState = 'idle' | 'running' | 'closed';

/** Transport-level update: logged events plus unlogged streaming deltas. */
export type SessionUpdate =
  | { kind: 'event'; event: SessionEvent }
  | { kind: 'delta'; turnId: TurnId; text: string }
  | { kind: 'reasoning'; turnId: TurnId; text: string }
  | { kind: 'compact'; turnId: TurnId; progress: CompactProgress };
