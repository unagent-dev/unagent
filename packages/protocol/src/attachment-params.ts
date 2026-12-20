import {
  asSessionId,
  IMAGE_MEDIA_TYPES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_INPUT,
  type SessionId,
  type SubmitAttachmentRef,
} from '@unagent/contracts';
import { RpcError } from './errors.ts';

const readAttachmentSessionId = (params: Record<string, unknown>): SessionId => {
  const value = params.sessionId;
  if (typeof value !== 'string' || value === '') {
    throw new RpcError('invalid_params', '"sessionId" must be a non-empty string');
  }
  return asSessionId(value);
};

/** Validates the optional `attachments` ref list on `turn.submit`. */
export const readSubmitAttachmentRefs = (value: unknown): SubmitAttachmentRef[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new RpcError('invalid_params', '"attachments" must be an array');
  if (value.length > MAX_IMAGES_PER_INPUT) {
    throw new RpcError('invalid_params', `"attachments" may contain at most ${MAX_IMAGES_PER_INPUT} images`);
  }
  return value.map((entry, index): SubmitAttachmentRef => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new RpcError('invalid_params', `"attachments[${index}]" must be an object with an "id"`);
    }
    const id = (entry as Record<string, unknown>).id;
    if (typeof id !== 'string' || id === '') {
      throw new RpcError('invalid_params', `"attachments[${index}].id" must be a non-empty string`);
    }
    return { id };
  });
};

/**
 * Strict base64 decode for uploaded images. Node's decoder is lenient and
 * silently drops bad alphabet characters, so validate the alphabet/length
 * first; the size limit is checked against the decoded byte length.
 */
const decodeImageBase64 = (value: unknown): Uint8Array => {
  if (typeof value !== 'string' || value === '') {
    throw new RpcError('invalid_params', '"data" must be a non-empty base64 string');
  }
  const compact = value.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) {
    throw new RpcError('invalid_params', '"data" must be valid base64');
  }
  let padded = compact;
  const remainder = padded.length % 4;
  if (remainder === 2) padded += '==';
  else if (remainder === 3) padded += '=';
  const bytes = Buffer.from(padded, 'base64');
  if (bytes.length === 0) throw new RpcError('invalid_params', '"data" must decode to a non-empty image');
  return new Uint8Array(bytes);
};

export interface ReadAttachmentPutParams {
  sessionId: SessionId;
  data: string;
  bytes: Uint8Array;
  mediaType?: (typeof IMAGE_MEDIA_TYPES)[number];
  name?: string;
}

/** Validates `attachment.put` params, including decoded size and declared MIME. */
export const readAttachmentPutParams = (params: Record<string, unknown>): ReadAttachmentPutParams => {
  const sessionId = readAttachmentSessionId(params);
  const bytes = decodeImageBase64(params.data);
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new RpcError('invalid_params', `"data" decoded image exceeds the ${MAX_IMAGE_BYTES} byte limit`);
  }
  let mediaType: ReadAttachmentPutParams['mediaType'];
  if (params.mediaType !== undefined) {
    if (typeof params.mediaType !== 'string' || !(IMAGE_MEDIA_TYPES as readonly string[]).includes(params.mediaType)) {
      throw new RpcError('invalid_params', `"mediaType" must be one of ${IMAGE_MEDIA_TYPES.join(', ')}`);
    }
    mediaType = params.mediaType as ReadAttachmentPutParams['mediaType'];
  }
  let name: string | undefined;
  if (params.name !== undefined) {
    if (typeof params.name !== 'string') throw new RpcError('invalid_params', '"name" must be a string');
    name = params.name;
  }
  return {
    sessionId,
    data: params.data as string,
    bytes,
    ...(mediaType === undefined ? {} : { mediaType }),
    ...(name === undefined ? {} : { name }),
  };
};
