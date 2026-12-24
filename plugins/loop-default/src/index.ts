import { HarnessError, MAX_OUTPUT_REPAIR_ATTEMPTS, configNumber, configObject, definePlugin, type AgentLoop, type ToolCall, type TurnHandle, type TurnOutcome } from '@unagent/contracts';

export interface LoopDefaultConfig {
  /**
   * Model requests per turn; null (the default) means no limit, like Claude Code and Codex.
   * Interrupts and the context limit still end a runaway turn.
   */
  maxSteps: number | null;
  /** Run the tool calls of one model message at the same time (the kernel still logs results in issue order). */
  parallelTools: boolean;
}

/**
 * Model, then every tool call of the message, then model again, until the
 * model answers without tool calls. The calls of one message run at the same
 * time, so agents started in one message work in parallel; with
 * `parallelTools: false` they run one after another.
 */
const runToolBatch = async (turn: TurnHandle, calls: readonly ToolCall[], parallel: boolean): Promise<void> => {
  if (parallel) await Promise.all(calls.map((call) => turn.runTool(call.id)));
  else for (const call of calls) await turn.runTool(call.id);
};

interface StructuredGuardState {
  attempts: number;
  repairs: number;
}

interface StructuredGuardResult extends StructuredGuardState {
  outcome?: TurnOutcome;
  retry?: boolean;
}

/** Validates one terminal output; returns a terminal outcome or signals another model attempt. */
const structuredOutputGuard = async (
  turn: TurnHandle,
  text: string,
  state: StructuredGuardState,
): Promise<StructuredGuardResult> => {
  if (turn.outputSchema === undefined) return { ...state };
  if (typeof turn.validateFinalOutput !== 'function') {
    return { ...state, outcome: { status: 'failed', code: 'output_schema_unavailable', error: 'this loop handle cannot validate the active outputSchema' } };
  }
  const attempts = state.attempts + 1;
  const verdict = turn.validateFinalOutput(text);
  if (verdict.ok) {
    return {
      attempts,
      repairs: state.repairs,
      outcome: { status: 'completed', output: verdict.value, structured: { attempts, repaired: state.repairs, source: 'final-text' } },
    };
  }
  if (state.repairs >= MAX_OUTPUT_REPAIR_ATTEMPTS) {
    return {
      attempts,
      repairs: state.repairs,
      outcome: {
        status: 'failed',
        code: 'output_schema_retries_exhausted',
        error: 'model output did not match outputSchema after bounded retries',
        validationErrors: verdict.errors,
      },
    };
  }
  await turn.recordOutputRepair?.(verdict.errors);
  return { attempts, repairs: state.repairs + 1, retry: true };
};

export const createDefaultLoop = (config: LoopDefaultConfig): AgentLoop => ({
  contract: 'agent-loop@1',
  async runTurn(turn: TurnHandle): Promise<TurnOutcome> {
    // A per-session handle cap wins over the resolved plugin config; undefined
    // keeps the old config-driven bound so older handles behave unchanged.
    const limit = (turn.maxSteps === undefined ? config.maxSteps : turn.maxSteps) ?? Infinity;
    // Structured-output enforcement state for this turn (only used when a schema is active).
    let outputAttempts = 0;
    let outputRepairs = 0;
    for (let step = 0; step < limit; step += 1) {
      // Boundary 1: every previous tool batch is logged by now; claim steers
      // so they are part of the request this step is about to build.
      await turn.drainSteers?.();
      const result = await turn.callModel();
      if (result.kind === 'interrupted') return { status: 'interrupted', reason: 'user' };
      if (result.kind === 'failed') return { status: 'failed', error: result.error };
      if (result.message.toolCalls.length === 0) {
        // Only claim late inputs if another request can see them. At the step
        // limit the kernel moves unclaimed steers and notices to the next turn.
        const lateInputs = step + 1 < limit ? await turn.drainSteers?.() : undefined;
        if (lateInputs && lateInputs.length > 0) continue;
        const guard = await structuredOutputGuard(turn, result.message.text, {
          attempts: outputAttempts,
          repairs: outputRepairs,
        });
        outputAttempts = guard.attempts;
        outputRepairs = guard.repairs;
        if (guard.outcome !== undefined) return guard.outcome;
        if (guard.retry) continue;
        return { status: 'completed' };
      }
      await runToolBatch(turn, result.message.toolCalls, config.parallelTools);
      if (turn.signal.aborted) return { status: 'interrupted', reason: 'user' };
    }
    return { status: 'failed', error: `step limit of ${limit} reached` };
  },
});

export const loopDefault = definePlugin<LoopDefaultConfig>({
  name: 'loop-default',
  provides: ['agentLoop'],
  resolveConfig(raw) {
    const config = configObject('loop-default', raw);
    if (config.parallelTools !== undefined && typeof config.parallelTools !== 'boolean') {
      throw new HarnessError('config_invalid', 'loop-default: "parallelTools" must be a boolean');
    }
    const maxSteps = config.maxSteps === undefined || config.maxSteps === null ? null : configNumber('loop-default', config, 'maxSteps', 1);
    if (maxSteps !== null && !Number.isInteger(maxSteps)) throw new HarnessError('config_invalid', 'loop-default: "maxSteps" must be a positive integer');
    return { maxSteps, parallelTools: config.parallelTools !== false };
  },
  apply(ctx, config) {
    ctx.provide('agentLoop', createDefaultLoop(config));
  },
});
