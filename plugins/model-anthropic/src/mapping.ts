import type Anthropic from '@anthropic-ai/sdk';
import { HarnessError, toolArgsAsObject, type ChatMessage, type JsonValue, type ToolSpec } from '@unagent/contracts';

type MessageParam = Anthropic.Beta.BetaMessageParam;
type BlockParam = Anthropic.Beta.BetaContentBlockParam;
type ToolResultBlockParam = Anthropic.Beta.BetaToolResultBlockParam;

export const PROVIDER = 'anthropic';

/**
 * After a mid-output fallback, blocks of the declined attempt that come before
 * the last `fallback` block are not echoed, except text; the fallback block
 * itself stays where it was (the API validates thinking around it).
 */
export const echoContent = (content: readonly BlockParam[]): BlockParam[] => {
  const last = content.map((block) => block.type).lastIndexOf('fallback');
  if (last < 0) return [...content];
  const dropped = new Set(['thinking', 'redacted_thinking', 'tool_use', 'server_tool_use']);
  return content.filter((block, index) => index >= last || !dropped.has(block.type));
};

/** An assistant message from another provider (or before raw blocks were logged): text and tool calls only. */
const plainAssistant = (message: Extract<ChatMessage, { role: 'assistant' }>): BlockParam[] => [
  ...(message.content === '' ? [] : [{ type: 'text' as const, text: message.content }]),
  ...message.toolCalls.map((call) => ({ type: 'tool_use' as const, id: call.id, name: call.name, input: toolArgsAsObject(call.args) })),
];

const assistantBlocks = (message: Extract<ChatMessage, { role: 'assistant' }>): BlockParam[] => {
  // Claude's own blocks go back unchanged, signed thinking included; the API needs them during tool use.
  if (message.raw?.provider === PROVIDER && Array.isArray(message.raw.content)) return echoContent(message.raw.content as unknown as BlockParam[]);
  return plainAssistant(message);
};

/**
 * Provider-neutral history to Messages API turns. Tool results of one model
 * message go back in a single user message, in order.
 */
export const toMessages = (history: readonly ChatMessage[]): MessageParam[] => {
  const out: MessageParam[] = [];
  for (const message of history) {
    if (message.role === 'tool') {
      // String results stay strings; block results carry text plus image blocks.
      const content: ToolResultBlockParam['content'] = typeof message.content === 'string'
        ? message.content
        : message.content.map((block) => {
            if (block.type === 'text') return { type: 'text' as const, text: block.text };
            if (typeof block.data !== 'string' || block.data === '') {
              throw new HarnessError('contract_violation', `image block ${block.locator} has no resolved base64 data`);
            }
            return { type: 'image' as const, source: { type: 'base64' as const, media_type: block.mediaType, data: block.data } };
          });
      const result: ToolResultBlockParam = { type: 'tool_result', tool_use_id: message.callId, content };
      const last = out.at(-1);
      if (last?.role === 'user' && Array.isArray(last.content) && last.content.every((block) => block.type === 'tool_result')) last.content.push(result);
      else out.push({ role: 'user', content: [result] });
    } else if (message.role === 'system') {
      // Anthropic's system field is top-level and cannot preserve a mid-turn
      // position; Claude Code's own reminder convention is a user-role block.
      out.push({ role: 'user', content: message.content });
    } else if (message.role === 'user') {
      if (typeof message.content === 'string') {
        out.push({ role: 'user', content: message.content });
      } else {
        const blocks: BlockParam[] = message.content.map((block) => {
          if (block.type === 'text') return { type: 'text', text: block.text };
          if (typeof block.data !== 'string' || block.data === '') {
            throw new HarnessError('contract_violation', `image block ${block.locator} has no resolved base64 data`);
          }
          return {
            type: 'image',
            source: { type: 'base64', media_type: block.mediaType, data: block.data },
          };
        });
        out.push({ role: 'user', content: blocks });
      }
    } else {
      const blocks = assistantBlocks(message);
      // An assistant turn with nothing to say (e.g. an interrupted empty step) cannot be sent.
      if (blocks.length > 0) out.push({ role: 'assistant', content: blocks });
    }
  }
  return out;
};

/**
 * Client tools. `eager_input_streaming` streams large inputs as they are
 * written; the kernel validates every input against its schema before a tool runs.
 */
export const toTools = (tools: readonly ToolSpec[]): Anthropic.Beta.BetaToolUnion[] =>
  tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.input as Anthropic.Beta.BetaTool.InputSchema,
    eager_input_streaming: true,
  }));

/** Content blocks as plain JSON for the log. */
export const toJson = (content: readonly unknown[]): JsonValue => JSON.parse(JSON.stringify(content)) as JsonValue;
