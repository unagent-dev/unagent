import { HarnessError, configNumber, configObject, definePlugin, type AgentLoop, type TurnHandle, type TurnOutcome } from '@unagent/contracts';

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
export const createDefaultLoop = (config: LoopDefaultConfig): AgentLoop => ({
  contract: 'agent-loop@1',
  async runTurn(turn: TurnHandle): Promise<TurnOutcome> {
    // A per-session handle cap wins over the resolved plugin config; undefined
    // keeps the old config-driven bound so older handles behave unchanged.
    const limit = turn.maxSteps === undefined ? config.maxSteps : turn.maxSteps;
    for (let step = 0; limit === null || step < limit; step += 1) {
      // Boundary 1: every previous tool batch is logged by now; claim steers
      // so they are part of the request this step is about to build.
      await turn.drainSteers?.();
      const result = await turn.callModel();
      if (result.kind === 'interrupted') return { status: 'interrupted', reason: 'user' };
      if (result.kind === 'failed') return { status: 'failed', error: result.error };
      if (result.message.toolCalls.length === 0) {
        // Boundary 2: a steer may have arrived while this final response was
        // streaming. Claim it and keep the same turn alive instead of ending.
        const lateSteers = await turn.drainSteers?.();
        if (lateSteers && lateSteers.length > 0) continue;
        return { status: 'completed' };
      }
      if (config.parallelTools) await Promise.all(result.message.toolCalls.map((call) => turn.runTool(call.id)));
      else for (const call of result.message.toolCalls) await turn.runTool(call.id);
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
