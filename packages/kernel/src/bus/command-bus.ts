import { HarnessError, type ApprovalScope, type CommandInfo, type CommandResult, type ImageAttachment, type InputId, type JsonSchema, type RequestId, type SessionHandle, type SessionHostOptions, type SessionId, type UserInputDecision } from '@unagent/contracts';
import { appendPluginEvent } from '../host/plugin-events.ts';
import type { PluginEventRegistry } from '../host/profile-check.ts';
import type { Scope } from '../host/scope.ts';
import type { SessionManager } from '../session/manager.ts';
import type { Session } from '../session/session.ts';
import type { SteerResult } from '../session/steer-inbox.ts';

export type Grant = 'session.read' | 'session.command' | 'session.approve' | 'device.create' | 'device.admin';
export const ALL_GRANTS: readonly Grant[] = ['session.read', 'session.command', 'session.approve', 'device.create', 'device.admin'];

export interface Principal {
  id: string;
  grants: ReadonlySet<Grant>;
}

/** Same-user local client (the unix socket is 0600), holding every grant. */
export const localPrincipal = (id: string): Principal => ({ id, grants: new Set(ALL_GRANTS) });

/** Single entry point for commands from any client; checks grants before acting. */
export class CommandBus {
  private readonly sessions: SessionManager;
  private readonly profile: Scope;
  private readonly events: PluginEventRegistry;

  constructor(sessions: SessionManager, profile: Scope, events: PluginEventRegistry) {
    this.sessions = sessions;
    this.profile = profile;
    this.events = events;
  }

  create(principal: Principal, cwd: string, host?: SessionHostOptions): Promise<Session> {
    this.require(principal, 'device.create');
    return this.sessions.create({ cwd, ...(host === undefined ? {} : { host }) });
  }

  read(principal: Principal, sessionId: SessionId): Session {
    this.require(principal, 'session.read');
    return this.sessions.require(sessionId);
  }

  /** Loads (and recovers) a stored session, or returns the live one. */
  async resume(principal: Principal, sessionId: SessionId, host?: SessionHostOptions): Promise<Session> {
    this.require(principal, 'session.read');
    return (await this.sessions.resume(sessionId, host)).session;
  }

  submit(
    principal: Principal,
    sessionId: SessionId,
    text: string,
    options: { outputSchema?: JsonSchema; attachments?: readonly ImageAttachment[] } = {},
  ): Promise<InputId> {
    this.require(principal, 'session.command');
    return this.sessions.require(sessionId).submit(text, 'local', undefined, options);
  }

  /** Mid-turn steer with durable client idempotency; see Session.steer. */
  steer(
    principal: Principal,
    sessionId: SessionId,
    text: string,
    options: { clientMessageId?: string; attachments?: readonly ImageAttachment[] } = {},
  ): Promise<SteerResult> {
    this.require(principal, 'session.command');
    return this.sessions.require(sessionId).steer(text, 'local', options);
  }

  /** Sends an operator message to an open subagent/collaborator below `rootId`. */
  submitToAgent(principal: Principal, rootId: SessionId, agentId: SessionId, text: string): Promise<InputId> {
    this.require(principal, 'session.command');
    this.sessions.require(rootId);
    return this.sessions.tree.sendToChild(rootId, agentId, text);
  }

  interrupt(principal: Principal, sessionId: SessionId): boolean {
    this.require(principal, 'session.command');
    return this.sessions.require(sessionId).interrupt();
  }

  /** Slash commands available in this session's scope. */
  listCommands(principal: Principal, sessionId: SessionId): CommandInfo[] {
    this.require(principal, 'session.read');
    return this.sessions.require(sessionId).scope.get('commands').list().map((command) => ({
      name: command.name,
      description: command.description,
      aliases: [...(command.aliases ?? [])],
      ...(command.argumentHint === undefined ? {} : { argumentHint: command.argumentHint }),
      ...(command.selection === undefined ? {} : { selection: command.selection }),
    }));
  }

  /** Runs a slash command by name or alias; `name` is given without the leading slash. */
  async runCommand(principal: Principal, sessionId: SessionId, name: string, args: string): Promise<CommandResult> {
    this.require(principal, 'session.command');
    const session = this.sessions.require(sessionId);
    const command = session.scope.get('commands').get(name);
    if (command === undefined) throw new HarnessError('command_not_found', `unknown command /${name}`);
    const handle = this.sessionHandle(principal, session, command.owner ?? '');
    try {
      return await command.run({
        sessionId,
        args: args.trim(),
        session: handle.handle,
        reportProgress: (progress) => session.publish({ kind: 'compact', progress }),
      });
    } finally {
      handle.revoke();
    }
  }

