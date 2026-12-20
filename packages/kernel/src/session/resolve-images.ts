import { HarnessError, type ChatMessage, type UserContentBlock } from '@unagent/contracts';
import type { Scope } from '../host/scope.ts';

/**
 * Inlines image blocks through the session `attachments` reader. History blocks
 * carry only a locator; provider requests carry base64 `data`. An image with no
 * reader is a contract violation rather than a silent drop: answering without
 * the user's visual input would be wrong.
 */
export const resolveRequestMessages = async (messages: readonly ChatMessage[], scope: Scope): Promise<ChatMessage[]> => {
  const reader = scope.tryGet('attachments');
  const resolved: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role !== 'user' || typeof message.content === 'string') {
      resolved.push(message);
      continue;
    }
    const blocks: UserContentBlock[] = [];
    for (const block of message.content) {
      if (block.type === 'text') {
        blocks.push(block);
        continue;
      }
      if (reader === undefined) {
        throw new HarnessError('contract_violation', `image attachment ${block.locator} cannot be resolved: no attachments reader is configured for this session`);
      }
      const image = await reader.readImage(block.locator);
      blocks.push({ type: 'image', mediaType: image.mediaType, locator: block.locator, sha256: block.sha256, data: image.dataBase64 });
    }
    resolved.push({ role: 'user', content: blocks });
  }
  return resolved;
};
