import type { JsonSchema, JsonValue, SessionId } from './ids.ts';
import type { ChatMessage } from './messages.ts';

export interface ToolSpec {
  name: string;
  description: string;
  input: JsonSchema;
}

export interface ModelRequest {
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  /**
   * Stable identity of the owning session across turns and resume. Providers
   * that support session-affine prompt caching may use it as the cache key and
   * routing header; absent for synthetic requests that have no session.
   */
  sessionId?: SessionId;
  /**
   * Provider-run tools (`ModelProvider.serverTools`) the kernel allows for this request:
   * not denied for the session and not shadowed by a client tool of the same name.
   * Absent means none.
   */
  serverTools?: string[];
  /**
   * The session's thinking-effort override for this request. A string wins;
   * absent/null leave the provider's configured/default effort in charge.
   * Providers map it to their own field (`reasoning_effort`,
   * `output_config.effort`, …); valid values can differ per model and come
   * from `ModelInfo.effortLevels`.
   */
  reasoningEffort?: string | null;
  /**
   * JSON Schema this turn's final output must satisfy. Providers may map it to
   * a native structured-output field as an optimization; the kernel always
   * validates the result with the AJV service before settling.
   */
  outputSchema?: JsonSchema;
}

export type FinishReason = 'stop' | 'tool_use' | 'length' | 'filtered';

export interface TokenUsage {
  /** Prompt tokens, including cached ones. */
  input: number;
  output: number;
  /** Prompt tokens served from the provider's cache; absent when the provider does not report it. */
  cached?: number;
  /** Output tokens spent on reasoning; absent when not reported. */
  reasoning?: number;
}

/**
 * Kernel-measured timing for one provider request. This is deliberately not
 * part of {@link TokenUsage}: usage comes from the provider, while the window
 * below is observed while consuming the stream.
 */
export interface ModelUsageTiming {
  /**
   * Generation window in milliseconds: from the first output content delta
   * (text or reasoning) to the stream end. Excludes time-to-first-token and
   * prompt prefill. A request with no content delta (e.g. a tool-only step)
   * falls back to the full request wall time so its output stays paired with a
   * measured window; zero only when the clock observed no elapsed time.
   */
  generationMs: number;
}

export type ModelEvent =
  | { type: 'text.delta'; text: string }
  | { type: 'reasoning.delta'; text: string }
  | { type: 'tool.call'; id: string; name: string; args: JsonValue }
  /** The provider's own record of the whole message; sent at most once, before `finish`. */
  | { type: 'message.raw'; provider: string; content: JsonValue }
  | ({ type: 'usage' } & TokenUsage)
  | { type: 'finish'; reason: FinishReason };

/** Stateless translator: every request is rebuilt from the session log. */
export interface ModelProvider {
  readonly id: string;
  /** Short name for status displays, e.g. the model name; falls back to `id`. */
  readonly displayName?: string;
  /** Thinking setting for status displays, e.g. "high", "off"; absent when the provider default applies. */
  readonly reasoning?: string;
  /**
   * Tools the provider runs itself during a request, e.g. `web_search`. They bypass the
   * kernel's tool pipeline (no tool/requested, gates or approval), so the kernel offers
   * one only when the request lists it and the user has not denied that name.
   */
  readonly serverTools?: readonly string[];
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent>;
}
