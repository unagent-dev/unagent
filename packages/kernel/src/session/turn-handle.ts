import {
  HarnessError,
  type CallId,
  type CompactProgress,
  type InputId,
  type JsonSchema,
  type ModelCallResult,
  type OutputVerdict,
  type SessionApprovalPolicy,
  type SessionEventDraft,
  type ToolCall,
  type ToolResult,
  type TurnHandle,
  type TurnId,
} from '@unagent/contracts';
import type { Scope } from '../host/scope.ts';
import type { PluginEventRegistry } from '../host/profile-check.ts';
import type { EventLog } from '../log/event-log.ts';
import type { ToolPipeline } from '../tools/pipeline.ts';
import { requireContext } from './context.ts';
import { runModelStep, type ModelCallEnv } from './model-call.ts';
import type { ToolDeferral } from '../tools/deferral.ts';
import type { ContextLimitSource, SalvageState } from './context-pressure.ts';
import { evaluateStructuredOutput } from './structured-output.ts';
import { HintCounter, withScriptHint } from '../scripts/hints.ts';
import { RUN_SCRIPT } from '../scripts/tool.ts';
import { findOpenCalls } from './open-calls.ts';

export interface TurnControllerEnv {
  scope: Scope;
  log: EventLog;
  pipeline: ToolPipeline;
  cwd: string;
  maxContextTokens: ContextLimitSource;
  autoCompactCap?: () => number | undefined;
  turnId: TurnId;
  /** The user's interrupt for this turn. */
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
  /** Tool presentation for this turn. */
  presentation?: () => 'native' | 'code' | 'auto';
  /** Session-scoped plugin settings for prompt sections. */
  pluginSettings?: () => Readonly<Record<string, unknown>>;
  /** Direct read-only calls after which a result suggests run_script; 0 turns it off. Absent: no hints. */
  scriptHintEvery?: number;
  /** Per-session model-request cap forwarded to the loop handle; undefined keeps the loop default. */
  maxSteps?: number | null;
  /** Session override for the auto-compaction trigger ratio. */
  compactionTriggerRatio?: () => number | undefined;
  /** Plugin event registry for compaction salvage writes. */
  pluginEvents?: PluginEventRegistry;
  /** Ephemeral compaction progress forwarded to clients. */
  onCompactProgress?: (turnId: TurnId, progress: CompactProgress) => void;
  /** Atomically takes steer inputs waiting for this turn at a boundary. */
  claimSteerBatch?: () => InputId[];
  /** Whether projected steer messages get the anchoring envelope. */
  steerEnvelope?: () => boolean;
  deferral?: ToolDeferral;
  /** JSON Schema enforced on this turn's terminal output. */
  outputSchema?: JsonSchema;
}

/** How the turn ended, used in the result of calls the kernel closes. */
export type TurnEnding = 'ended' | 'failed' | 'interrupted';

const WORDING: Record<TurnEnding, string> = { ended: 'turn ended', failed: 'turn failed', interrupted: 'turn interrupted' };

const violation = (message: string): HarnessError => new HarnessError('contract_violation', message);

interface Waiter {
  resolve: (result: ToolResult) => void;
  reject: (error: unknown) => void;
}

/**
 * Owns the TurnHandle of one turn and keeps the kernel invariants while a
 * plugin drives it: every log write goes through here, tool results are
 * written in the order the model issued the calls, and after `finish` the
 * handle rejects every call.
 */
export class TurnController {
  readonly handle: TurnHandle;
  private readonly env: TurnControllerEnv;
  private readonly end = new AbortController();
  /** The user's interrupt or the end of the turn, whichever comes first. */
  private readonly signal: AbortSignal;
  private live = true;
  private step = 0;
  /** Calls of the latest model message, in issue order. */
  private calls: ToolCall[] = [];
  /** Index in `calls` of the next tool/result to write. */
  private next = 0;
  private readonly invoked = new Set<CallId>();
  private readonly results = new Map<CallId, ToolResult>();
  private readonly waiters = new Map<CallId, Waiter>();
  private writing: Promise<void> = Promise.resolve();
  private readonly hints: HintCounter;
  /** Shared by the turn's steps so automatic compaction is not retried until the context has grown again. */
  private readonly salvageState: SalvageState = {};
  /** Number of structured-output repairs already logged for this turn. */
  private outputRepairCount = 0;

