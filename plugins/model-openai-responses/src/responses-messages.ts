import { toolArgumentsJson, type ChatMessage, type ModelRequest, type ToolContentBlock, type ToolSpec, type UserContentBlock } from '@unagent/contracts';
import { ENCRYPTED_CONTENT_INCLUDE, readReasoningItems } from './reasoning.ts';

interface ResponsesItem {
  type: string;
  [key: string]: unknown;
}

const userContent = (content: string | readonly UserContentBlock[]): unknown[] => {
  if (typeof content === 'string') return [{ type: 'input_text', text: content }];
  return content.map((block): Record<string, unknown> => {
    if (block.type === 'text') return { type: 'input_text', text: block.text };
    if (typeof block.data !== 'string' || block.data === '') {
      throw new Error('model-openai-responses: image block has no resolved base64 data');
    }
    return { type: 'input_image', image_url: `data:${block.mediaType};base64,${block.data}` };
  });
};

const toolOutput = (content: string | readonly ToolContentBlock[]): string | unknown[] => {
  if (typeof content === 'string') return content;
  if (content.every((block) => block.type === 'text')) return content.map((block) => block.text).join('\n');
  return userContent(content);
};

interface AssistantConversionOptions {
  model: string;
  replayReasoningRaw: boolean;
}

const convertMessage = (message: ChatMessage, options: AssistantConversionOptions): ResponsesItem[] => {
  if (message.role === 'system') {
    return [{ type: 'message', role: 'system', content: [{ type: 'input_text', text: message.content }] }];
  }
  if (message.role === 'user') {
    return [{ type: 'message', role: 'user', content: userContent(message.content) }];
  }
  if (message.role === 'tool') {
    return [{ type: 'function_call_output', call_id: message.callId, output: toolOutput(message.content) }];
  }
  const items: ResponsesItem[] = [];
  // Encrypted reasoning items must lead the assistant turn and precede the
  // function_call items; the API validates the signed chain around tool calls.
  // Gate by provider/model inside readReasoningItems; mismatched raw is dropped.
  if (options.replayReasoningRaw) {
    items.push(...readReasoningItems(message.raw, options.model) as ResponsesItem[]);
  }
  if (message.content.trim() !== '') {
    items.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: message.content }] });
  }
  for (const call of message.toolCalls) {
    items.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: toolArgumentsJson(call.args) });
  }
  return items;
};

const convertTools = (tools: readonly ToolSpec[]): unknown[] =>
  tools.map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.input }));

export interface ResponsesBodyOptions {
  model: string;
  reasoningEffort?: string | null;
  reasoningSummary?: 'auto' | 'concise' | 'detailed' | null;
  /** Send `include: ["reasoning.encrypted_content"]`; latched off after a 400. */
  includeEncryptedContent?: boolean;
  /** Echo stored reasoning raw items on later turns; latched off after a 400. */
  replayReasoningRaw?: boolean;
}

/** Build a stateless Responses request. unAgent owns history, so store=false. */
export const buildResponsesBody = (request: ModelRequest, options: ResponsesBodyOptions): Record<string, unknown> => {
  const effort = request.reasoningEffort ?? options.reasoningEffort ?? null;
  const reasoning: Record<string, unknown> = {};
  if (effort !== null && effort !== '') reasoning.effort = effort;
  if (options.reasoningSummary !== null && options.reasoningSummary !== undefined) reasoning.summary = options.reasoningSummary;

  const body: Record<string, unknown> = {
    model: options.model,
    stream: true,
    store: false,
    input: request.messages.flatMap((message) => convertMessage(message, {
      model: options.model,
      replayReasoningRaw: options.replayReasoningRaw !== false,
    })),
  };
  if (options.includeEncryptedContent !== false) body.include = [ENCRYPTED_CONTENT_INCLUDE];
  if (request.system.trim() !== '') body.instructions = request.system;
  if (request.tools.length > 0) {
    body.tools = convertTools(request.tools);
    body.tool_choice = 'auto';
  }
  if (Object.keys(reasoning).length > 0) body.reasoning = reasoning;
  return body;
};
