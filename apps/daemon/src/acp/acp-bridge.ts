import { createConnection, type Socket } from 'node:net';
import type { SessionUpdate } from '@unagent/kernel';
import {
  LineDecoder,
  RpcPeer,
  typedClient,
  type AttachResult,
  type TypedClient,
} from '@unagent/protocol';
import type { ApprovalScope, RequestId, SessionEvent, SessionId, SessionSummary } from '@unagent/contracts';
import type { AcpImageInput } from './acp-mapper.ts';
import type { AcpBackend, AcpHostOptions, AcpResumedSession } from './acp-backend.ts';

type SessionListener = (update: SessionUpdate) => void;

export class BridgeAcpBackend implements AcpBackend {
  private readonly listeners = new Map<string, Set<SessionListener>>();
  private readonly agentListeners = new Map<string, Set<(event: { childId: string; event: SessionEvent }) => void>>();
  private readonly socket: Socket;
  private readonly peer: RpcPeer;
  private readonly client: TypedClient;
  private closed = false;

  private constructor(socket: Socket, peer: RpcPeer, client: TypedClient) {
    this.socket = socket;
    this.peer = peer;
    this.client = client;
    this.client.on('session.event', ({ sessionId, event }) => {
      this.dispatch(sessionId, { kind: 'event', event });
    });
    this.client.on('session.delta', ({ sessionId, turnId, text }) => {
      this.dispatch(sessionId, { kind: 'delta', turnId, text });
    });
    this.client.on('session.reasoning', ({ sessionId, turnId, text }) => {
      this.dispatch(sessionId, { kind: 'reasoning', turnId, text });
    });
    this.client.on('agent.event', ({ sessionId, subagent, event }) => {
      for (const listener of this.agentListeners.get(sessionId) ?? []) {
        listener({ childId: subagent.sessionId, event });
      }
    });
    socket.on('close', () => {
      const intentionalClose = this.closed;
      this.closed = true;
      this.peer.close();
      // Unexpected daemon disconnect leaves in-flight ACP prompts unobservable.
      // Exit so the client sees a failed process instead of waiting forever.
      if (!intentionalClose) {
        console.error('unagent ACP bridge: daemon socket closed; exiting');
        process.exit(1);
      }
    });
  }

  static async connect(socketPath: string): Promise<BridgeAcpBackend> {
    const socket = createConnection(socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    socket.setEncoding('utf8');
    const peer = new RpcPeer((line) => {
      if (!socket.destroyed) socket.write(line);
    });
    const decoder = new LineDecoder();
    socket.on('data', (chunk: string) => {
      for (const line of decoder.push(chunk)) peer.receive(line);
    });
    const client = typedClient(peer);
    await client.call('initialize', {
      protocolVersion: 1,
      client: { name: 'unagent-acp' },
      capabilities: [],
    });
    return new BridgeAcpBackend(socket, peer, client);
  }

  private dispatch(sessionId: string, update: SessionUpdate): void {
    for (const listener of this.listeners.get(sessionId) ?? []) listener(update);
  }

  private static wireHost(host?: AcpHostOptions) {
    if (host === undefined) return undefined;
    return {
      ...host,
      ...(host.mcpServers === undefined ? {} : { mcpServers: [...host.mcpServers] }),
      ...(host.approval === undefined ? {} : {
        approval: {
          mode: host.approval.mode,
          ...(host.approval.allowTools === undefined ? {} : { allowTools: [...host.approval.allowTools] }),
          ...(host.approval.denyTools === undefined ? {} : { denyTools: [...host.approval.denyTools] }),
          ...(host.approval.sandbox === undefined ? {} : { sandbox: host.approval.sandbox }),
          ...(host.approval.fsScope === undefined ? {} : { fsScope: host.approval.fsScope }),
        },
      }),
    };
  }

  private static toResumed(result: AttachResult, cwd: string): AcpResumedSession {
    return {
      sessionId: result.sessionId,
      cwd,
      // A snapshot means the server omitted old events; do not invent a replay.
      events: result.snapshot === null ? result.events : [],
      contextLimit: result.info?.contextLimit,
    };
  }

  async createSession(cwd: string, host?: AcpHostOptions): Promise<AcpResumedSession> {
    const result = await this.client.call('session.create', { cwd, ...(BridgeAcpBackend.wireHost(host) ?? {}) });
    return BridgeAcpBackend.toResumed(result, cwd);
  }

  async resumeSession(sessionId: string, cwd: string, host?: AcpHostOptions): Promise<AcpResumedSession> {
    const result = await this.client.call('session.resume', {
      sessionId: sessionId as SessionId,
      afterSeq: 0,
      ...(BridgeAcpBackend.wireHost(host) ?? {}),
    });
    return BridgeAcpBackend.toResumed(result, cwd);
  }

  async listSessions(cwd?: string): Promise<SessionSummary[]> {
    const result = await this.client.call('session.list', {
      ...(cwd === undefined ? {} : { cwd }),
    });
    return result.sessions;
  }

  async sessionExists(sessionId: string): Promise<boolean> {
    return (await this.listSessions()).some((summary) => summary.id === sessionId);
  }

  async submit(sessionId: string, text: string, images: AcpImageInput[]): Promise<string> {
    const attachments = [];
    for (const image of images) {
      const put = await this.client.call('attachment.put', {
        sessionId: sessionId as SessionId,
        data: image.data,
        mediaType: image.mediaType,
        ...(image.name === undefined ? {} : { name: image.name }),
      });
      attachments.push({ id: put.attachment.id });
    }
    const result = await this.client.call('turn.submit', {
      sessionId: sessionId as SessionId,
      text,
      ...(attachments.length === 0 ? {} : { attachments }),
    });
    return result.inputId;
  }

  async interrupt(sessionId: string): Promise<boolean> {
    const result = await this.client.call('turn.interrupt', { sessionId: sessionId as SessionId });
    return result.interrupted;
  }

  async approve(
    sessionId: string,
    requestId: string,
    decision: 'allow' | 'deny',
    scope: ApprovalScope,
  ): Promise<void> {
    await this.client.call('approval.respond', {
      sessionId: sessionId as SessionId,
      requestId: requestId as RequestId,
      decision,
      scope,
    });
  }

  subscribeAgentEvents(
    rootSessionId: string,
    listener: (event: { childId: string; event: SessionEvent }) => void,
  ): () => void {
    let set = this.agentListeners.get(rootSessionId);
    if (set === undefined) {
      set = new Set();
      this.agentListeners.set(rootSessionId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set?.size === 0) this.agentListeners.delete(rootSessionId);
    };
  }

  subscribe(sessionId: string, listener: SessionListener): () => void {
    let set = this.listeners.get(sessionId);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set?.size === 0) this.listeners.delete(sessionId);
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.peer.close();
  }
}
