import { randomBytes } from 'node:crypto';
import {
  HarnessError,
  MAX_IMAGE_BYTES,
  type AttachmentReader,
  type ImageAttachment,
  type ImageMediaType,
  type SessionId,
} from '@unagent/contracts';
import { RpcError } from '@unagent/protocol';
import { type EventLog, type Scope } from '@unagent/kernel';

/** Generates the client-facing attachment reference id. */
export const newAttachmentId = (): string => `att_${randomBytes(12).toString('hex')}`;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const matchesAt = (bytes: Uint8Array, offset: number, signature: readonly number[]): boolean =>
  signature.every((byte, index) => bytes[offset + index] === byte);

/** Sniffs the real image format from magic bytes; returns undefined when unsupported. */
export const sniffImageMediaType = (bytes: Uint8Array): ImageMediaType | undefined => {
  if (bytes.length >= 8 && matchesAt(bytes, 0, PNG_SIGNATURE)) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && (matchesAt(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || matchesAt(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))) {
    return 'image/gif';
  }
  // RIFF????WEBP
  if (
    bytes.length >= 12
    && matchesAt(bytes, 0, [0x52, 0x49, 0x46, 0x46])
    && matchesAt(bytes, 8, [0x57, 0x45, 0x42, 0x50])
  ) {
    return 'image/webp';
  }
  return undefined;
};

const readU16LE = (bytes: Uint8Array, offset: number): number | undefined => {
  if (offset + 2 > bytes.length) return undefined;
  return bytes[offset]! | (bytes[offset + 1]! << 8);
};

const readU16BE = (bytes: Uint8Array, offset: number): number | undefined => {
  if (offset + 2 > bytes.length) return undefined;
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
};

const readU32LE = (bytes: Uint8Array, offset: number): number | undefined => {
  if (offset + 4 > bytes.length) return undefined;
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0;
};

const readU24LE = (bytes: Uint8Array, offset: number): number | undefined => {
  if (offset + 3 > bytes.length) return undefined;
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
};

/** Best-effort intrinsic dimensions; returns undefined when the format is unparseable. */
export const readImageDimensions = (
  bytes: Uint8Array,
  mediaType: ImageMediaType,
): { width?: number; height?: number } => {
  try {
    if (mediaType === 'image/png') {
      // 8-byte signature, then IHDR length/type; width and height are big-endian u32 at 16/20.
      const width = (readU32BE(bytes, 16) ?? 0) || undefined;
      const height = (readU32BE(bytes, 20) ?? 0) || undefined;
      return { width, height };
    }
    if (mediaType === 'image/gif') {
      const width = readU16LE(bytes, 6);
      const height = readU16LE(bytes, 8);
      return { width: width && width > 0 ? width : undefined, height: height && height > 0 ? height : undefined };
    }
    if (mediaType === 'image/jpeg') return readJpegDimensions(bytes);
    if (mediaType === 'image/webp') return readWebpDimensions(bytes);
  } catch {
    // Dimension parsing is optional metadata; never reject an otherwise valid image.
  }
  return {};
};

const readU32BE = (bytes: Uint8Array, offset: number): number | undefined => {
  if (offset + 4 > bytes.length) return undefined;
  return ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
};

/** Standalone JPEG markers carry no length segment (SOI/EOI/RSTn). */
const isStandaloneJpegMarker = (marker: number): boolean =>
  marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7);

/** Frame markers (SOF0..SOF15) that carry dimensions, excluding DHT/JPG/DAC. */
const isJpegFrameMarker = (marker: number): boolean =>
  marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

/** Walks JPEG markers to the first frame (SOF0..SOF15, excluding DHT/DAC/JPG). */
const readJpegDimensions = (bytes: Uint8Array): { width?: number; height?: number } => {
  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset];
    if (marker === undefined) return {};
    offset += 1;
    if (isStandaloneJpegMarker(marker)) continue;
    const segmentLength = readU16BE(bytes, offset);
    if (segmentLength === undefined || segmentLength < 2) return {};
    if (isJpegFrameMarker(marker)) {
      // Segment: length (2), precision (1), height (2 BE), width (2 BE).
      const height = readU16BE(bytes, offset + 3);
      const width = readU16BE(bytes, offset + 5);
      return { width: width && width > 0 ? width : undefined, height: height && height > 0 ? height : undefined };
    }
    offset += segmentLength;
  }
  return {};
};

