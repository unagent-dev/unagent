import {
  HarnessError,
  type AttachmentReader,
  type ChatMessage,
  type ImageContentBlock,
  type ToolContentBlock,
  type UserContentBlock,
} from '@unagent/contracts';
import type { Scope } from '../host/scope.ts';

/**
 * Inlines image blocks through the session `attachments` reader. History blocks
 * carry only a locator; provider requests carry base64 `data`. This covers both
 * user attachments and images returned by tools (e.g. image-aware read_file).
 * An image with no reader is a contract violation rather than a silent drop:
 * answering without the visual input would be wrong.
 */
export const resolveRequestMessages = async (messages: readonly ChatMessage[], scope: Scope): Promise<ChatMessage[]> => {
  const reader = scope.tryGet('attachments');
  const resolved: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role === 'user' && typeof message.content !== 'string') {
      const blocks: UserContentBlock[] = [];
      for (const block of message.content) {
        blocks.push(block.type === 'text' ? block : await resolveImageBlock(block, reader));
      }
      resolved.push({ role: 'user', content: blocks });
      continue;
    }
    if (message.role === 'tool' && typeof message.content !== 'string') {
      const blocks: ToolContentBlock[] = [];
      for (const block of message.content) {
        blocks.push(block.type === 'text' ? block : await resolveImageBlock(block, reader));
      }
      resolved.push({ role: 'tool', callId: message.callId, content: blocks });
      continue;
    }
    resolved.push(message);
  }
  return resolved;
};

const resolveImageBlock = async (block: ImageContentBlock, reader: AttachmentReader | undefined): Promise<ToolContentBlock> => {
  if (reader === undefined) {
    throw new HarnessError(
      'contract_violation',
      `image block ${block.locator} cannot be resolved: no attachments reader is configured for this session`,
    );
  }
  const image = await reader.readImage(block.locator);
  return { type: 'image', mediaType: image.mediaType, locator: block.locator, sha256: block.sha256, data: image.dataBase64 };
};
