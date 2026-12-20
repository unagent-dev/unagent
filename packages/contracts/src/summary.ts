import type { SessionEvent } from './events.ts';
import type { LogHeader, SessionSummary } from './store.ts';
import { userContentToText, type ImageAttachment } from './attachments.ts';

/** Previews are flattened and capped so picker rows stay one/two lines. */
export const SESSION_PREVIEW_MAX = 160;

const flatten = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, SESSION_PREVIEW_MAX);

/**
 * Projects a loaded log onto the small record the resume list needs. The cwd
 * comes from `session/created`; the summary is the first accepted user input.
 * Image-only inputs degrade to `[image …]` markers instead of an empty preview.
 */
export const summarizeEvents = (header: LogHeader, events: readonly SessionEvent[], updatedAt?: number): SessionSummary => {
  const created = events.find((event) => event.type === 'session/created');
  const firstInput = events.find((event) => event.type === 'input/accepted');
  let preview: string | undefined;
  if (firstInput?.type === 'input/accepted') {
    const attachments = firstInput.attachments as readonly ImageAttachment[] | undefined;
    const content =
      attachments === undefined || attachments.length === 0
        ? firstInput.text
        : userContentToText([
            ...(firstInput.text === '' ? [] : [{ type: 'text' as const, text: firstInput.text }]),
            ...attachments.map((attachment) => ({ type: 'image' as const, mediaType: attachment.mediaType, locator: attachment.locator, sha256: attachment.sha256 })),
          ]);
    const flattened = flatten(content);
    if (flattened !== '') preview = flattened;
  }
  const cwd = created?.type === 'session/created' && typeof created.cwd === 'string' ? created.cwd : undefined;
  return {
    id: header.sessionId,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(preview !== undefined && preview !== '' ? { preview } : {}),
    createdAt: header.createdAt,
    updatedAt: updatedAt ?? header.createdAt,
  };
};
