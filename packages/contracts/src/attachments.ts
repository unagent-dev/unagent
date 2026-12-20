import type { SessionId } from './ids.ts';

/** Image MIME types accepted on the wire and stored as session blobs. */
export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

/** Maximum decoded size of one image in bytes (20 MiB). */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** Maximum number of images attached to a single user input. */
export const MAX_IMAGES_PER_INPUT = 10;

const matchesBytesAt = (bytes: Uint8Array, offset: number, signature: readonly number[]): boolean =>
  signature.every((byte, index) => bytes[offset + index] === byte);

/**
 * Sniffs the real image format from magic bytes. Returns the media type for
 * PNG/JPEG/GIF/WebP and `null` for anything else (including truncated
 * headers). This is the single canonical detector shared by attachment
 * uploads and image-aware `read_file`.
 */
export const sniffImageMediaType = (bytes: Uint8Array): ImageMediaType | null => {
  if (bytes.length >= 8 && matchesBytesAt(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.length >= 6
    && (matchesBytesAt(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61])
      || matchesBytesAt(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))
  ) {
    return 'image/gif';
  }
  // RIFF????WEBP
  if (bytes.length >= 12 && matchesBytesAt(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && matchesBytesAt(bytes, 8, [0x57, 0x45, 0x42, 0x50])) {
    return 'image/webp';
  }
  return null;
};

/**
 * Maps a file extension to a supported image media type. The extension is an
 * untrusted hint only; callers must still sniff the bytes. Returns `null` for
 * unknown extensions.
 */
export const imageMediaTypeFromExtension = (path: string): ImageMediaType | null => {
  const base = path.split(/[\\/]/).at(-1) ?? path;
  const dot = base.lastIndexOf('.');
  if (dot < 0) return null;
  switch (base.slice(dot + 1).toLowerCase()) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    default:
      return null;
  }
};

/**
 * Metadata for one uploaded image. The bytes live in the session's binary blob
 * store at {@link ImageAttachment.locator}; only this JSON-safe metadata is
 * persisted in the JSONL event log.
 */
export interface ImageAttachment {
  kind: 'image';
  /** Client-facing reference id (`att_…`) used by `turn.submit` refs. */
  id: string;
  mediaType: ImageMediaType;
  /** SHA-256 of the decoded bytes, hex-encoded. */
  sha256: string;
  /** Decoded byte size. */
  size: number;
  width?: number;
  height?: number;
  /** Original file name when the client supplied one; never trusted for paths. */
  name?: string;
  /** Content-addressed locator, always `blob:<sha256>`. */
  locator: string;
}

/** Ordered text part of a user message. */
export interface TextContentBlock {
  type: 'text';
  text: string;
}

/** Image part as persisted in logs/history: metadata plus a blob locator, never bytes. */
export interface ImageContentBlock {
  type: 'image';
  mediaType: ImageMediaType;
  locator: string;
  sha256: string;
  /**
   * Inline base64 bytes present only on the resolved provider request built by
   * the kernel; never written to the JSONL log. Absent on history-derived blocks.
   */
  data?: string;
}

/** User message content in the event-derived history: plain string or ordered blocks. */
export type UserContentBlock = TextContentBlock | ImageContentBlock;

/** Image block handed to a provider after the kernel inlines the blob as base64. */
export interface ResolvedImageContentBlock extends ImageContentBlock {
  data: string;
}

/** Content blocks accepted by provider requests (stored or resolved inline). */
export type ModelContentBlock = TextContentBlock | ResolvedImageContentBlock;

/** Converts a plain string or block content into an ordered block array. */
export const userContentToBlocks = (content: string | readonly UserContentBlock[]): UserContentBlock[] =>
  typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : content.map((block) => ({ ...block }));

/**
 * Flattens user content to plain text for previews, summaries and compaction.
 * Images degrade to a `[image <mediaType>]` marker so the model keeps a
 * reference to the visual input without receiving bytes it cannot resolve.
 */
export const userContentToText = (content: string | readonly UserContentBlock[]): string =>
  typeof content === 'string'
    ? content
    : content
        .map((block) => (block.type === 'text' ? block.text : `[image ${block.mediaType}]`))
        .join('\n');

/** Projects an attachment record onto the history image block. */
export const imageAttachmentToBlock = (attachment: ImageAttachment): ImageContentBlock => ({
  type: 'image',
  mediaType: attachment.mediaType,
  locator: attachment.locator,
  sha256: attachment.sha256,
});

/**
 * Builds the ordered user blocks for an input carrying attachments. The text
 * block comes first when there is text; an empty text part is omitted because
 * some providers reject empty text blocks next to images.
 */
export const inputToBlocks = (text: string, attachments: readonly ImageAttachment[] | undefined): UserContentBlock[] => {
  if (attachments === undefined || attachments.length === 0) return [{ type: 'text', text }];
  const blocks: UserContentBlock[] = [];
  if (text !== '') blocks.push({ type: 'text', text });
  for (const attachment of attachments) blocks.push(imageAttachmentToBlock(attachment));
  return blocks;
};

/** Params for `attachment.put`: one base64 image for a session. */
export interface AttachmentPutParams {
  sessionId: SessionId;
  /** Base64-encoded image bytes (standard or unpadded base64 is accepted). */
  data: string;
  /** Declared MIME type; when absent the daemon sniffs the magic bytes. */
  mediaType?: string;
  name?: string;
}

/** Result of `attachment.put`. */
export interface AttachmentPutResult {
  attachment: ImageAttachment;
}

/** Reference to a previously `attachment.put`-ed image, submitted with a turn. */
export interface SubmitAttachmentRef {
  id: string;
}

/**
 * Session-scoped reader the kernel uses to inline image bytes into model
 * requests. Implemented by the daemon on top of the session blob handle.
 */
export interface AttachmentReader {
  readImage(locator: string): Promise<{ mediaType: ImageMediaType; dataBase64: string }>;
}
