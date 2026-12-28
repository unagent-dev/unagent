import {
  PROMPT_CONTRACTS,
  asCallId,
  estimateRequestTokens,
  type AssistantMessage,
  type CompactProgress,
  type ContextCompactor,
  type FinishReason,
  type JsonSchema,
  type PromptSection,
  type ProviderBlocks,
  type SessionApprovalPolicy,
  type ModelRequest,
  type SessionEvent,
  type SessionEventDraft,
  type TokenUsage,
  type ToolCall,
  type TurnId,
} from '@unagent/contracts';
import { requireContract } from '../host/contracts.ts';
import { appendPluginEvent } from '../host/plugin-events.ts';
import type { PluginEventRegistry } from '../host/profile-check.ts';
import type { Scope } from '../host/scope.ts';
import type { EventLog } from '../log/event-log.ts';
import { streamWithRetry } from './model-retry.ts';
import { newCallId } from '../ids.ts';
import { compactorFor } from './context-limit.ts';
import { latestObservedInput, measurePressure, readContextLimit, type ContextLimitSource, type SalvageState } from './context-pressure.ts';
import { requireContext, resolveRequestMessages } from './context.ts';
import { GenerationTiming, toUsage } from './model-usage.ts';
import { renderStructuredOutputNote } from './structured-output.ts';
import { workflowNoteFor } from '../scripts/workflow.ts';
import { codeProjectionEnabled, isCodeDirectTool, renderCodeModeNote } from '../scripts/code-mode.ts';
import { routeTask } from '../scripts/route.ts';
import { historyEpoch } from './history-epoch.ts';

export interface ModelCallEnv {
  scope: Scope;
  cwd: string;
  maxContextTokens: ContextLimitSource;
  /** The operator's `/autocompact` cap when one is in effect, named in an over-limit failure. */
  autoCompactCap?: () => number | undefined;
  turnId: TurnId;
  events: () => readonly SessionEvent[];
  append: (draft: SessionEventDraft) => Promise<unknown>;
  /** The session log, used to bind salvage event writes. */
  log: EventLog;
  /** Plugin event registry, needed to bind salvage writes to the compactor's owner. */
  pluginEvents?: PluginEventRegistry;
  /** Ephemeral compaction progress, surfaced to clients without entering the log. */
  onCompactProgress?: (progress: CompactProgress) => void;
  /** Per-turn guard: set by a salvage attempt, cleared once the request has grown again. */
  salvageState?: SalvageState;
  onDelta: (turnId: TurnId, text: string) => void;
  onReasoning: (turnId: TurnId, text: string) => void;
  /** The session's approval override; provider-run tools it denies are not offered. */
  sessionPolicy?: () => SessionApprovalPolicy | null;
  /** Thinking-effort override; a string is sent per request, null/undefined leave the provider config in charge. */
  reasoningEffort?: () => string | null | undefined;
  /** Sticky tool presentation; `code` hides data-tool schemas and injects the script binding catalog. */
  presentation?: () => 'native' | 'code' | 'auto';
  /** Workflow mode: adds the run_script guidance to the system prompt. */
  workflowMode?: () => boolean;
  /** Whether start_agent catalog collaborators are registered for this session. */
  collaborativeAgents?: () => boolean;
  /** Session-scoped plugin settings slices passed to prompt section builders. */
  pluginSettings?: () => Readonly<Record<string, unknown>>;
  /** Whether projected steer messages get the anchoring envelope. */
  steerEnvelope?: () => boolean;
  /** Active output schema for this turn; injected as a prompt note when present. */
  outputSchema?: JsonSchema;
}

export type StepOutcome =
  | { kind: 'message'; message: AssistantMessage }
  | { kind: 'interrupted' }
  | { kind: 'failed'; error: string };

/** Rough size check shared with compaction (4 chars per token). */
const estimateTokens = estimateRequestTokens;

const withReasoning = (message: Omit<AssistantMessage, 'reasoning'>, reasoning: string): AssistantMessage =>
  reasoning === '' ? message : { ...message, reasoning };

