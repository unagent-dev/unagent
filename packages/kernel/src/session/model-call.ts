import {
  CONTEXT_COMPACTOR_CONTRACTS,
  HarnessError,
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
import { newCallId } from '../ids.ts';
import { requireContext, resolveRequestMessages } from './context.ts';
import { renderStructuredOutputNote } from './structured-output.ts';
import { workflowNoteFor } from '../scripts/workflow.ts';
import { isCodeDirectTool, renderCodeModeNote } from '../scripts/code-mode.ts';
import { routeTask } from '../scripts/route.ts';

export interface ModelCallEnv {
  scope: Scope;
  cwd: string;
  maxContextTokens: number;
  turnId: TurnId;
  events: () => readonly SessionEvent[];
  append: (draft: SessionEventDraft) => Promise<unknown>;
  /** The session log, used to bind salvage event writes. */
  log: EventLog;
  /** Plugin event registry, needed to bind salvage writes to the compactor's owner. */
  pluginEvents?: PluginEventRegistry;
  /** Ephemeral compaction progress, surfaced to clients without entering the log. */
  onCompactProgress?: (progress: CompactProgress) => void;
  /** Per-turn guard so automatic salvage runs at most once even across many steps. */
  salvageState?: { attempted: boolean };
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

/** Copies only the usage fields, so provider-specific extras never reach the log. */
const toUsage = (event: TokenUsage): TokenUsage => ({
  input: event.input,
  output: event.output,
  ...(event.cached === undefined ? {} : { cached: event.cached }),
  ...(event.reasoning === undefined ? {} : { reasoning: event.reasoning }),
});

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
  const session = env.pluginSettings === undefined ? undefined : { settings: env.pluginSettings() };
  const parts = await Promise.all(builders.map((build) => build({ cwd: env.cwd, ...(session === undefined ? {} : { session }) }).catch(() => null)));
  return [system, ...parts.filter((part): part is string => typeof part === 'string' && part !== '')].filter((part) => part !== '').join('\n\n');
};

/** Resolves sticky `code`, `native`, or per-turn `auto` task-shape routing. */
const resolveCodePresentation = (env: ModelCallEnv): boolean => {
  const setting = env.presentation?.() ?? 'native';
  if (setting === 'code') return true;
  if (setting === 'native') return false;
  const latestInput = [...env.events()].reverse().find((event) => event.type === 'input/accepted');
  return routeTask(latestInput?.type === 'input/accepted' ? latestInput.text : '').presentation === 'code';
};

/** Model-visible input comes only from the log ("model-visible means logged"), the prompt and the registered tools. */
const buildRequest = async (env: ModelCallEnv): Promise<ModelRequest> => {
  const configured = env.scope.tryGet('prompt');
  const prompt = configured === undefined ? undefined : requireContract('prompt', configured, PROMPT_CONTRACTS, ['build'], '');
  const allToolDefinitions = env.scope.get('tools').list();
  const codePresentation = resolveCodePresentation(env);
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
  | { kind: 'failed'; error: string; text: string };

const stream = async (env: ModelCallEnv, request: ModelRequest, step: number, signal: AbortSignal): Promise<Streamed> => {
  let text = '';
  let reasoning = '';
  const toolCalls: ToolCall[] = [];
  let usage: TokenUsage | undefined;
  let raw: ProviderBlocks | undefined;
  let finishReason: FinishReason | undefined;
  try {
    for await (const event of env.scope.get('model').stream(request, signal)) {
      if (signal.aborted) break;
      if (event.type === 'usage') usage = toUsage(event);
      else if (event.type === 'finish') finishReason = event.reason;
      else if (event.type === 'reasoning.delta') {
        reasoning += event.text;
        env.onReasoning(env.turnId, event.text);
      } else if (event.type === 'text.delta') {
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
    return { kind: 'failed', error: errorText(cause), text };
  } finally {
    // Tokens are billed even when the step is interrupted or fails, so record what the provider reported.
    if (usage !== undefined) await env.append({ type: 'model/usage', turnId: env.turnId, step, usage });
  }
  if (signal.aborted) return { kind: 'interrupted', text, reasoning };
  return { kind: 'done', text, reasoning, toolCalls, raw, finishReason };
};

/** Reads the optional compactor without throwing when its contract is wrong. */
const getCompactor = (env: ModelCallEnv): ContextCompactor | undefined => {
  const service = env.scope.tryGet('contextCompactor');
  if (service === undefined || env.pluginEvents === undefined) return undefined;
  // Only `salvage` is a method; `owner` is a string checked separately below.
  const compactor = requireContract('contextCompactor', service, CONTEXT_COMPACTOR_CONTRACTS, ['salvage'], '') as ContextCompactor;
  if (typeof compactor.owner !== 'string' || compactor.owner === '') {
    throw new HarnessError('contract_violation', 'contextCompactor must declare its owning plugin name in `owner`');
  }
  return compactor;
};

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
      estimate,
      limit: env.maxContextTokens,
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

/**
 * Last provider-reported prompt size, i.e. the real tokenizer count of the
 * previous request. The char estimate can under-count dense code/CJK contexts
 * by ~10–15%, which would push the ratio trigger past the model's usable
 * window, so the observed count is the authoritative pressure signal.
 */
const latestObservedInput = (events: readonly SessionEvent[]): number | undefined => {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type === 'model/usage' && typeof event.usage.input === 'number' && event.usage.input > 0) {
      return event.usage.input;
    }
  }
  return undefined;
};

/** A terminal reply with neither answer text nor tool calls is a degenerate stop (often a long-context truncation). */
const isEmptyTerminal = (message: AssistantMessage): boolean =>
  message.text.trim() === '' && message.toolCalls.length === 0;

interface RecoveryDeps {
  state: { attempted: boolean };
  compactor: ContextCompactor | undefined;
  /** Best available token pressure for this request (estimate or observed usage). */
  pressure: number;
}

/**
 * Runs one step and recovers from a degenerate empty terminal reply exactly
 * once. An empty reply (reasoning fragment only, no text or tool call) is the
 * long-context failure mode the manual /compact fixes, so the recovery runs the
 * same salvage once per turn; when salvage is unavailable or changes nothing it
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
  const outcome = await streamStep(env, request, step, signal);
  if (outcome.kind !== 'message' || !isEmptyTerminal(outcome.message)) return outcome;

  const { state, compactor, pressure } = deps;
  if (!state.attempted && compactor !== undefined) {
    state.attempted = true;
    // The empty reply's own usage now records the real prompt size, so prefer it for the keep-pressure choice.
    const salvagePressure = Math.max(pressure, latestObservedInput(env.events()) ?? 0);
    const salvaged = await trySalvage(env, salvagePressure, signal);
    if (salvaged) {
      const rebuilt = await buildRequest(env);
      if (estimateTokens(rebuilt) <= env.maxContextTokens) {
        const retry = await streamStep(env, rebuilt, step, signal);
        if (retry.kind === 'message' && isEmptyTerminal(retry.message)) return failEmptyStep(env, step, retry.message);
        return retry;
      }
      return failStep(env, env.turnId, step, estimateTokens(rebuilt));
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
  const { turnId } = env;
  const request = await buildRequest(env);
  const estimate = estimateTokens(request);
  const observedInput = latestObservedInput(env.events());
  // The char estimate under-counts dense contexts; never trigger later than the real last usage.
  const pressure = Math.max(estimate, observedInput ?? 0);
  const overLimit = estimate > env.maxContextTokens;
  const compactor = getCompactor(env);
  const ratio = compactor?.triggerRatio ?? 1;
  const highWater = ratio > 0 && ratio <= 1 ? env.maxContextTokens * ratio : env.maxContextTokens;
  // Automatic salvage: once per turn, either over the hard limit or past the compactor's high-water mark.
  const state = env.salvageState ?? { attempted: false };
  if (!state.attempted && compactor !== undefined && (overLimit || pressure > highWater)) {
    state.attempted = true;
    const salvaged = await trySalvage(env, pressure, signal);
    if (salvaged) {
      const rebuilt = await buildRequest(env);
      const rebuiltEstimate = estimateTokens(rebuilt);
      if (rebuiltEstimate > env.maxContextTokens) return failStep(env, turnId, step, rebuiltEstimate);
      return streamWithRecovery(env, rebuilt, step, signal, { state, compactor, pressure });
    }
    if (overLimit) return failStep(env, turnId, step, estimate);
  } else if (overLimit) {
    return failStep(env, turnId, step, estimate);
  }
  return streamWithRecovery(env, request, step, signal, { state, compactor, pressure });
};

const failStep = async (env: ModelCallEnv, turnId: TurnId, step: number, estimate: number): Promise<StepOutcome> => {
  const error = `request is about ${estimate} tokens, above the ${env.maxContextTokens} token limit`;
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
  const result = await stream(env, request, step, signal);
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
