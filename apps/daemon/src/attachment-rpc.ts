import type { Kernel, Principal } from '@unagent/kernel';
import { readAttachmentPutParams, RpcError } from '@unagent/protocol';
import type { AttachmentPutResult, ImageAttachment, SessionId, SubmitAttachmentRef } from '@unagent/contracts';
import { storeImageAttachment } from './attachment-store.ts';
import type { SessionAttachmentRegistry } from './attachment-store.ts';

/** Resolves turn.submit attachment refs into full metadata, or undefined when none. */
export const resolveTurnAttachments = (
  registry: SessionAttachmentRegistry | undefined,
  sessionId: SessionId,
  refs: readonly SubmitAttachmentRef[] | undefined,
): ImageAttachment[] | undefined => {
  if (refs === undefined || refs.length === 0) return undefined;
  if (registry === undefined) throw new RpcError('invalid_params', 'attachment uploads are not available in this daemon');
  return registry.resolve(sessionId, refs);
};

/** Handles `attachment.put`: validate, store bytes in the session log, register metadata. */
export const putAttachment = async (
  kernel: Kernel,
  principal: Principal,
  registry: SessionAttachmentRegistry | undefined,
  rawParams: Record<string, unknown>,
): Promise<AttachmentPutResult> => {
  const read = readAttachmentPutParams(rawParams);
  const session = kernel.bus.read(principal, read.sessionId);
  const attachment = await storeImageAttachment(session.log, {
    bytes: read.bytes,
    ...(read.mediaType === undefined ? {} : { mediaType: read.mediaType }),
    ...(read.name === undefined ? {} : { name: read.name }),
  });
  registry?.register(read.sessionId, attachment);
  return { attachment };
};