const withRaw = (message: AssistantMessage, raw: ProviderBlocks | undefined): AssistantMessage => (raw === undefined ? message : { ...message, raw });

const errorText = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/**
 * Provider-run tools for this request. They skip the tool pipeline, so the
 * kernel drops one the user denied for the session (or that approval-mode
 * read-only rules out) and one a client tool of the same name replaces.
 */
const allowedServerTools = (env: ModelCallEnv, clientTools: readonly string[]): string[] => {
  const offered = env.scope.tryGet('model')?.serverTools ?? [];
  const policy = env.sessionPolicy?.() ?? null;
  const mode = policy?.mode ?? env.scope.tryGet('approver')?.describe?.().mode;
  if (mode === 'read-only') return [];
  const denied = new Set([...(policy?.denyTools ?? []), ...(env.scope.tryGet('approver')?.describe?.().denyTools ?? [])]);
  return offered.filter((name) => !denied.has(name) && !clientTools.includes(name));
};

/**
 * A provider-run search is not in the tool list the model reads, so without
 * this the model says it has no web search and guesses URLs for web_fetch.
 * Added only while the search is offered, so it is never wrong.
 */
export const SERVER_SEARCH_NOTE = [
  '# Web search',
  '',
  'You can search the web directly: the model provider runs web_search for you, so it is not in your tool list.',
  'When you need current information or do not know the URL, search first.',
  'Use web_fetch only to read a URL you already have.',
  'Do not end a reply by saying you will search; search in the same reply.',
].join('\n');

/** run_script guidance is added only in workflow mode (/workflow); by default the model just has the tool. */
const withNote = (system: string, serverTools: readonly string[], workflowNote?: string, codeNote?: string, structuredNote?: string): string => {
  const notes = [
    ...(serverTools.includes('web_search') ? [SERVER_SEARCH_NOTE] : []),
    ...(codeNote === undefined ? [] : [codeNote]),
    ...(workflowNote === undefined ? [] : [workflowNote]),
    ...(structuredNote === undefined ? [] : [structuredNote]),
  ];
  return [system, ...notes].filter((part) => part !== '').join('\n\n');
};

/** Sections plugins add (ctx.section), in registration order; a failing section is left out rather than failing the request. */
const withSections = async (env: ModelCallEnv, system: string): Promise<string> => {
  const builders = env.scope.hooks('prompt:section') as PromptSection[];
  const session = { settings: env.pluginSettings?.(), id: env.log.sessionId, historyEpoch: historyEpoch(env.scope, env.events()) };
  const parts = await Promise.all(builders.map((build) => build({ cwd: env.cwd, session }).catch(() => null)));
  return [system, ...parts.filter((part): part is string => typeof part === 'string' && part !== '')].filter((part) => part !== '').join('\n\n');
};

/** Resolves sticky `code`, `native`, or per-turn `auto` task-shape routing. */
const resolveCodePresentation = (env: ModelCallEnv): boolean => {
  const setting = env.presentation?.() ?? 'native';
  if (setting === 'code') return true;
  if (setting === 'native') return false;
  // Reports supply data, not a new user task that can switch the tool surface.
  const latestInput = [...env.events()].reverse().find((event) => event.type === 'input/accepted' && event.intent !== 'notification');
  return routeTask(latestInput?.type === 'input/accepted' ? latestInput.text : '').presentation === 'code';
};

