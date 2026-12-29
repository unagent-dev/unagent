import type {
  ApprovalScope,
  SessionEvent,
  SessionHostApproval,
  SessionId,
  SessionMcpServer,
  SessionSummary,
  UserInputDecision,
} from '@unagent/contracts';
import type { SessionUpdate } from '@unagent/kernel';
import type { AcpImageInput } from './acp-mapper.ts';

export interface AcpModelChoice {
  value: string;
  name: string;
  description?: string;
}

export interface AcpResumedSession {
  sessionId: SessionId;
  cwd: string;
  events: SessionEvent[];
  contextLimit?: number;
  models?: AcpModelChoice[];
  currentModel?: string;
  effortLevels?: string[];
  currentEffort?: string | null;
}

export interface AcpHostOptions {
  mcpServers?: SessionMcpServer[];
  approval?: SessionHostApproval;
}

export interface AcpBackend {
  createSession(cwd: string, host?: AcpHostOptions): Promise<AcpResumedSession>;
  resumeSession(sessionId: string, cwd: string, host?: AcpHostOptions): Promise<AcpResumedSession>;
  listSessions(cwd?: string): Promise<SessionSummary[]>;
  sessionExists(sessionId: string): Promise<boolean>;
  submit(sessionId: string, text: string, images: AcpImageInput[]): Promise<string>;
  interrupt(sessionId: string): Promise<boolean>;
  setModel?(
    sessionId: string,
    model: string,
    effort?: string | null,
  ): Promise<{ effortLevels?: string[] } | void>;
  approve(
    sessionId: string,
    requestId: string,
    decision: 'allow' | 'deny',
    scope: ApprovalScope,
  ): Promise<void>;
  answerUserInput?(
    sessionId: string,
    requestId: string,
    decision: UserInputDecision,
  ): Promise<void>;
  subscribe(sessionId: string, listener: (update: SessionUpdate) => void): () => void;
  subscribeAgentEvents(
    rootSessionId: string,
    listener: (event: { childId: string; event: SessionEvent }) => void,
  ): () => void;
  close(): Promise<void>;
}
