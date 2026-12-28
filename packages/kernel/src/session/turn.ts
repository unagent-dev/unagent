import { AGENT_LOOP_CONTRACTS, HarnessError, type AgentLoop, type CompactProgress, type InputId, type JsonSchema, type SessionApprovalPolicy, type TurnId, type TurnOutcome } from '@unagent/contracts';
import { requireContract } from '../host/contracts.ts';
import type { PluginEventRegistry } from '../host/profile-check.ts';
import type { Scope } from '../host/scope.ts';
import { newTurnId } from '../ids.ts';
import type { EventLog } from '../log/event-log.ts';
import type { ToolPipeline } from '../tools/pipeline.ts';
import type { ToolDeferral } from '../tools/deferral.ts';
import type { ContextLimitSource } from './context-pressure.ts';
import { TurnController, type TurnEnding } from './turn-handle.ts';

/** How long an agent loop has to return after an interrupt. A kernel constant, not a setting. */
export const INTERRUPT_GRACE_MS = 5_000;

export interface TurnEnv {
  scope: Scope;
  log: EventLog;
  pipeline: ToolPipeline;
  cwd: string;
  /** The context limit, read for every model request so `/autocompact` reaches a running turn. */
  maxContextTokens: ContextLimitSource;
  /** The operator's `/autocompact` cap when one is in effect, named in an over-limit failure. */
  autoCompactCap?: () => number | undefined;
  signal: AbortSignal;
  onDelta: (turnId: TurnId, text: string) => void;
  onReasoning: (turnId: TurnId, text: string) => void;
  sessionPolicy?: () => SessionApprovalPolicy | null;
  /** The session's thinking-effort override, read for every model request. */
  reasoningEffort?: () => string | null | undefined;
  /** Workflow mode: multi-agent orchestration guidance. Absent: off. */
  workflowMode?: () => boolean;
  /** Whether start_agent catalog collaborators are registered. */
  collaborativeAgents?: () => boolean;
  /** Sticky tool presentation; `code` restricts direct data tools and injects SDK guidance. */
  presentation?: () => 'native' | 'code' | 'auto';
  /** Deferred tool loading of this session; absent sends every tool schema. */
  deferral?: ToolDeferral;
  /** Session-scoped plugin settings for prompt sections. */
  pluginSettings?: () => Readonly<Record<string, unknown>>;
  scriptHintEvery?: number;
  /** Per-session model-request cap; undefined lets the loop use its own config. */
  maxSteps?: number | null;
  /** Session override for the auto-compaction trigger ratio; 0 means immediate pressure. */
  compactionTriggerRatio?: () => number | undefined;
  /** JSON Schema enforced on this turn's terminal output (turn override or session default). */
  outputSchema?: JsonSchema;
  pluginEvents?: PluginEventRegistry;
  onCompactProgress?: (turnId: TurnId, progress: CompactProgress) => void;
  /** Atomically takes steer inputs waiting for this turn at a boundary. */
  claimSteerBatch?: () => InputId[];
  /** Whether projected steer messages get the anchoring envelope. */
  steerEnvelope?: () => boolean;
}

const INTERRUPTED: TurnOutcome = { status: 'interrupted', reason: 'user' };

/** Throws when the agent loop does not implement a contract version this kernel accepts. */
export const assertAgentLoop = (loop: AgentLoop | undefined): AgentLoop =>
  requireContract('agentLoop', loop, AGENT_LOOP_CONTRACTS, ['runTurn'], 'add loop-default to the profile');

/** A loop may return anything at runtime; only the documented outcomes reach the log. */
const checkOutcome = (outcome: unknown): TurnOutcome => {
  const value = outcome as Partial<TurnOutcome> | undefined;
  if (value?.status === 'completed') {
    const completed = value as Extract<TurnOutcome, { status: 'completed' }>;
    return {
      status: 'completed',
      ...(completed.output === undefined ? {} : { output: completed.output }),
      ...(completed.structured === undefined ? {} : { structured: completed.structured }),
    };
  }
  if (value?.status === 'interrupted') return INTERRUPTED;
  if (value?.status === 'failed') {
    const failed = value as Extract<TurnOutcome, { status: 'failed' }>;
    return {
      status: 'failed',
      error: typeof failed.error === 'string' ? failed.error : 'agent loop failed',
      ...(failed.code === undefined ? {} : { code: failed.code }),
      ...(Array.isArray(failed.validationErrors) ? { validationErrors: failed.validationErrors.filter((item): item is string => typeof item === 'string') } : {}),
    };
  }
  throw new HarnessError('contract_violation', 'agent loop returned an unknown turn outcome');
};

/** The loop's outcome, or "interrupted" once the grace period after an interrupt has passed. */
const withGrace = (running: Promise<TurnOutcome>, signal: AbortSignal): Promise<TurnOutcome> => {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<TurnOutcome>((resolve) => {
    const start = (): void => {
      timer = setTimeout(() => resolve(INTERRUPTED), INTERRUPT_GRACE_MS);
      timer.unref();
    };
    if (signal.aborted) start();
    else signal.addEventListener('abort', start, { once: true });
  });
  // A loop that outlives the grace period may still reject later; nothing waits for it.
  running.catch(() => undefined);
  return Promise.race([running, expired]).finally(() => clearTimeout(timer));
};

const endingOf = (outcome: TurnOutcome): TurnEnding =>
  outcome.status === 'completed' ? 'ended' : outcome.status === 'failed' ? 'failed' : 'interrupted';

/**
 * One turn: the kernel writes turn/started, hands the agent-loop plugin a
 * TurnHandle, then revokes the handle, closes open calls and writes exactly
 * one turn/completed, whatever the loop did.
 */
export const runTurn = async (env: TurnEnv, inputIds: InputId[]): Promise<TurnOutcome> => {
  const turnId = newTurnId();
  await env.log.append({ type: 'turn/started', turnId, inputIds });
  const controller = new TurnController({ ...env, turnId });
  let outcome: TurnOutcome;
  try {
    const loop = assertAgentLoop(env.scope.tryGet('agentLoop'));
    outcome = checkOutcome(await withGrace(loop.runTurn(controller.handle), env.signal));
  } catch (cause) {
    outcome = { status: 'failed', error: cause instanceof Error ? cause.message : String(cause) };
  }
  await controller.finish(endingOf(outcome));
  await env.log.append({ type: 'turn/completed', turnId, outcome });
  return outcome;
};