  constructor(env: TurnControllerEnv) {
    this.env = env;
    // Only a session that offers run_script gets hints about it.
    // Hints only in workflow mode, and only in a session that offers run_script.
    const hinting = env.workflowMode?.() === true && env.scope.get('tools').get(RUN_SCRIPT) !== undefined;
    this.hints = new HintCounter(hinting ? (env.scriptHintEvery ?? 0) : 0);
    this.signal = AbortSignal.any([env.signal, this.end.signal]);
    this.handle = Object.freeze({
      turnId: env.turnId,
      signal: env.signal,
      ...(env.maxSteps === undefined ? {} : { maxSteps: env.maxSteps }),
      history: () => this.history(),
      callModel: () => this.callModel(),
      runTool: (callId: CallId) => this.runTool(callId),
      drainSteers: () => this.drainSteers(),
      ...(env.outputSchema === undefined ? {} : { outputSchema: env.outputSchema }),
      validateFinalOutput: (text: string) => this.validateFinalOutput(text),
      recordOutputRepair: (errors: readonly string[]) => this.recordOutputRepair(errors),
    });
  }

  /**
   * Revokes the handle, stops work still running for it, and closes every
   * call of the turn that has no result: with its computed result if it has
   * one, otherwise as interrupted.
   */
  async finish(ending: TurnEnding): Promise<void> {
    if (!this.live) return;
    this.live = false;
    this.end.abort();
    await this.writing.catch(() => undefined);
    for (const open of findOpenCalls(this.env.log.events, this.env.turnId)) {
      const result: ToolResult = this.results.get(open.callId) ?? {
        status: 'error',
        code: 'interrupted',
        message: `${WORDING[ending]}; the call ${open.started ? 'may have partially executed' : 'was not executed'}`,
      };
      await this.env.log.append({ type: 'tool/result', callId: open.callId, result });
      this.waiters.get(open.callId)?.resolve(result);
    }
    this.waiters.clear();
    this.results.clear();
  }

  private async history() {
    this.assertLive();
    return requireContext(this.env.scope).project(this.env.log.events, { steerEnvelope: this.env.steerEnvelope?.() ?? true });
  }

  /**
   * Claims the active turn's pending steers at a safe boundary and logs
   * `turn/steered` so the next model request projects them inside this turn.
   */
  private async drainSteers(): Promise<InputId[]> {
    this.assertLive();
    const ids = this.env.claimSteerBatch?.() ?? [];
    if (ids.length === 0) return [];
    await this.env.log.append({ type: 'turn/steered', turnId: this.env.turnId, inputIds: ids });
    return ids;
  }

  private validateFinalOutput(text: string): OutputVerdict {
    this.assertLive();
    const schema = this.env.outputSchema;
    if (schema === undefined) return { ok: true, value: text };
    const validator = this.env.scope.tryGet('validator');
    return evaluateStructuredOutput(schema, text, validator);
  }

  private async recordOutputRepair(errors: readonly string[]): Promise<void> {
    this.assertLive();
    this.outputRepairCount += 1;
    await this.append({ type: 'output/repair', turnId: this.env.turnId, attempt: this.outputRepairCount, errors: [...errors] });
  }

  private async callModel(): Promise<ModelCallResult> {
    this.assertLive();
    if (this.next < this.calls.length) throw violation('every tool call of the previous model message needs a result before the next model call');
    const step = this.step;
    if (this.env.signal.aborted) return { kind: 'interrupted', step };
    this.step += 1;
    await this.append({ type: 'step/started', turnId: this.env.turnId, step });
    const outcome = await runModelStep(this.modelEnv(), step, this.signal);
    if (outcome.kind !== 'message') return { ...outcome, step };
    this.calls = outcome.message.toolCalls;
    this.next = 0;
    this.invoked.clear();
    // tool/requested for every call comes first, in issue order, before any call runs.
    for (const call of this.calls) {
      this.assertLive();
      await this.env.pipeline.request(call, this.env.turnId);
    }
    return { kind: 'message', step, message: outcome.message };
  }

