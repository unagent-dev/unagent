import { isAbsolute } from 'node:path';
import { asCallId, asSessionId, projectAgentProgress, type SessionId, type AgentRef, type AgentStatus } from '@unagent/contracts';
import { projectSnapshot, type Kernel, type Principal, type Session } from '@unagent/kernel';
import type { AttachmentRegistry } from './attachments.ts';
import {
  PROTOCOL_VERSION,
  RpcError,
  SUPPORTED_VERSIONS,
  paramsObject,
  readEnum,
  readInteger,
  readRequestId,
  readSessionHostOptions,
  readSessionId,
  readSteerParams,
  readString,
  readTurnSubmitParams,
  readUserInputDecision,
  type AttachResult,
  type Capability,
  type RpcPeer,
  type ServerInfo,
} from '@unagent/protocol';
import type { SetupController } from './setup.ts';
import { beginUpgrade } from './upgrade.ts';
import type { SessionAttachmentRegistry } from './attachment-store.ts';
import { putAttachment, resolveTurnAttachments } from './attachment-rpc.ts';
import { assertOutputSchemaCompilable } from './output-schema-check.ts';

export const SERVER_CAPABILITIES: Capability[] = ['session.resume', 'session.resync', 'session.options', 'session.hostControls', 'turn.steer', 'turn.outputSchema', 'image-attachments', 'session.steer', 'approval.multi-client', 'user-input', 'daemon.control', 'commands', 'agent.send'];

/** What the process that owns the server lets clients see and do. */
export interface DaemonControl {
  info: ServerInfo;
  /** Called after an accepted daemon.shutdown reply has been sent. */
  shutdown(reason: string): void;
  /** `setup` serves the first-run wizard and rejects ordinary session methods. */
  mode?: 'normal' | 'setup';
  setup?: SetupController;
}

export const DEFAULT_CONTROL: DaemonControl = { info: { name: 'unagent-daemon' }, shutdown: () => undefined, mode: 'normal' };

/** A client further behind than this gets a snapshot instead of an event replay. */
export const RESYNC_THRESHOLD = 1_000;

/** One client connection: protocol methods mapped onto the kernel command bus. */
export class ClientConnection {
  private readonly kernel: Kernel;
  private readonly peer: RpcPeer;
  private readonly principal: Principal;
  private readonly subscriptions = new Map<SessionId, () => void>();
  /** Subagent sessions whose events are relayed, keyed by subagent id, with the attached session they belong to. */
  private readonly relays = new Map<SessionId, { root: SessionId; unsubscribe: () => void }>();
  private treeUnsubscribe: (() => void) | undefined;
  private readonly control: DaemonControl;
  private initialized = false;
  private readonly connectionId?: number;
  private readonly attachments?: AttachmentRegistry;
  private readonly imageAttachments?: SessionAttachmentRegistry;

  constructor(
    kernel: Kernel,
    peer: RpcPeer,
    principal: Principal,
    control: DaemonControl = DEFAULT_CONTROL,
    connectionId?: number,
    attachments?: AttachmentRegistry,
    imageAttachments?: SessionAttachmentRegistry,
  ) {
    this.kernel = kernel;
    this.peer = peer;
    this.principal = principal;
    this.control = control;
    this.connectionId = connectionId;
    this.attachments = attachments;
    this.imageAttachments = imageAttachments;
    peer.onRequest = (method, params) => this.handle(method, params);
  }

  close(): void {
    if (this.connectionId !== undefined) this.attachments?.detachConnection(this.connectionId);
    for (const unsubscribe of this.subscriptions.values()) unsubscribe();
    this.subscriptions.clear();
    for (const relay of this.relays.values()) relay.unsubscribe();
    this.relays.clear();
    this.treeUnsubscribe?.();
    this.peer.close();
  }

