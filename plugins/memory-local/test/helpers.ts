import {
  asCallId,
  asSessionId,
  asTurnId,
  type CommandContext,
  type ExecContext,
  type SessionEvent,
  type SessionHandle,
} from '@unagent/contracts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const tempDir = async (prefix = 'memory-local-'): Promise<string> => mkdtemp(join(tmpdir(), prefix));

export const removeDir = async (dir: string): Promise<void> => {
  await rm(dir, { recursive: true, force: true });
};

const unavailable = async (): Promise<never> => {
  throw new Error('This capability is not used by the memory test.');
};

export const createExecContext = (cwd: string): ExecContext => ({
  sessionId: asSessionId('sess_tool_test'),
  turnId: asTurnId('turn_tool_test'),
  callId: asCallId('call_tool_test'),
  cwd,
  signal: new AbortController().signal,
  fs: {
    resolve: unavailable,
    readText: unavailable,
    writeText: unavailable,
    glob: unavailable,
  },
  shell: {
    exec: unavailable,
  },
});

export const sessionCreatedEvent = (cwd: string): SessionEvent => ({
  seq: 1,
  at: Date.now(),
  sessionId: asSessionId('sess_command_test'),
  type: 'session/created',
  profile: 'test',
  cwd,
});

export const createCommandContext = (args: string, cwd: string, events?: readonly SessionEvent[]): CommandContext => {
  const sessionEvents = events ?? [sessionCreatedEvent(cwd)];
  const session: SessionHandle = {
    sessionId: asSessionId('sess_command_test'),
    signal: new AbortController().signal,
    events: () => sessionEvents,
    approvalPolicy: () => null,
    setApprovalPolicy: async () => undefined,
    models: () => [],
    refreshModels: async () => undefined,
    model: () => 'fake-model',
    reasoningEffort: () => null,
    setModel: async () => 'now',
    autoCompactTokens: () => null,
    contextLimit: () => 1_000_000,
    setAutoCompactTokens: async () => ({ persisted: true, limit: 1_000_000, overLimit: false }),
    presentation: () => 'auto',
    setPresentation: async () => undefined,
    setCompactionTriggerRatio: async () => undefined,
    submit: async () => undefined,
    appendEvent: async () => undefined,
  };
  return { sessionId: asSessionId('sess_command_test'), args, session };
};
