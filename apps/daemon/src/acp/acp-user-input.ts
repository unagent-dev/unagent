import type { CreateElicitationRequest } from '@agentclientprotocol/sdk';
import type { PendingUserInput, UserInputDecision } from '@unagent/contracts';

type ElicitationResponse = {
  action: string;
  content?: Record<string, unknown> | null;
};

export const elicitationSupported = (capabilities: unknown): boolean => {
  if (capabilities === null || typeof capabilities !== 'object') return false;
  const elicitation = (capabilities as { elicitation?: unknown }).elicitation;
  if (elicitation === null || typeof elicitation !== 'object') return false;
  return (elicitation as { form?: unknown }).form !== undefined;
};

export const askElicitationRequest = (
  sessionId: string,
  request: PendingUserInput,
): CreateElicitationRequest => {
  const answerField = request.options.length > 0
    ? {
        type: 'string' as const,
        title: request.header ?? '选择',
        description: request.question,
        enum: request.options.map((option) => option.label),
      }
    : {
        type: 'string' as const,
        title: request.header ?? '回答',
        description: request.question,
      };
  const properties: Record<string, unknown> = { answer: answerField };
  if (request.allowSupplement) {
    properties.supplement = {
      type: 'string',
      title: '补充说明',
      description: '可选；会和上面的选择一起提交。',
    };
  }
  return {
    sessionId,
    mode: 'form',
    message: request.question,
    requestedSchema: {
      type: 'object',
      properties,
      required: ['answer'],
    },
    _meta: { 'cognition.ai/allowOther': true },
  };
};

const textValue = (value: unknown): string => (
  typeof value === 'string' ? value.trim() : ''
);

export const decisionFromElicitation = (
  request: PendingUserInput,
  response: ElicitationResponse,
): UserInputDecision => {
  if (response.action !== 'accept') {
    return { outcome: 'cancelled', reason: 'user' };
  }
  const content = response.content ?? {};
  const answer = textValue(content.answer);
  const supplement = textValue(content.supplement);
  if (answer === '' && supplement === '') {
    return { outcome: 'cancelled', reason: 'user' };
  }
  const selectedIndex = request.options.findIndex((option) => option.label === answer);
  const text = [answer, supplement].filter(Boolean).join('\n');
  return {
    outcome: 'answered',
    answer: {
      text,
      selectedIndex: selectedIndex >= 0 ? selectedIndex : null,
      custom: selectedIndex < 0 || supplement !== '',
    },
  };
};