  protected attach(session: Session, afterSeq: number, forceSnapshot = false): AttachResult {
    if (!this.subscriptions.has(session.id)) {
      const unsubscribe = session.subscribe((update) => {
        if (update.kind === 'event') this.peer.notify('session.event', { sessionId: session.id, event: update.event });
        else if (update.kind === 'delta') this.peer.notify('session.delta', { sessionId: session.id, turnId: update.turnId, text: update.text });
        else if (update.kind === 'compact') this.peer.notify('session.compact', { sessionId: session.id, ...(update.turnId === undefined ? {} : { turnId: update.turnId }), progress: update.progress });
        else this.peer.notify('session.reasoning', { sessionId: session.id, turnId: update.turnId, text: update.text });
      });
      this.subscriptions.set(session.id, unsubscribe);
      if (this.connectionId !== undefined) this.attachments?.attach(this.connectionId, session.id);
      this.watchSubagents(session.id);
    }
    const state = session.state === 'running' ? 'running' : 'idle';
    const lastSeq = session.log.lastSeq;
    const info = session.info();
    const subagents = this.subagentStatus(session.id);
    if (forceSnapshot || lastSeq - afterSeq > RESYNC_THRESHOLD) {
      return { sessionId: session.id, state, lastSeq, events: [], snapshot: projectSnapshot(session.log.events, state), info, subagents };
    }
    return { sessionId: session.id, state, lastSeq, events: session.log.events.filter((event) => event.seq > afterSeq), snapshot: null, info, subagents };
  }

  /** Relays events of every subagent below `root`, now and as they open, so the user can follow and approve them. */
  private watchSubagents(root: SessionId): void {
    const { tree } = this.kernel.sessions;
    for (const ref of tree.descendants(root)) this.relay(root, ref);
    if (this.treeUnsubscribe !== undefined) return;
    this.treeUnsubscribe = tree.onChange((change) => {
      for (const attached of this.subscriptions.keys()) {
        if (!this.underAttached(change.ref, attached)) continue;
        if (change.type === 'opened') this.relay(attached, change.ref);
        this.peer.notify('agent.changed', { sessionId: attached, change: change.type, subagent: change.ref });
        if (change.type === 'closed') this.unrelay(change.ref.sessionId);
      }
    });
  }

  /**
   * True when the changed agent belongs to the attached session. Resolved from the ref
   * chain, whose remaining ancestors tree.refOf() still has, instead of tree.isUnder():
   * a 'closed' change is emitted as the agent leaves the tree, and asking isUnder()
   * about that leaf would hide the close from the client that shows its row.
   */
  private underAttached(ref: AgentRef, attached: SessionId): boolean {
    const { tree } = this.kernel.sessions;
    for (let current: AgentRef | null = ref; current !== null; current = tree.refOf(current.parentId)) {
      if (current.parentId === attached) return true;
    }
    return false;
  }

  private relay(root: SessionId, ref: AgentRef): void {
    const child = this.kernel.sessions.tree.session(ref.sessionId);
    if (child === undefined || this.relays.has(ref.sessionId)) return;
    const unsubscribe = child.log.subscribe((event) => this.peer.notify('agent.event', { sessionId: root, subagent: ref, event }));
    this.relays.set(ref.sessionId, { root, unsubscribe });
  }

  private unrelay(id: SessionId): void {
    this.relays.get(id)?.unsubscribe();
    this.relays.delete(id);
  }

  private subagentStatus(root: SessionId): AgentStatus[] {
    const { tree } = this.kernel.sessions;
    return tree.descendants(root).flatMap((ref) => {
      const child = tree.session(ref.sessionId);
      if (child === undefined) return [];
      const state = child.state === 'running' ? 'running' : 'idle';
      const snapshot = projectSnapshot(child.log.events, state);
      return [{ subagent: ref, state, pendingApprovals: snapshot.pendingApprovals, pendingUserInputs: snapshot.pendingUserInputs, progress: projectAgentProgress(child.log.events) }];
    });
  }