const readWebpDimensions = (bytes: Uint8Array): { width?: number; height?: number } => {
  // RIFF header (12) then the first chunk FourCC at 12.
  const fourcc = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (fourcc === 'VP8 ') {
    // Chunk payload starts at 16: 3-byte frame tag, 3-byte sync code, then 14-bit dimensions.
    const width = (readU16LE(bytes, 26) ?? 0) & 0x3fff;
    const height = (readU16LE(bytes, 28) ?? 0) & 0x3fff;
    return { width: width || undefined, height: height || undefined };
  }
  if (fourcc === 'VP8L') {
    // Lossless: signature 0x2f then 14 bits width-1 and 14 bits height-1 in four packed bytes.
    const packed = readU32LE(bytes, 21);
    if (packed === undefined) return {};
    const width = (packed & 0x3fff) + 1;
    const height = ((packed >>> 14) & 0x3fff) + 1;
    return { width, height };
  }
  if (fourcc === 'VP8X') {
    // Extended: flags at 20 + three reserved bytes (21-23), then 24-bit canvas
    // width-1 at 24 and height-1 at 27.
    const widthMinusOne = readU24LE(bytes, 24);
    const heightMinusOne = readU24LE(bytes, 27);
    if (widthMinusOne === undefined || heightMinusOne === undefined) return {};
    return { width: widthMinusOne + 1, height: heightMinusOne + 1 };
  }
  return {};
};

export interface PreparedImage {
  mediaType: ImageMediaType;
  width?: number;
  height?: number;
}

/** Validates size and sniffs the real MIME, optionally cross-checking a declared type. */
export const prepareImage = (bytes: Uint8Array, declaredMediaType?: ImageMediaType): PreparedImage => {
  if (bytes.length === 0) throw new RpcError('invalid_params', 'image data is empty');
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new RpcError('invalid_params', `image exceeds the ${MAX_IMAGE_BYTES} byte limit`);
  }
  const mediaType = sniffImageMediaType(bytes);
  if (mediaType === undefined) {
    throw new RpcError('invalid_params', 'image bytes do not match PNG, JPEG, WebP or GIF');
  }
  if (declaredMediaType !== undefined && declaredMediaType !== mediaType) {
    throw new RpcError('invalid_params', `declared mediaType "${declaredMediaType}" does not match the detected "${mediaType}"`);
  }
  return { mediaType, ...readImageDimensions(bytes, mediaType) };
};

/** Minimal blob-writing surface (EventLog or SessionLogHandle). */
export interface ImageBlobWriter {
  putBlobBytes(data: Uint8Array): Promise<{ locator: string; sha256: string }>;
}

/**
 * Validates, stores bytes in the session blob store and builds the JSON-safe
 * attachment metadata. The caller registers the result for submit references.
 */
export const storeImageAttachment = async (
  writer: ImageBlobWriter,
  input: { bytes: Uint8Array; mediaType?: ImageMediaType; name?: string },
): Promise<ImageAttachment> => {
  const prepared = prepareImage(input.bytes, input.mediaType);
  const { locator, sha256 } = await writer.putBlobBytes(input.bytes);
  const name = input.name === undefined ? undefined : input.name.slice(0, 255);
  return {
    kind: 'image',
    id: newAttachmentId(),
    mediaType: prepared.mediaType,
    sha256,
    size: input.bytes.length,
    ...(prepared.width === undefined ? {} : { width: prepared.width }),
    ...(prepared.height === undefined ? {} : { height: prepared.height }),
    ...(name === undefined || name === '' ? {} : { name }),
    locator,
  };
};

/** Builds the session-scoped reader the kernel uses to inline image bytes. */
export const createAttachmentReader = (blobs: { getBlobBytes(locator: string): Promise<Uint8Array> }): AttachmentReader => ({
  async readImage(locator) {
    const bytes = await blobs.getBlobBytes(locator);
    const mediaType = sniffImageMediaType(bytes);
    if (mediaType === undefined) throw new HarnessError('log_corrupt', `blob ${locator} is not a supported image`);
    return { mediaType, dataBase64: Buffer.from(bytes).toString('base64') };
  },
});

/** Provides the `attachments` service into a session scope, bound to its log. */
export const provideAttachmentReader = (scope: Scope, log: EventLog): void => {
  if (scope.ownsService('attachments')) return;
  scope.provide('attachments', createAttachmentReader(log));
};

/**
 * Process-wide registry of uploaded attachment metadata keyed by session and
 * client reference id. `attachment.put` records entries; `turn.submit` resolves
 * refs. Entries are metadata only; after a daemon restart the client re-puts
 * images (the blob files remain on disk).
 */
export class SessionAttachmentRegistry {
  private readonly sessions = new Map<SessionId, Map<string, ImageAttachment>>();

  register(sessionId: SessionId, attachment: ImageAttachment): void {
    let session = this.sessions.get(sessionId);
    if (session === undefined) {
      session = new Map();
      this.sessions.set(sessionId, session);
    }
    session.set(attachment.id, attachment);
  }

  /** Resolves submit refs in order; throws invalid_params for unknown/stale ids. */
  resolve(sessionId: SessionId, refs: readonly { id: string }[]): ImageAttachment[] {
    const session = this.sessions.get(sessionId);
    return refs.map((ref) => {
      const attachment = session?.get(ref.id);
      if (attachment === undefined) {
        throw new RpcError('invalid_params', `unknown attachment id "${ref.id}"; upload it with attachment.put first`);
      }
      return attachment;
    });
  }

  /** Drops metadata for a closed session (best-effort lifecycle cleanup). */
  removeSession(sessionId: SessionId): void {
    this.sessions.delete(sessionId);
  }
}
