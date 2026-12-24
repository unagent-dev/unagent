import type { CallId, JsonObject, JsonValue } from './ids.ts';
import type { FinishReason } from './model.ts';
import type { ImageMediaType, UserContentBlock } from './attachments.ts';

export interface ToolCall {
  id: CallId;
  name: string;
  args: JsonValue;
}

/**
 * Coerces logged tool-call args into the JSON object that provider wire
 * formats require (`function.arguments` parses to an object for OpenAI-compat;
 * `tool_use.input` is an object for Anthropic).
 *
 * A truncated or malformed model call is logged with its raw argument string
 * (see the openai-compat `parseArguments` passthrough) so schema validation can
 * report the failure. Replaying that string unchanged breaks the next request:
 * `JSON.stringify(stringArgs)` double-encodes it and the endpoint then parses a
 * JSON string instead of an object, returning HTTP 400 "tool calls require a
 * name and object arguments". An unrecoverable value becomes `{}`; the paired
 * tool-result error still tells the model to re-issue the call.
 */
export const toolArgsAsObject = (args: JsonValue | undefined): JsonObject => {
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) return args;
  if (typeof args === 'string') {
    try {
      const parsed: unknown = JSON.parse(args);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as JsonObject;
    } catch {
      // Truncated or otherwise invalid JSON: fall through to an empty object.
    }
  }
  return {};
};

/** Wire form of {@link toolArgsAsObject} for OpenAI-style `function.arguments`. */
export const toolArgumentsJson = (args: JsonValue | undefined): string => JSON.stringify(toolArgsAsObject(args));

/**
 * A provider's own record of an assistant message, e.g. Claude content blocks
 * with signed thinking. Logged with the message and sent back unchanged to the
 * same provider; other providers ignore it.
 */
export interface ProviderBlocks {
  provider: string;
  content: JsonValue;
}

export interface AssistantMessage {
  text: string;
  toolCalls: ToolCall[];
  /**
   * Thinking text the provider streamed separately (DeepSeek `reasoning_content`).
   * Logged and sent back on later requests, because some providers reject a
   * tool-calling conversation whose earlier reasoning is missing.
   */
  reasoning?: string;
  raw?: ProviderBlocks;
  /**
   * The provider's stop reason for the completion, when the stream reported
   * one. Persisted for diagnosis (e.g. `length` cuts a reasoning-only reply);
   * it is not sent back on later requests.
   */
  finishReason?: FinishReason;
}

/**
 * User-facing narration for a message. Visible assistant text always wins;
 * tool-call-only messages commonly leave `text` empty and put the model's
 * short explanation in `reasoning`, which clients use as the fallback line.
 */
export const assistantNarration = (message: Pick<AssistantMessage, 'text' | 'reasoning'>): string =>
  message.text.trim() === '' ? (message.reasoning ?? '') : message.text;

/**
 * Metadata + blob locator for an image returned by a tool (e.g. image-aware
 * `read_file`). Only this JSON-safe ref is persisted in the `tool/result`
 * event; the bytes live in the session blob store and are inlined as base64
 * only on the provider request.
 */
interface StoredToolImage {
  kind: 'image';
  mediaType: ImageMediaType;
  locator: string;
  sha256: string;
  size: number;
}

/** Only the display ref is projected into model history; an original is archival metadata. */
export interface ToolImageRef extends StoredToolImage {
  original?: StoredToolImage;
}

/**
 * Content block of a `tool` message. The image block carries a locator in
 * history; `data` (base64) is present only on the resolved provider request.
 */
export type ToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: ImageMediaType; locator: string; sha256: string; data?: string };

/** Provider-neutral model history, always derived from the session log. */
export type ChatMessage =
  | { role: 'user'; content: string | readonly UserContentBlock[] }
  /** Automated runtime data. Providers encode it as a system reminder or an API-compatible user reminder. */
  | { role: 'system'; content: string; origin?: 'notification' | 'runtime' }
  | { role: 'assistant'; content: string; toolCalls: ToolCall[]; reasoning?: string; raw?: ProviderBlocks }
  | { role: 'tool'; callId: CallId; content: string | readonly ToolContentBlock[] };

/** Flattens tool content to plain text for compaction/previews; images degrade to markers. */
export const toolContentToText = (content: string | readonly ToolContentBlock[]): string =>
  typeof content === 'string'
    ? content
    : content.map((block) => (block.type === 'text' ? block.text : `[image ${block.mediaType}]`)).join('\n');

export type ToolErrorCode = 'unknown_tool' | 'unknown_task' | 'invalid_input' | 'denied' | 'failed' | 'timeout' | 'interrupted';

/** A result too large for the log: `output` keeps its start and end, the blob the whole text. */
export interface ToolOutputSpill {
  locator: string;
  totalChars: number;
  /** Characters of the text at the start and at the end of `output`. Absent in older logs, which kept only the start. */
  headChars?: number;
  tailChars?: number;
}

export type ToolResult =
  | {
      status: 'ok';
      output: JsonValue;
      truncated?: ToolOutputSpill;
      /** Images produced by the tool; persisted as metadata refs, never bytes. */
      images?: readonly ToolImageRef[];
    }
  | { status: 'error'; code: ToolErrorCode; message: string };

/** Where the accepted structured value came from in a structured-output turn. */
export type StructuredOutputSource = 'final-text' | 'tool';

/** Metadata for a turn that had an outputSchema active. */
export interface StructuredOutputMeta {
  /** Terminal outputs evaluated, including the accepted one. */
  attempts: number;
  /** Repair rounds fed back before acceptance (attempts - 1 on success). */
  repaired: number;
  source: StructuredOutputSource;
}

/** Stable failure codes for structured-output enforcement. */
export type TurnFailureCode = 'output_schema_retries_exhausted' | 'output_schema_unavailable';

export type TurnOutcome =
  | {
      status: 'completed';
      /** Parsed and schema-validated value; absent when no outputSchema was active. */
      output?: JsonValue;
      structured?: StructuredOutputMeta;
    }
  | { status: 'interrupted'; reason: 'user' | 'crash' }
  | {
      status: 'failed';
      error: string;
      code?: TurnFailureCode;
      /** Human-readable validation errors from the final rejected attempt. */
      validationErrors?: string[];
    };
