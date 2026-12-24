import type { CompactProgress, ProcessTaskInfo, SessionEvent, TurnId } from '@unagent/contracts';

export type SessionState = 'idle' | 'running' | 'closed';

/** Transport-level update: logged events plus unlogged streaming deltas. */
export type SessionUpdate =
  | { kind: 'event'; event: SessionEvent }
  | { kind: 'delta'; turnId: TurnId; text: string }
  | { kind: 'reasoning'; turnId: TurnId; text: string }
  // `turnId` is absent for progress emitted by a slash command (e.g. /compact)
  // that runs outside a turn; automatic salvage always carries its turn.
  | { kind: 'compact'; turnId?: TurnId; progress: CompactProgress }
  | { kind: 'processTasks'; tasks: ProcessTaskInfo[] };