/** Model-visible input comes only from the log ("model-visible means logged"), the prompt and the registered tools. */
const buildRequest = async (env: ModelCallEnv): Promise<ModelRequest> => {
  const configured = env.scope.tryGet('prompt');
  const prompt = configured === undefined ? undefined : requireContract('prompt', configured, PROMPT_CONTRACTS, ['build'], '');
  const allToolDefinitions = env.scope.get('tools').list();
  // Without the run_script bridge (runner-less profile or a narrowed child
  // that was not bridged), keep direct schemas so the model is never left
  // with no usable data tools under code/auto routing.
  const codePresentation = codeProjectionEnabled(resolveCodePresentation(env), allToolDefinitions.map((tool) => tool.name));
  const directDefinitions = codePresentation ? allToolDefinitions.filter((tool) => isCodeDirectTool(tool.name)) : allToolDefinitions;
  const sdkDefinitions = codePresentation ? allToolDefinitions.filter((tool) => !isCodeDirectTool(tool.name)) : [];
  const tools = directDefinitions.map(({ name, description, input }) => ({ name, description, input }));
  // Shadow provider-run tools from the full registry even when their schemas move into the script SDK.
  const serverTools = allowedServerTools(env, allToolDefinitions.map((tool) => tool.name));
  const effort = env.reasoningEffort?.();
  const codeNote = codePresentation
    ? renderCodeModeNote(sdkDefinitions.map(({ name, description, input }) => ({ name, description, input })))
    : undefined;
  const workflowNote =
    env.workflowMode?.() === true && allToolDefinitions.some((tool) => tool.name === 'run_script')
      ? workflowNoteFor(env.collaborativeAgents?.() === true)
      : undefined;
  const structuredNote = renderStructuredOutputNote(env.outputSchema);
  const baseSystem =
    prompt === undefined ? '' : await prompt.build(env.cwd, { toolNames: allToolDefinitions.map((tool) => tool.name) });
  const system = withNote(await withSections(env, baseSystem), serverTools, workflowNote, codeNote, structuredNote);
  return {
    system,
    sessionId: env.log.sessionId,
    messages: await resolveRequestMessages(requireContext(env.scope).project(env.events(), { steerEnvelope: env.steerEnvelope?.() }), env.scope),
    tools,
    ...(serverTools.length === 0 ? {} : { serverTools }),
    // A concrete override wins for this request; null/undefined keep the provider's configured effort.
    ...(typeof effort === 'string' && effort !== '' ? { reasoningEffort: effort } : {}), outputSchema: env.outputSchema,
  };
};

type Streamed =
  | { kind: 'done'; text: string; reasoning: string; toolCalls: ToolCall[]; raw: ProviderBlocks | undefined; finishReason: FinishReason | undefined }
  | { kind: 'interrupted'; text: string; reasoning: string }
  | { kind: 'failed'; error: string; text: string; cause: unknown };

const stream = async (env: ModelCallEnv, request: ModelRequest, step: number, signal: AbortSignal): Promise<Streamed> => {
  let text = ''; let reasoning = '';
  const toolCalls: ToolCall[] = [];
  let usage: TokenUsage | undefined;
  let raw: ProviderBlocks | undefined;
  let finishReason: FinishReason | undefined;
  const generation = new GenerationTiming();
  try {
    for await (const event of env.scope.get('model').stream(request, signal)) {
      if (signal.aborted) break;
      if (event.type === 'usage') usage = toUsage(event);
      else if (event.type === 'finish') finishReason = event.reason;
      else if (event.type === 'reasoning.delta') {
        generation.markOutput();
        reasoning += event.text;
        env.onReasoning(env.turnId, event.text);
      } else if (event.type === 'text.delta') {
        generation.markOutput();
        text += event.text;
        env.onDelta(env.turnId, event.text);
      } else if (event.type === 'message.raw') {
        raw = { provider: event.provider, content: event.content };
      } else if (event.type === 'tool.call') {
        toolCalls.push({ id: event.id === '' ? newCallId() : asCallId(event.id), name: event.name, args: event.args });
      }
    }
  } catch (cause) {
    if (signal.aborted) return { kind: 'interrupted', text, reasoning };
    return { kind: 'failed', error: errorText(cause), text, cause };
  } finally {
    // Tokens are billed even when the step is interrupted or fails, so record what the provider reported.
    if (usage !== undefined) {
      await env.append({ type: 'model/usage', turnId: env.turnId, step, usage, timing: generation.toTiming() });
    }
  }
  if (signal.aborted) return { kind: 'interrupted', text, reasoning };
  return { kind: 'done', text, reasoning, toolCalls, raw, finishReason };
};