  /** One entry per protocol method; `params` has already been checked to be an object. */
  private readonly methods: Record<string, (params: Record<string, unknown>) => unknown> = {
    'session.create': async (params) => {
      const cwd = readString(params, 'cwd');
      if (!isAbsolute(cwd)) throw new RpcError('invalid_params', '"cwd" must be an absolute path');
      const host = readSessionHostOptions(params);
      assertOutputSchemaCompilable(this.kernel, host?.outputSchema);
      return this.attach(await this.kernel.bus.create(this.principal, cwd, host), 0);
    },
    'session.attach': (params) => this.attach(this.kernel.bus.read(this.principal, readSessionId(params)), readInteger(params, 'afterSeq', 0)),
    'session.resume': async (params) => {
      const host = readSessionHostOptions(params);
      assertOutputSchemaCompilable(this.kernel, host?.outputSchema);
      return this.attach(await this.kernel.bus.resume(this.principal, readSessionId(params), host), readInteger(params, 'afterSeq', 0));
    },
    'session.resync': (params) => this.attach(this.kernel.bus.read(this.principal, readSessionId(params)), 0, true),
    'session.list': async (params) => {
      const sessions = await this.kernel.profile.get('store').summaries();
      const cwd = typeof params.cwd === 'string' && params.cwd !== '' ? params.cwd : undefined;
      return { sessions: cwd === undefined ? sessions : sessions.filter((summary) => summary.cwd === cwd) };
    },
    'turn.submit': async (params) => {
      const { sessionId, text, delivery, clientMessageId, outputSchema, attachments: attachmentRefs } = readTurnSubmitParams(params);
      assertOutputSchemaCompilable(this.kernel, outputSchema);
      const attachments = resolveTurnAttachments(this.imageAttachments, sessionId, attachmentRefs);
      if (delivery === 'steer') {
        const result = await this.kernel.bus.steer(
          this.principal,
          sessionId,
          text,
          {
            ...(clientMessageId === undefined ? {} : { clientMessageId }),
            ...(attachments === undefined ? {} : { attachments }),
          },
        );
        return { inputId: result.inputId, delivery: 'steer' as const, disposition: result.disposition };
      }
      const inputId = await this.kernel.bus.submit(
        this.principal,
        sessionId,
        text,
        {
          ...(outputSchema === undefined ? {} : { outputSchema }),
          ...(attachments === undefined ? {} : { attachments }),
        },
      );
      return { inputId, delivery: 'followUp' as const };
    },
    'attachment.put': (params) => putAttachment(this.kernel, this.principal, this.imageAttachments, params),
    'turn.steer': async (params) => {
      const { sessionId, text, clientMessageId } = readSteerParams(params);
      return this.kernel.bus.steer(this.principal, sessionId, text, clientMessageId === undefined ? {} : { clientMessageId });
    },
    'turn.interrupt': (params) => ({ interrupted: this.kernel.bus.interrupt(this.principal, readSessionId(params)) }),
    'command.list': (params) => ({ commands: this.kernel.bus.listCommands(this.principal, readSessionId(params)) }),
    'command.run': (params) =>
      this.kernel.bus.runCommand(this.principal, readSessionId(params), readString(params, 'name'), typeof params.args === 'string' ? params.args : ''),
    'daemon.status': () => ({
      ...this.kernel.bus.status(this.principal),
      attachedClients: this.attachments?.clientCount ?? 0,
    }),
    'setup.status': () => this.requireSetupController().status(),
    'setup.test': (params) => this.requireSetupController().test(params.draft),
    'setup.save': (params) => this.requireSetupController().save(params.draft),
    'server.beginUpgrade': (params) => beginUpgrade(this.peer, this.control, params),
    'daemon.shutdown': (params) => {
      const attachedClients = this.attachments?.clientCount ?? 0;
      // A non-forced request from a short-lived launcher must not kick live TUIs.
      if (params.force !== true && attachedClients > 0) {
        return { accepted: false, activeTurns: this.kernel.bus.status(this.principal).activeTurns, attachedClients };
      }
      const result = this.kernel.bus.canShutdown(this.principal);
      const reason = typeof params.reason === 'string' ? params.reason : 'client request';
      // Let the reply reach the client before the socket closes.
      if (result.accepted) setTimeout(() => this.control.shutdown(reason), 20);
      return { ...result, attachedClients };
    },
    'agent.history': (params) => {
      const root = this.kernel.bus.read(this.principal, readSessionId(params));
      const agentId = asSessionId(readString(params, 'agentId'));
      const { tree } = this.kernel.sessions;
      const agent = tree.isUnder(agentId, root.id) ? tree.session(agentId) : undefined;
      if (agent === undefined) throw new RpcError('invalid_params', `no open agent ${agentId} below session ${root.id}`);
      return { events: [...agent.log.events] };
    },
    'agent.send': async (params) => {
      const rootId = readSessionId(params);
      const agentId = asSessionId(readString(params, 'agentId'));
      const text = readString(params, 'text');
      const inputId = await this.kernel.bus.submitToAgent(this.principal, rootId, agentId, text);
      return { inputId };
    },
    'session.tool': (params) => {
      const session = this.kernel.bus.read(this.principal, readSessionId(params));
      const callId = asCallId(readString(params, 'callId'));
      const events = session.log.events;
      const requested = events.find(
        (event) => event.type === 'tool/requested' && event.callId === callId,
      );
      if (requested === undefined) {
        throw new RpcError('invalid_params', `no tool call ${callId} in session ${session.id}`);
      }
      const result =
        [...events]
          .reverse()
          .find((event) => event.type === 'tool/result' && event.callId === callId) ?? null;
      return { requested, result };
    },
    'approval.respond': (params) => {
      this.kernel.bus.approve(
        this.principal,
        readSessionId(params),
        readRequestId(params),
        readEnum(params, 'decision', ['allow', 'deny'] as const),
        readEnum(params, 'scope', ['once', 'session'] as const),
      );
      return { accepted: true };
    },
    'userInput.respond': (params) => {
      this.kernel.bus.answerUserInput(
        this.principal,
        readSessionId(params),
        readRequestId(params),
        readUserInputDecision(params),
      );
      return { accepted: true };
    },
  };

