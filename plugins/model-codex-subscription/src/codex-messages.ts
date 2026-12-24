import type { ChatMessage, ModelRequest, ToolContentBlock, ToolSpec } from '@unagent/contracts';

export interface CodexBuildOptions {
  model: string;
  reasoningEffort?: string | null;
}

interface ResponsesInputItem {
  type: string;
  [key: string]: unknown;
}

const toolOutput = (content: string | readonly ToolContentBlock[]): string | unknown[] => {
  if (typeof content === 'string') return content;
  if (content.every((block) => block.type === 'text')) return content.map((block) => block.text).join('\n');
  return content.map((block) => {
    if (block.type === 'text') return { type: 'input_text', text: block.text };
    if (typeof block.data !== 'string' || block.data === '') {
      throw new Error('model-codex-subscription: image block has no resolved base64 data');
    }
    return { type: 'input_image', image_url: `data:${block.mediaType};base64,${block.data}` };
  });
};

const userContent = (content: string | readonly unknown[]): unknown[] => {
  if (typeof content === 'string') return [{ type: 'input_text', text: content }];
  const parts: unknown[] = [];
  for (const block of content as Array<Record<string, unknown>>) {
    if (block.type === 'text') parts.push({ type: 'input_text', text: String(block.text ?? '') });
    else if (block.type === 'image' && typeof block.data === 'string') {
      parts.push({ type: 'input_image', image_url: 'data:' + String(block.mediaType ?? 'image/png') + ';base64,' + block.data });
    }
  }
  return parts;
};

const convertMessage = (message: ChatMessage): ResponsesInputItem[] => {
  if (message.role === 'system') {
    return [{ type: 'message', role: 'system', content: [{ type: 'input_text', text: message.content }] }];
  }
  if (message.role === 'user') {
    return [{ type: 'message', role: 'user', content: userContent(message.content) }];
  }
  if (message.role === 'tool') {
    return [{ type: 'function_call_output', call_id: message.callId, output: toolOutput(message.content) }];
  }
  const items: ResponsesInputItem[] = [];
  if (message.content.trim() !== '') {
    items.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: message.content }] });
  }
  for (const call of message.toolCalls) {
    items.push({
      type: 'function_call',
      call_id: call.id,
      name: call.name,
      arguments: typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {}),
    });
  }
  return items;
};

const convertTools = (tools: readonly ToolSpec[]): unknown[] =>
  tools.map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.input }));

/** Build the Codex Responses request body (streaming + stateless store). */
export const buildCodexBody = (request: ModelRequest, options: CodexBuildOptions): Record<string, unknown> => {
  const input: ResponsesInputItem[] = request.messages.flatMap(convertMessage);
  const cacheKey = request.sessionId?.trim();
  const body: Record<string, unknown> = {
    model: options.model,
    stream: true,
    store: false,
    input,
  };
  // Codex's ChatGPT backend derives cache affinity from this key and the
  // session-id header. Keep it stable for every request in an unAgent session;
  // store=false still allows provider-side prefix caching.
  if (cacheKey !== undefined && cacheKey !== '') body.prompt_cache_key = cacheKey;
  if (request.system.trim() !== '') body.instructions = request.system;
  if (request.tools.length > 0) {
    body.tools = convertTools(request.tools);
    body.tool_choice = 'auto';
  }
  const effort = request.reasoningEffort ?? options.reasoningEffort ?? null;
  // The subscription backend otherwise keeps reasoning encrypted and sends an
  // empty summary array. "auto" asks for a streamed, user-visible summary.
  const reasoning: Record<string, string> = { summary: 'auto' };
  if (typeof effort === 'string' && effort !== '') reasoning.effort = effort;
  body.reasoning = reasoning;
  return body;
};