/** Reads the optional compactor without throwing when its contract is wrong. */
const getCompactor = (env: ModelCallEnv): ContextCompactor | undefined => compactorFor(env.scope, env.pluginEvents);

/**
 * One salvage attempt through the optional contextCompactor service. The
 * compactor appends its own event; this binds appendEvent to its declared
 * owner. Returns false when no usable compactor exists or it changed nothing.
 */
const trySalvage = async (env: ModelCallEnv, estimate: number, signal: AbortSignal): Promise<boolean> => {
  const compactor = getCompactor(env);
  if (compactor === undefined || env.pluginEvents === undefined) return false;
  try {
    return await compactor.salvage({
      sessionId: env.log.sessionId,
      estimate,
      limit: readContextLimit(env.maxContextTokens),
      events: env.events(),
      signal,
      report: (progress) => env.onCompactProgress?.(progress),
      appendEvent: (name, payload) =>
        appendPluginEvent(env.log, env.scope, env.pluginEvents as PluginEventRegistry, compactor.owner, name, payload),
    });
  } catch (cause) {
    // A broken compactor must not mask the original over-limit failure; report and fall through.
    env.onCompactProgress?.({ phase: 'failed', text: cause instanceof Error ? cause.message : String(cause) });
    return false;
  }
};

/** A terminal reply with neither answer text nor tool calls is a degenerate stop (often a long-context truncation). */
const isEmptyTerminal = (message: AssistantMessage): boolean =>
  message.text.trim() === '' && message.toolCalls.length === 0;

interface RecoveryDeps {
  state: SalvageState;
  compactor: ContextCompactor | undefined;
  /** Best available token pressure for this request (estimate or observed usage). */
  pressure: number;
}

/**
 * Runs one step and recovers from a degenerate empty terminal reply exactly
 * once. An empty reply (reasoning fragment only, no text or tool call) is the
 * long-context failure mode the manual /compact fixes, so the recovery runs the
 * same salvage unless one was just attempted; when salvage is unavailable or changes nothing it
 * retries the identical request once for a transient provider stop. A second
 * empty reply is a failure so the turn never ends silently with only reasoning.
 */
const streamWithRecovery = async (
  env: ModelCallEnv,
  request: ModelRequest,
  step: number,
  signal: AbortSignal,
  deps: RecoveryDeps,
): Promise<StepOutcome> => {
  const limit = readContextLimit(env.maxContextTokens);
  const outcome = await streamStep(env, request, step, signal);
  if (outcome.kind !== 'message' || !isEmptyTerminal(outcome.message)) return outcome;

  const { state, compactor, pressure } = deps;
  if (state.settledAt === undefined && compactor !== undefined) {
    state.settledAt = estimateTokens(request);
    state.settledLimit = limit;
    // The empty reply's own usage now records the real prompt size, so prefer it for the keep-pressure choice.
    const salvagePressure = Math.max(pressure, latestObservedInput(env.events(), compactor.owner) ?? 0);
    const salvaged = await trySalvage(env, salvagePressure, signal);
    if (salvaged) {
      const rebuilt = await buildRequest(env);
      state.settledAt = estimateTokens(rebuilt);
      state.settledLimit = limit;
      if (state.settledAt <= limit) {
        const retry = await streamStep(env, rebuilt, step, signal);
        if (retry.kind === 'message' && isEmptyTerminal(retry.message)) return failEmptyStep(env, step, retry.message);
        return retry;
      }
      return failStep(env, env.turnId, step, state.settledAt);
    }
  }

  const retry = await streamStep(env, request, step, signal);
  if (retry.kind === 'message' && isEmptyTerminal(retry.message)) return failEmptyStep(env, step, retry.message);
  return retry;
};

/**
 * Sends one model request and logs what the step produced: usage, then the
 * message, the partial message of an interrupted stream, or the failed attempt.
 */