  private requireSetupController(): SetupController {
    if (this.control.mode !== 'setup' || this.control.setup === undefined) {
      throw new RpcError('method_not_found', 'setup methods are only available while the daemon is in setup mode');
    }
    return this.control.setup;
  }

  protected async handle(method: string, raw: unknown): Promise<unknown> {
    if (method === 'initialize') return this.initialize(paramsObject(raw));
    if (!this.initialized) throw new RpcError('not_initialized', 'call initialize first');
    if (method.startsWith('setup.')) {
      const run = Object.hasOwn(this.methods, method) ? this.methods[method] : undefined;
      if (run === undefined) throw new RpcError('method_not_found', `unknown method ${method}`);
      return run(paramsObject(raw));
    }
    if (this.control.mode === 'setup' && method !== 'daemon.shutdown') {
      throw new RpcError('setup_required', 'The daemon is waiting for first-run model setup; complete setup and restart');
    }
    const run = Object.hasOwn(this.methods, method) ? this.methods[method] : undefined;
    if (run === undefined) throw new RpcError('method_not_found', `unknown method ${method}`);
    return run(paramsObject(raw));
  }

  private initialize(params: Record<string, unknown>): unknown {
    const version = readInteger(params, 'protocolVersion');
    if (!SUPPORTED_VERSIONS.includes(version)) {
      throw new RpcError('version_unsupported', `protocol v${version} is not supported; server speaks ${SUPPORTED_VERSIONS.join(', ')}`);
    }
    this.initialized = true;
    const setupMode = this.control.mode === 'setup';
    return {
      protocolVersion: PROTOCOL_VERSION,
      server: this.control.info,
      capabilities: setupMode ? ['setup', 'daemon.control'] : SERVER_CAPABILITIES,
      ...(setupMode ? { setupRequired: true } : {}),
    };
  }
}
