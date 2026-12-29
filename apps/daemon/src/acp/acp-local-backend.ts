import { localPrincipal, type Kernel, type Principal, type SessionUpdate } from '@unagent/kernel';
import type {
  ApprovalScope,
  RequestId,
  SessionEvent,
  SessionId,
  SessionSummary,
  UserInputDecision,
} from '@unagent/contracts';
import { putAttachment } from '../attachment-rpc.ts';
import type { AcpImageInput } from './acp-mapper.ts';
import type { AcpBackend, AcpHostOptions, AcpModelChoice, AcpResumedSession } from './acp-backend.ts';

export class LocalAcpBackend implements AcpBackend {
  private readonly principal: Principal = localPrincipal('acp');
  private readonly kernel: Kernel;

  constructor(kernel: Kernel) {
    this.kernel = kernel;
  }

  private modelInfo(session: {
    models(): readonly {
      name: string;
      description: string;
      info?: { id?: string; displayName?: string; effortLevels?: readonly string[] };
    }[];
    modelName(): string;
    reasoningEffort(): string | null | undefined;
  }): {
    models: AcpModelChoice[];
    currentModel?: string;
    effortLevels?: string[];
    currentEffort?: string | null;
  } {
    const choices = session.models();
    const models = choices.map((choice) => ({
      value: choice.name,
      name: choice.info?.displayName ?? choice.info?.id ?? choice.name,
      ...(choice.description ? { description: choice.description } : {}),
    }));
    const current = session.modelName();
    const currentChoice = choices.find((choice) => choice.name === current);
    return {
      models,
      currentModel: models.some((model) => model.value === current) ? current : models[0]?.value,
      effortLevels: currentChoice?.info?.effortLevels ? [...currentChoice.info.effortLevels] : undefined,
      currentEffort: session.reasoningEffort(),
    };
  }

  async createSession(cwd: string, host?: AcpHostOptions): Promise<AcpResumedSession> {
    const session = await this.kernel.bus.create(this.principal, cwd, host);
    return {
      sessionId: session.id,
      cwd: session.cwd,
      events: [],
      contextLimit: session.info().contextLimit,
      ...this.modelInfo(session),
    };
  }

  async resumeSession(sessionId: string, cwd: string, host?: AcpHostOptions): Promise<AcpResumedSession> {
    const session = await this.kernel.bus.resume(this.principal, sessionId as SessionId, host);
    return {
      sessionId: session.id,
      cwd,
      events: [...session.log.events],
      contextLimit: session.info().contextLimit,
      ...this.modelInfo(session),
    };
  }

  async listSessions(cwd?: string): Promise<SessionSummary[]> {
    const sessions = await this.kernel.profile.get('store').summaries();
    return cwd === undefined ? sessions : sessions.filter((summary) => summary.cwd === cwd);
  }

  async sessionExists(sessionId: string): Promise<boolean> {
    return this.kernel.profile.get('store').exists(sessionId as SessionId);
  }

  async submit(sessionId: string, text: string, images: AcpImageInput[]): Promise<string> {
    const attachments = await Promise.all(images.map(async (image) => {
      const result = await putAttachment(this.kernel, this.principal, undefined, {
        sessionId,
        data: image.data,
        mediaType: image.mediaType,
        ...(image.name === undefined ? {} : { name: image.name }),
      });
      return result.attachment;
    }));
    return this.kernel.bus.submit(this.principal, sessionId as SessionId, text, {
      ...(attachments.length === 0 ? {} : { attachments }),
    });
  }

  async interrupt(sessionId: string): Promise<boolean> {
    return this.kernel.bus.interrupt(this.principal, sessionId as SessionId);
  }

  async setModel(
    sessionId: string,
    model: string,
    effort?: string | null,
  ): Promise<{ effortLevels?: string[] }> {
    const session = this.kernel.bus.read(this.principal, sessionId as SessionId);
    await session.setModel(model, 'acp', effort === undefined ? null : effort);
    const choice = session.models().find((item) => item.name === model);
    return { effortLevels: choice?.info?.effortLevels ? [...choice.info.effortLevels] : undefined };
  }

  async approve(
    sessionId: string,
    requestId: string,
    decision: 'allow' | 'deny',
    scope: ApprovalScope,
  ): Promise<void> {
    this.kernel.bus.approve(
      this.principal,
      sessionId as SessionId,
      requestId as RequestId,
      decision,
      scope,
    );
  }

  async answerUserInput(
    sessionId: string,
    requestId: string,
    decision: UserInputDecision,
  ): Promise<void> {
    this.kernel.bus.answerUserInput(
      this.principal,
      sessionId as SessionId,
      requestId as RequestId,
      decision,
    );
  }

  subscribe(sessionId: string, listener: (update: SessionUpdate) => void): () => void {
    return this.kernel.bus.read(this.principal, sessionId as SessionId).subscribe(listener);
  }

  subscribeAgentEvents(
    rootSessionId: string,
    listener: (event: { childId: string; event: SessionEvent }) => void,
  ): () => void {
    const rootId = rootSessionId as SessionId;
    const tree = this.kernel.sessions.tree;
    const relays = new Map<string, () => void>();
    const relay = (childId: string): void => {
      if (relays.has(childId)) return;
      const child = tree.session(childId as SessionId);
      if (child === undefined) return;
      const unsubscribe = child.log.subscribe((event) => listener({ childId, event }));
      relays.set(childId, unsubscribe);
    };
    for (const ref of tree.descendants(rootId)) relay(ref.sessionId);
    const unsubscribeTree = tree.onChange((change) => {
      if (!tree.isUnder(change.ref.sessionId, rootId)) return;
      if (change.type === 'opened') relay(change.ref.sessionId);
      if (change.type === 'closed') {
        relays.get(change.ref.sessionId)?.();
        relays.delete(change.ref.sessionId);
      }
    });
    return () => {
      unsubscribeTree();
      for (const unsubscribe of relays.values()) unsubscribe();
      relays.clear();
    };
  }

  async close(): Promise<void> {
    // Sessions are owned by the daemon kernel; the ACP connection only unsubscribes.
  }
}
