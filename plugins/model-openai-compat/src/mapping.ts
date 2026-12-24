import { HarnessError, toolArgumentsJson, type ChatMessage, type FinishReason, type JsonValue, type ModelRequest, type ToolContentBlock, type UserContentBlock } from '@unagent/contracts';
import { renderResponseFormat, type StructuredOutputMode } from './structured-output.ts';

/** Provider tag on raw blocks this plugin logs: DeepSeek's server tool steps of one reply. */
export const DEEPSEEK_SERVER_TOOLS = 'deepseek-server-tools';
/** The kernel-facing name of DeepSeek's server web tools (deepseek_web_search plus deepseek_read_url). */
export const WEB_SEARCH = 'web_search';

type WireTextPart = { type: 'text'; text: string };
type WireImagePart = { type: 'image_url'; image_url: { url: string } };
type WireContentPart = WireTextPart | WireImagePart;

type WireMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | WireContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: WireToolCall[]; reasoning_content?: string; server_tool_calls?: JsonValue }
  | { role: 'tool'; tool_call_id: string; content: string | WireContentPart[] };

interface WireToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

const mapBlockContent = (content: string | readonly UserContentBlock[] | readonly ToolContentBlock[]): string | WireContentPart[] => {
  if (typeof content === 'string') return content;
  return content.map((block): WireContentPart => {
    if (block.type === 'text') return { type: 'text', text: block.text };
    if (typeof block.data !== 'string' || block.data === '') {
      throw new HarnessError('contract_violation', `image block ${block.locator} has no resolved base64 data`);
    }
    return { type: 'image_url', image_url: { url: `data:${block.mediaType};base64,${block.data}` } };
  });
};

const toWire = (message: ChatMessage): WireMessage => {
  if (message.role === 'system') return { role: 'system', content: message.content };
  if (message.role === 'user') return { role: 'user', content: mapBlockContent(message.content) };
  if (message.role === 'tool') return { role: 'tool', tool_call_id: message.callId, content: mapBlockContent(message.content) };
  const toolCalls = message.toolCalls.map((call): WireToolCall => ({
    id: call.id,
    type: 'function',
    // Never JSON.stringify a raw argument string: that double-encodes it and
    // endpoints reject the replayed call because arguments parse to a string,
    // not an object. Malformed/truncated args normalize to '{}'; the paired
    // invalid_input tool result makes the model re-issue the call.
    function: { name: call.name, arguments: toolArgumentsJson(call.args) },
  }));
  // DeepSeek requires earlier reasoning to be sent back whenever the request carries tools.
  const reasoning = message.reasoning === undefined ? {} : { reasoning_content: message.reasoning };
  // DeepSeek restores pages read with deepseek_read_url from the steps sent back unchanged (each call's kind and signature).
  const server = message.raw?.provider === DEEPSEEK_SERVER_TOOLS ? { server_tool_calls: message.raw.content } : {};
  return toolCalls.length === 0
    ? { role: 'assistant', content: message.content, ...reasoning, ...server }
    : { role: 'assistant', content: message.content === '' ? null : message.content, tool_calls: toolCalls, ...reasoning, ...server };
};

/** Provider-specific request fields; only sent when configured, so other endpoints never see them. */
export interface ThinkingOptions {
  thinking: 'enabled' | 'disabled' | null;
  reasoningEffort: string | null;
}

const functionTools = (request: ModelRequest): object[] =>
  request.tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.input } }));

/** DeepSeek's server web tools, declared only when the kernel lists web_search for this request. */
const serverTools = (request: ModelRequest, webSearch: boolean): object[] =>
  webSearch && request.serverTools?.includes(WEB_SEARCH) === true ? [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }] : [];

export const buildBody = (
  request: ModelRequest, model: string, includeUsage: boolean, options: ThinkingOptions = { thinking: null, reasoningEffort: null }, webSearch = false,
  structuredMode?: StructuredOutputMode,
): Record<string, unknown> => {
  const tools = [...functionTools(request), ...serverTools(request, webSearch)];
  const responseFormat = renderResponseFormat(request.outputSchema, structuredMode);
  return {
  model,
  stream: true,
  ...(options.thinking === null ? {} : { thinking: { type: options.thinking } }),
  ...(options.reasoningEffort === null ? {} : { reasoning_effort: options.reasoningEffort }),
  ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
  messages: [...(request.system === '' ? [] : [{ role: 'system', content: request.system }]), ...request.messages.map(toWire)],
  ...(tools.length === 0 ? {} : { tools }),
  ...(responseFormat === undefined ? {} : { response_format: responseFormat }),
  };
};

export const mapFinish = (reason: string | null | undefined): FinishReason | undefined => {
  switch (reason) {
    case 'stop': return 'stop';
    case 'tool_calls':
    case 'function_call': return 'tool_use';
    case 'length': return 'length';
    case 'content_filter': return 'filtered';
    default: return undefined;
  }
};

/** Tool arguments arrive as a JSON string; invalid JSON is passed through so schema validation reports it. */
export const parseArguments = (raw: string): JsonValue => {
  if (raw.trim() === '') return {};
  try {
    return JSON.parse(raw) as JsonValue;
  } catch {
    return raw;
  }
};