export const runModelStep = async (env: ModelCallEnv, step: number, signal: AbortSignal): Promise<StepOutcome> => {
  const limit = readContextLimit(env.maxContextTokens);
  const { turnId } = env;
  const request = await buildRequest(env);
  const estimate = estimateTokens(request);
  const compactor = getCompactor(env);
  const state = env.salvageState ?? {};
  const { pressure, overLimit, salvageDue } = measurePressure(env, estimate, compactor, state);
  if (salvageDue) {
    state.settledAt = estimate;
    state.settledLimit = limit;
    const salvaged = await trySalvage(env, pressure, signal);
    if (salvaged) {
      const rebuilt = await buildRequest(env);
      const rebuiltEstimate = estimateTokens(rebuilt);
      // The cap may have been raised or cleared while the summary streamed: judge the rebuilt request by the limit in effect now.
      const limitNow = readContextLimit(env.maxContextTokens);
      state.settledAt = rebuiltEstimate;
      state.settledLimit = limitNow;
      if (rebuiltEstimate > limitNow) return failStep(env, turnId, step, rebuiltEstimate);
      return streamWithRecovery(env, rebuilt, step, signal, { state, compactor, pressure });
    }
    if (overLimit) {
      // A concurrent /compact (serialized by the compaction lock) may have
      // already applied a checkpoint while this salvage waited or declined.
      const rebuilt = await buildRequest(env);
      const rebuiltEstimate = estimateTokens(rebuilt);
      if (rebuiltEstimate <= readContextLimit(env.maxContextTokens)) {
        return streamWithRecovery(env, rebuilt, step, signal, { state, compactor, pressure });
      }
      return failStep(env, turnId, step, rebuiltEstimate);
    }
  } else if (overLimit) {
    return failStep(env, turnId, step, estimate);
  }
  return streamWithRecovery(env, request, step, signal, { state, compactor, pressure });
};

const failStep = async (env: ModelCallEnv, turnId: TurnId, step: number, estimate: number): Promise<StepOutcome> => {
  const limit = readContextLimit(env.maxContextTokens);
  const error = `request is about ${estimate} tokens, above the ${limit} token limit${env.autoCompactCap?.() === undefined ? '' : ' set by /autocompact; raise it with /autocompact <limit> or clear it with /autocompact off'}`;
  await env.append({ type: 'model/attempt', turnId, step, error, partialText: '' });
  return { kind: 'failed', error };
};

const failEmptyStep = async (env: ModelCallEnv, step: number, message: AssistantMessage): Promise<StepOutcome> => {
  const stopped = message.finishReason === undefined ? '' : ` (finish_reason: ${message.finishReason})`;
  const error = `model returned no answer or tool call, only reasoning${stopped}; the context may be too large — run /compact and retry`;
  await env.append({ type: 'model/attempt', turnId: env.turnId, step, error, partialText: '' });
  return { kind: 'failed', error };
};

const streamStep = async (env: ModelCallEnv, request: ModelRequest, step: number, signal: AbortSignal): Promise<StepOutcome> => {
  const { turnId } = env;
  const result: Streamed = await streamWithRetry(env, step, signal, () => stream(env, request, step, signal));
  if (result.kind === 'interrupted') {
    // Text the user already saw stays model-visible; incomplete tool calls are dropped.
    if (result.text !== '' || result.reasoning !== '') {
      const message = withReasoning({ text: result.text, toolCalls: [] }, result.reasoning);
      await env.append({ type: 'model/message', turnId, step, message, partial: true });
    }
    return { kind: 'interrupted' };
  }
  if (result.kind === 'failed') {
    await env.append({ type: 'model/attempt', turnId, step, error: result.error, partialText: result.text });
    return { kind: 'failed', error: result.error };
  }
  const message: AssistantMessage = withRaw(withReasoning({ text: result.text, toolCalls: result.toolCalls }, result.reasoning), result.raw);
  if (result.finishReason !== undefined) message.finishReason = result.finishReason;
  await env.append({ type: 'model/message', turnId, step, message, partial: false });
  return { kind: 'message', message };
};
