import type { JsonSchema, SessionId, SubmitAttachmentRef } from '@unagent/contracts';
import { RpcError } from './errors.ts';
import { readOutputSchema } from './output-schema.ts';
import { readSessionId, readString } from './readers.ts';
import { readSubmitAttachmentRefs } from './attachment-params.ts';

/** Validates the optional durable client idempotency key shared by submit/steer. */
const readClientMessageId = (params: Record<string, unknown>): string | undefined => {
  if (params.clientMessageId === undefined) return undefined;
  if (typeof params.clientMessageId !== 'string' || params.clientMessageId === '' || params.clientMessageId.length > 128) {
    throw new RpcError('invalid_params', '"clientMessageId" must be a non-empty string of at most 128 characters');
  }
  if (!/^[A-Za-z0-9._:-]+$/.test(params.clientMessageId)) {
    throw new RpcError('invalid_params', '"clientMessageId" may only contain letters, digits and . _ : -');
  }
  return params.clientMessageId;
};

/** Validates `turn.submit` params, including the optional delivery mode. */
export const readTurnSubmitParams = (
  params: Record<string, unknown>,
): {
  sessionId: SessionId;
  text: string;
  delivery: 'steer' | 'followUp';
  clientMessageId?: string;
  outputSchema?: JsonSchema;
  attachments?: SubmitAttachmentRef[];
} => {
  const sessionId = readSessionId(params);
  const attachments = readSubmitAttachmentRefs(params.attachments);
  if (typeof params.text !== 'string') {
    throw new RpcError('invalid_params', '"text" must be a string');
  }
  // Image-only messages are allowed when attachments are present; text-only
  // submissions keep the historical non-empty requirement.
  if (params.text === '' && (attachments === undefined || attachments.length === 0)) {
    throw new RpcError('invalid_params', '"text" must be a non-empty string');
  }
  const text = params.text;
  let delivery: 'steer' | 'followUp' = 'followUp';
  if (params.delivery !== undefined) {
    if (params.delivery !== 'steer' && params.delivery !== 'followUp') {
      throw new RpcError('invalid_params', '"delivery" must be "steer" or "followUp"');
    }
    delivery = params.delivery;
  }
  const clientMessageId = readClientMessageId(params);
  return {
    sessionId,
    text,
    delivery,
    ...(attachments === undefined ? {} : { attachments }),
    ...(clientMessageId === undefined ? {} : { clientMessageId }),
    ...(params.outputSchema === undefined ? {} : { outputSchema: readOutputSchema(params.outputSchema) }),
  };
};

/** Validates `turn.steer` params: text plus an optional durable client idempotency key. */
export const readSteerParams = (
  params: Record<string, unknown>,
): { sessionId: SessionId; text: string; clientMessageId?: string } => {
  const sessionId = readSessionId(params);
  const text = readString(params, 'text');
  const clientMessageId = readClientMessageId(params);
  return { sessionId, text, ...(clientMessageId === undefined ? {} : { clientMessageId }) };
};