  private runTool(callId: CallId): Promise<ToolResult> {
    this.assertLive();
    const index = this.calls.findIndex((call) => call.id === callId);
    const call = this.calls[index];
    if (call === undefined) throw violation(`${callId} is not a tool call of the latest model message`);
    if (this.invoked.has(callId)) throw violation(`tool call ${callId} was already run`);
    const skipped = this.calls.slice(0, index).find((earlier) => !this.invoked.has(earlier.id));
    if (skipped !== undefined) throw violation(`run tool calls in the order the model issued them; ${skipped.id} comes before ${callId}`);
    this.invoked.add(callId);
    const done = new Promise<ToolResult>((resolve, reject) => this.waiters.set(callId, { resolve, reject }));
    const tool = this.env.scope.get('tools').get(call.name);
    const hint = this.hints.next(call.name, tool?.annotations.readOnly === true);
    void this.env.pipeline.decide(call, this.env.turnId, this.signal).then(
      (result) => this.settle(callId, hint === null ? result : withScriptHint(result, hint)),
      (cause: unknown) => this.settle(callId, { status: 'error', code: 'failed', message: cause instanceof Error ? cause.message : String(cause) }),
    );
    return done;
  }

  private settle(callId: CallId, result: ToolResult): void {
    this.results.set(callId, result);
    this.writing = this.writing.then(() => this.writeReady()).catch((error: unknown) => {
      for (const waiter of this.waiters.values()) waiter.reject(error);
      this.waiters.clear();
    });
  }

  /** Writes results that are ready, stopping at the first earlier call still running. */
  private async writeReady(): Promise<void> {
    while (this.live && this.next < this.calls.length) {
      const call = this.calls[this.next];
      const result = call === undefined ? undefined : this.results.get(call.id);
      if (call === undefined || result === undefined) return;
      await this.env.log.append({ type: 'tool/result', callId: call.id, result });
      this.results.delete(call.id);
      this.next += 1;
      this.waiters.get(call.id)?.resolve(result);
      this.waiters.delete(call.id);
    }
  }

  private modelEnv(): ModelCallEnv {
    const { scope, cwd, maxContextTokens, autoCompactCap, turnId, log, onDelta, onReasoning, sessionPolicy, reasoningEffort, workflowMode, collaborativeAgents, presentation, deferral, pluginSettings, pluginEvents, onCompactProgress, steerEnvelope, outputSchema, compactionTriggerRatio } = this.env;
    return {
      scope, cwd, maxContextTokens, autoCompactCap, turnId, log, onDelta, onReasoning,
      events: () => log.events, append: (draft) => this.append(draft),
      ...(pluginEvents === undefined ? {} : { pluginEvents }),
      ...(onCompactProgress === undefined ? {} : { onCompactProgress: (progress: CompactProgress) => onCompactProgress(turnId, progress) }),
      salvageState: this.salvageState,
      ...(steerEnvelope === undefined ? {} : { steerEnvelope }),
      ...(outputSchema === undefined ? {} : { outputSchema }),
      ...(compactionTriggerRatio === undefined ? {} : { compactionTriggerRatio }),
      ...(sessionPolicy === undefined ? {} : { sessionPolicy }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(workflowMode === undefined ? {} : { workflowMode }),
      ...(collaborativeAgents === undefined ? {} : { collaborativeAgents }),
      ...(presentation === undefined ? {} : { presentation }),
      ...(deferral === undefined ? {} : { deferral }),
      ...(pluginSettings === undefined ? {} : { pluginSettings }),
    };
  }

  private append(draft: SessionEventDraft): Promise<unknown> {
    this.assertLive();
    return this.env.log.append(draft);
  }

  private assertLive(): void {
    if (!this.live) throw new HarnessError('handle_revoked', `turn ${this.env.turnId} has ended; its handle no longer works`);
  }
}
