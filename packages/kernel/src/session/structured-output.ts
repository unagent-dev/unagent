import type { InputId, JsonSchema, JsonValue, OutputVerdict, SchemaValidator, SessionEvent } from '@unagent/contracts';

export type ExtractionResult =
  | { ok: true; value: JsonValue }
  | { ok: false; reason: string };

const BACKSLASH = 92;
const QUOTE = 34;
const NEWLINE = 10;

const parseJson = (text: string): JsonValue | undefined => {
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return undefined;
  }
};

/** Inner text of fenced code blocks (the fence is built from char codes to keep this file literal-free). */
const fencedCandidates = (text: string): string[] => {
  const fence = String.fromCharCode(96).repeat(3);
  const candidates: string[] = [];
  let from = 0;
  for (;;) {
    const open = text.indexOf(fence, from);
    if (open === -1) break;
    const lineEnd = text.indexOf(String.fromCharCode(NEWLINE), open + fence.length);
    const contentStart = lineEnd === -1 ? open + fence.length : lineEnd + 1;
    const close = text.indexOf(fence, contentStart);
    if (close === -1) break;
    candidates.push(text.slice(contentStart, close).trim());
    from = close + fence.length;
  }
  return candidates;
};

/** Balanced candidates from each structural opening, respecting JSON strings and escapes. */
const balancedCandidates = (text: string): string[] => {
  const candidates: string[] = [];
  for (let start = 0; start < text.length; start += 1) {
    const openCh = text[start];
    if (openCh !== '{' && openCh !== '[') continue;
    const closeCh = openCh === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === undefined) break;
      if (inString) {
        if (ch.charCodeAt(0) === BACKSLASH) {
          i += 1;
          continue;
        }
        if (ch.charCodeAt(0) === QUOTE) inString = false;
        continue;
      }
      if (ch.charCodeAt(0) === QUOTE) {
        inString = true;
        continue;
      }
      if (ch === openCh) depth += 1;
      else if (ch === closeCh) {
        depth -= 1;
        if (depth === 0) {
          candidates.push(text.slice(start, i + 1));
          break;
        }
      }
    }
  }
  return candidates;
};

/** Extracts a JSON value from a terminal model message: raw, fenced, then balanced substring. */
export const extractJsonValue = (raw: string): ExtractionResult => {
  const text = raw.trim();
  if (text === '') return { ok: false, reason: 'empty model output' };
  const direct = parseJson(text);
  if (direct !== undefined) return { ok: true, value: direct };
  for (const candidate of fencedCandidates(text)) {
    const value = parseJson(candidate);
    if (value !== undefined) return { ok: true, value };
  }
  for (const candidate of balancedCandidates(text)) {
    const value = parseJson(candidate);
    if (value !== undefined) return { ok: true, value };
  }
  return { ok: false, reason: 'no JSON value found in model output' };
};

/** Extracts and validates one terminal output against the schema using the AJV service. */
export const evaluateStructuredOutput = (
  schema: JsonSchema,
  text: string,
  validator: SchemaValidator | undefined,
): OutputVerdict => {
  const extracted = extractJsonValue(text);
  if (!extracted.ok) return { ok: false, errors: [extracted.reason] };
  if (validator === undefined) {
    return { ok: false, errors: ['schema validator service is not registered in this profile'] };
  }
  const message = validator.validate(schema, extracted.value);
  if (message === null) return { ok: true, value: extracted.value };
  return { ok: false, errors: [message] };
};

/** Prompt guidance paired with the kernel AJV gate; returns undefined when no schema is active. */
export const renderStructuredOutputNote = (schema: JsonSchema | undefined): string | undefined => {
  if (schema === undefined) return undefined;
  return [
    '# Structured output',
    'Your final answer must be one json value (JSON) that validates against the JSON Schema below.',
    'Return only the json value: no prose, no Markdown fences, no commentary.',
    'JSON Schema:',
    JSON.stringify(schema),
  ].join('\n');
};

/** Turn schema: the first per-input schema wins, else the session host default. */
export const resolveTurnOutputSchema = (
  events: readonly SessionEvent[],
  inputIds: readonly InputId[],
  hostSchema: JsonSchema | undefined,
): JsonSchema | undefined => {
  for (const inputId of inputIds) {
    const event = events.find((entry) => entry.type === 'input/accepted' && entry.inputId === inputId);
    if (event?.type === 'input/accepted' && event.outputSchema !== undefined) return event.outputSchema;
  }
  return hostSchema;
};
