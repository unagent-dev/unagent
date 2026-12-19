import type { CallId, InputId, TurnId } from './ids.ts';
import type { AssistantMessage, ChatMessage, ToolResult, TurnOutcome } from './messages.ts';

/** Contract versions this kernel accepts, newest first. The kernel keeps the previous major for one release. */
export const AGENT_LOOP_CONTRACTS = ['agent-loop@1'] as const;
export type AgentLoopContract = (typeof AGENT_LOOP_CONTRACTS)[number];

/** What one model call produced. The kernel has already logged it. */
export type ModelCallResult =
  | { kind: 'message'; step: number; message: AssistantMessage }
  | { kind: 'interrupted'; step: number }
  | { kind: 'failed'; step: number; error: string };

/**
 * What the kernel hands an agent loop for one turn. Every method that changes
 * the log goes through the kernel, which keeps the invariants: requests are
 * built from logged history only, tool calls run through the fixed pipeline,
 * and the handle stops working once the turn ends.
 */
export interface TurnHandle {
  readonly turnId: TurnId;
  /** Aborted when the user interrupts the turn. */
  readonly signal: AbortSignal;
  /**
   * Per-session cap on model requests for this turn, fixed when the session
   * was created. `null` means unlimited. Undefined on older handles (or
   * handles from an out-of-process runner that did not forward it); the loop
   * then falls back to its own resolved configuration.
   */
  readonly maxSteps?: number | null;
  /** Model history projected from the logged events. */
  history(): Promise<ChatMessage[]>;
  /**
   * Starts a step and sends one model request built from history, the prompt
   * and the registered tools. Logs step/started, usage, the message (or the
   * partial text on interrupt, or the failed attempt) and tool/requested for
   * every call in the message. Rejects while a call of the previous message
   * has no result yet.
   */
  callModel(): Promise<ModelCallResult>;
  /**
   * Runs a call from the latest model message through the tool pipeline and
   * resolves once its tool/result is logged. Calls may run in parallel;
   * results are logged in the order the model issued them. Each call runs at
   * most once.
   */
  runTool(callId: CallId): Promise<ToolResult>;
  /**
   * Claims steer inputs queued for this turn at a safe step boundary. The
   * kernel appends `turn/steered` for the claimed ids before resolving, so the
   * next `callModel()` includes them. Returns an empty list when nothing is
   * pending. Optional: loops that do not call it leave steers to be drained as
   * the next turn's queue. Must only be called after the previous model
   * message's tool calls have all resolved (or before the first request).
   */
  drainSteers?(): Promise<readonly InputId[]>;
}

/** Runs the steps of one turn. The kernel writes turn/started before and turn/completed after. */
export interface AgentLoop {
  readonly contract: AgentLoopContract;
  runTurn(turn: TurnHandle): Promise<TurnOutcome>;
}