  /** A handle valid only while one command runs; every change goes through the session and is logged. */
  private sessionHandle(principal: Principal, session: Session, owner: string): { handle: SessionHandle; revoke: () => void } {
    const end = new AbortController();
    const live = (): void => {
      if (end.signal.aborted) throw new HarnessError('handle_revoked', 'the command has returned; its session handle no longer works');
    };
    const methods: SessionHandle = {
      sessionId: session.id,
      signal: end.signal,
      events: () => {
        live();
        return session.log.events;
      },
      approvalPolicy: () => {
        live();
        return session.approvalPolicy();
      },
      setApprovalPolicy: async (policy) => {
        live();
        this.require(principal, 'session.approve');
        await session.setApprovalPolicy(policy, principal.id);
      },
      models: () => {
        live();
        return session.models();
      },
      refreshModels: async () => {
        live();
        await session.refreshModels();
      },
      syncModels: async () => {
        live();
        await session.modelSwitch.sync();
      },
      modelProviderStatuses: async () => {
        live();
        return session.modelSwitch.providerStatuses();
      },
      refreshModelProvider: async (name: string) => {
        live();
        this.require(principal, 'session.command');
        return session.modelSwitch.refreshProvider(name);
      },
      model: () => {
        live();
        return session.modelName();
      },
      reasoningEffort: () => {
        live();
        return session.reasoningEffort();
      },
      setModel: async (name, effort, contextWindow) => {
        live();
        this.require(principal, 'session.command');
        return session.setModel(name, principal.id, effort, contextWindow);
      },
      autoCompactTokens: () => {
        live();
        return session.contextLimit.cap ?? null;
      },
      contextLimit: () => {
        live();
        return session.contextLimit.value;
      },
      setAutoCompactTokens: async (tokens) => {
        live();
        this.require(principal, 'session.command');
        const { persisted } = await this.sessions.setAutoCompactTokens(tokens);
        return { persisted, limit: session.contextLimit.value, overLimit: session.contextLimit.isOverLimit() };
      },
      presentation: () => {
        live();
        return session.presentation();
      },
      setPresentation: async (presentation) => {
        live();
        this.require(principal, 'session.command');
        await session.setPresentation(presentation, principal.id);
      },
      setCompactionTriggerRatio: async (ratio) => {
        live();
        this.require(principal, 'session.command');
        await session.setCompactionTriggerRatio(ratio);
      },
      submit: async (text, mode) => {
        live();
        this.require(principal, 'session.command');
        await session.submit(text, 'local', mode);
      },
      appendEvent: async (name, payload) => {
        live();
        await appendPluginEvent(session.log, session.scope, this.events, owner, name, payload);
      },
    };
    return { handle: Object.freeze(methods), revoke: () => end.abort() };
  }

  /** Turns running across all loaded sessions. */
  status(principal: Principal): { activeTurns: number; sessions: number } {
    this.require(principal, 'session.read');
    return this.sessions.counts();
  }

  /**
   * Checks the admin grant and that no turn is running; the caller performs
   * the actual shutdown. `force` interrupts running turns: their logs recover
   * as interrupted on the next start, so an operator may override the guard.
   */
  canShutdown(principal: Principal, options: { force?: boolean } = {}): { accepted: boolean; activeTurns: number } {
    this.require(principal, 'device.admin');
    const { activeTurns } = this.sessions.counts();
    return { accepted: options.force === true || activeTurns === 0, activeTurns };
  }

  /** First responder wins; a late or unknown response is rejected with approval_not_pending. */
  approve(principal: Principal, sessionId: SessionId, requestId: RequestId, decision: 'allow' | 'deny', scope: ApprovalScope): void {
    this.require(principal, 'session.approve');
    this.sessions.require(sessionId);
    const inbox = this.profile.tryGet('approvalInbox');
    if (inbox === undefined || !inbox.respond(sessionId, requestId, { decision, scope, by: principal.id })) {
      throw new HarnessError('approval_not_pending', `approval ${requestId} is not pending`);
    }
  }

  /** Answers an ask_human/user-input request. First responder wins. */
  answerUserInput(principal: Principal, sessionId: SessionId, requestId: RequestId, decision: UserInputDecision): void {
    this.require(principal, 'session.approve');
    this.sessions.require(sessionId);
    const inbox = this.profile.tryGet('userInputInbox');
    if (inbox === undefined || !inbox.respond(sessionId, requestId, { ...decision, by: principal.id })) {
      throw new HarnessError('user_input_not_pending', `user input request ${requestId} is not pending`);
    }
  }

  private require(principal: Principal, grant: Grant): void {
    if (!principal.grants.has(grant)) throw new HarnessError('unauthorized', `${principal.id} lacks ${grant}`);
  }
}
