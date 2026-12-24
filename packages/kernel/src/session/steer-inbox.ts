import type { BackgroundTaskNotification, ImageAttachment, InputId, InputSource, SessionEvent } from '@unagent/contracts';
import { newInputId } from '../ids.ts';
import type { EventLog } from '../log/event-log.ts';

/** Delivery state of a steer submission. Mirrors the protocol `SteerDisposition`. */
export type SteerDisposition = 'pending' | 'queued' | 'injected';

export interface SteerResult {
  inputId: InputId;
  disposition: SteerDisposition;
}

/**
 * Per-active-turn next-step queue. Steers are claimed at safe loop boundaries;
 * anything left when the turn ends is flushed into the next-turn inbox so a
 * mid-turn correction is never silently dropped.
 */
export class SteerQueue {
  private readonly ids: InputId[] = [];

  push(inputId: InputId): void {
    this.ids.push(inputId);
  }

  includes(inputId: InputId): boolean {
    return this.ids.includes(inputId);
  }

  /** Atomically takes every pending steer for the active turn. */
  claim(): InputId[] {
    return this.ids.splice(0);
  }

  /** Moves unclaimed steers into the session's next-turn inbox. */
  flushInto(inbox: InputId[]): void {
    if (this.ids.length === 0) return;
    inbox.push(...this.ids);
    this.ids.length = 0;
  }
}

export const findInputByClientMessageId = (
  events: readonly SessionEvent[],
  clientMessageId: string,
): Extract<SessionEvent, { type: 'input/accepted' }> | undefined => {
  for (const event of events) {
    if (event.type === 'input/accepted' && event.clientMessageId === clientMessageId) return event;
  }
  return undefined;
};

/** Projects where a steered input stands for an idempotent replay. */
export const projectSteerDisposition = (
  events: readonly SessionEvent[],
  inputId: InputId,
  stillPendingInStepQueue: boolean,
): SteerDisposition => {
  if (stillPendingInStepQueue) return 'pending';
  for (const event of events) {
    if (event.type === 'turn/steered' && event.inputIds.includes(inputId)) return 'injected';
  }
  // Bound by turn/started (a degraded steer became a normal turn input), or
  // still unconsumed after a restart: both are queue semantics.
  return 'queued';
};

/** Dependencies `Session` supplies to the steer acceptance use case. */
export interface SteerHost {
  log: EventLog;
  steers: SteerQueue;
  assertOpen: () => void;
  /** True while a turn is active and its abort controller has not fired. */
  isTurnActive: () => boolean;
  enqueue: (inputIds: InputId[]) => void;
}

/** Share the delivery boundary, not the authority or the user-steer envelope. */
const routeAccepted = (host: SteerHost, inputId: InputId): SteerResult => {
  if (host.isTurnActive()) {
    host.steers.push(inputId);
    return { inputId, disposition: 'pending' };
  }
  host.enqueue([inputId]);
  return { inputId, disposition: 'queued' };
};

export const acceptTaskNotification = async (host: SteerHost, notification: BackgroundTaskNotification, text: string): Promise<void> => {
  host.assertOpen();
  const inputId = newInputId();
  await host.log.append({ type: 'input/accepted', inputId, text, source: 'peer', intent: 'notification', notification });
  routeAccepted(host, inputId);
};

/**
 * Records a steer input durably (the `input/accepted` event is the idempotency
 * index) and routes it to the next-step queue when a turn is active, otherwise
 * degrades to the ordinary next-turn inbox.
 */
export const acceptSteer = async (
  host: SteerHost,
  text: string,
  source: InputSource,
  options: { clientMessageId?: string; attachments?: readonly ImageAttachment[] } = {},
): Promise<SteerResult> => {
  host.assertOpen();
  if (options.clientMessageId !== undefined) {
    const existing = findInputByClientMessageId(host.log.events, options.clientMessageId);
    if (existing !== undefined) {
      return {
        inputId: existing.inputId,
        disposition: projectSteerDisposition(host.log.events, existing.inputId, host.steers.includes(existing.inputId)),
      };
    }
  }
  const inputId = newInputId();
  await host.log.append({
    type: 'input/accepted',
    inputId,
    text,
    source,
    intent: 'steer',
    ...(options.clientMessageId === undefined ? {} : { clientMessageId: options.clientMessageId }),
    ...(options.attachments === undefined || options.attachments.length === 0 ? {} : { attachments: options.attachments }),
  });
  return routeAccepted(host, inputId);
};
