import {
  HarnessError,
  MAIN_AGENT,
  MAX_TEAM_AGENTS,
  type AgentRef,
  type AgentSpec,
  type CallId,
  type InputMode,
  type ChildInfo,
  type ChildSession,
  type JsonValue,
  type SessionId,
  type SpawnHandle,
  type SubagentSpec,
  type TeamMember,
} from '@unagent/contracts';
import type { Composition, PreparedCatalog } from './catalog.ts';
import type { Session } from './session.ts';
import { runTask } from './agent-task.ts';
import { planChild, type ChildPlan } from './child-plan.ts';
import { BackgroundTaskRegistry } from './background-tasks.ts';
import { BackgroundTaskRunner, type BackgroundTreePort } from './background-runner.ts';
import { SessionGrantBroker } from '../tools/session-grants.ts';
import { Team } from './team.ts';

export { planChild, type ChildPlan };

const violation = (message: string): HarnessError => new HarnessError('contract_violation', message);

/** The mode a launcher's task carries: workflow while the launcher's own turn is one. */
const modeOf = (parent: Session): InputMode | undefined => (parent.workflowMode?.() === true ? 'workflow' : undefined);

export type TreeChange = { type: 'opened' | 'closed'; ref: AgentRef };

interface Node {
  session: Session;
  ref: AgentRef | null;
  children: Map<string, Node>;
}

export interface TreeDeps {
  /** Creates and starts a child session; the tree registers it through `register`. */
  openChild(parent: Session, callId: CallId, plan: ChildPlan): Promise<Session>;
  /** The operator's catalog a child may be composed from. */
  catalog: PreparedCatalog;
  /** What a session runs with; a subagent gets the same. */
  compositionOf(id: SessionId): Composition | null;
  /** Tools of the default profile, the base of every composed agent. */
  baseTools(): string[];
  /** Tools a session runs without; the agents it starts do too. */
  disabledToolsOf(id: SessionId): readonly string[];
  /** Clock for background-task timestamps. */
  now?: () => number;
  /** Maximum detached agent tasks one parent session may run concurrently. */
  backgroundTaskMaxPerSession?: number;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The agents of each team: a top-level session ("main") and every agent below
 * it. An agent stays open after answering until its launcher closes it, the
 * launcher itself closes, or the daemon stops.
 */
export class AgentTree {
  private readonly nodes = new Map<SessionId, Node>();
  private readonly listeners = new Set<(change: TreeChange) => void>();
  /** Names ever used per team; never reused, so the team board and channels stay unambiguous. */
  private readonly used = new Map<SessionId, Set<string>>();
  private readonly teams = new Map<SessionId, Team>();
  /** Agents being started per team: counted against the team size before they are registered. */
  private readonly starting = new Map<SessionId, number>();
  /** Sessions whose close is under way; the node stays registered until its 'closed' change is out. */
  private readonly closing = new Set<SessionId>();
  private readonly deps: TreeDeps;
  /** Process-local detached-task registry, same lifetime as this tree/manager. */
  readonly backgroundTasks: BackgroundTaskRegistry;
  /** Interactive session grants shared by every session in one root team. */
  readonly grants = new SessionGrantBroker();
  private readonly backgroundRunner: BackgroundTaskRunner;

  constructor(deps: TreeDeps) {
    this.deps = deps;
    this.backgroundTasks = new BackgroundTaskRegistry(deps.now, deps.backgroundTaskMaxPerSession);
    const port: BackgroundTreePort = {
      reserveTeamSlot: (parent) => this.reserveSlot(parent),
      usedTeamNames: (root) => this.usedNames(root),
      agentTools: (parent, composition) => this.agentTools(parent, composition),
      compositionOf: (id) => this.deps.compositionOf(id),
      launchBackground: (parent, callId, plan, signal, registered) => this.launchRun(parent, callId, plan, signal, registered),
      closeChild: (id, by, reason) => this.close(id, by, reason),
      sessionOf: (id) => this.session(id),
      isClosing: (id) => this.closing.has(id),
    };
    this.backgroundRunner = new BackgroundTaskRunner(this.backgroundTasks, port);
  }

  register(session: Session, ref: AgentRef | null): void {
    this.nodes.set(session.id, { session, ref, children: new Map() });
    if (ref === null) return;
    this.nodes.get(ref.parentId)?.children.set(ref.name, this.nodes.get(session.id) as Node);
    this.usedNames(this.rootOf(session.id)).add(ref.name);
    this.emit({ type: 'opened', ref });
  }

  refOf(id: SessionId): AgentRef | null {
    return this.nodes.get(id)?.ref ?? null;
  }

  reconcileInterruptedBackgroundTasks(session: Session): Promise<void> {
    return this.backgroundRunner.reconcileInterrupted(session);
  }

  killBackgroundTask(parentId: SessionId, id: string, reason?: string) {
    const parent = this.session(parentId);
    if (parent === undefined) throw new HarnessError('session_not_found', `session ${parentId} does not exist`);
    return this.backgroundRunner.kill(parent, id, reason);
  }

  /** Open agents below `id`, at any depth, parents before their children. */
  descendants(id: SessionId): AgentRef[] {
    const out: AgentRef[] = [];
    for (const child of this.nodes.get(id)?.children.values() ?? []) {
      if (child.ref !== null) out.push(child.ref, ...this.descendants(child.session.id));
    }
    return out;
  }

  /** True when `id` was opened (directly or not) by `ancestor`. */
  isUnder(id: SessionId, ancestor: SessionId): boolean {
    for (let ref = this.refOf(id); ref !== null; ref = this.refOf(ref.parentId)) if (ref.parentId === ancestor) return true;
    return false;
  }

  session(id: SessionId): Session | undefined {
    return this.nodes.get(id)?.session;
  }

  /** Operator direct-command channel to an open descendant; delivery reuses the child FIFO inbox. */
  async sendToChild(rootId: SessionId, agentId: SessionId, text: string) {
    const closing = this.closing.has(agentId);
    const agent = !closing && this.isUnder(agentId, rootId) ? this.session(agentId) : undefined;
    if (agent === undefined) {
      throw new HarnessError(closing ? 'session_closed' : 'session_not_found', `agent ${agentId} is not an open descendant of session ${rootId}`);
    }
    return agent.submit(text, 'local');
  }

  onChange(listener: (change: TreeChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The SpawnHandle given to one call of a team tool; `args` is that call's approved input. */
  handle(parent: Session, callId: CallId, signal: AbortSignal, args: JsonValue = null): SpawnHandle {
    const team = (): ReturnType<Team['handleFor']> => this.team(this.rootOf(parent.id)).handleFor(this.nameOf(parent.id));
    const handle: SpawnHandle = {
      spawn: (spec) => this.spawn(parent, callId, spec, signal),
      start: (spec) => this.start(parent, callId, spec, signal, args),
      list: () => this.list(parent.id),
      get: (nameOrId) => this.child(parent.id, nameOrId, signal),
      catalog: () => parent.catalog.view,
      spawnBackground: (spec) => this.backgroundRunner.start(parent, callId, spec, args, 'subagent'),
      startBackground: (spec) => this.backgroundRunner.start(parent, callId, spec, args, 'agent'),
      backgroundTasks: () => this.backgroundTasks.listFor(parent.id).map((record) => this.backgroundTasks.view(record)),
      backgroundTaskOutput: (id) => this.backgroundTasks.outputForParent(id, parent.id),
      killBackgroundTask: (id, reason) => this.backgroundRunner.kill(parent, id, reason),
      team: undefined as never,
    };
    // Built on first use: most calls never touch the board.
    Object.defineProperty(handle, 'team', { get: team, enumerable: true });
    return handle;
  }

  /** Closes a session's open agents first, deepest first, then the session if it is an agent itself. */
  async close(id: SessionId, by: string, reason: string): Promise<void> {
    const node = this.nodes.get(id);
    if (node === undefined || this.closing.has(id)) return;
    // The node leaves the tree only once its 'closed' change is out, so observers can still
    // resolve the closing agent's ancestry (refOf/isUnder); this flag keeps that window
    // from letting a re-entrant close emit the same change twice.
    this.closing.add(id);
    try {
      for (const child of [...node.children.values()]) await this.close(child.session.id, by, reason);
      if (node.ref === null) {
        this.used.delete(id);
        this.teams.delete(id);
        return;
      }
      this.nodes.get(node.ref.parentId)?.children.delete(node.ref.name);
      await node.session.closeAsSubagent(by, reason);
      this.emit({ type: 'closed', ref: node.ref });
    } finally {
      this.closing.delete(id);
      this.nodes.delete(id);
    }
  }

  rootOf(id: SessionId): SessionId {
    let current = id;
    for (let ref = this.refOf(current); ref !== null; ref = this.refOf(current)) current = ref.parentId;
    return current;
  }

  private nameOf(id: SessionId): string {
    return this.refOf(id)?.name ?? MAIN_AGENT;
  }

  private usedNames(root: SessionId): Set<string> {
    let names = this.used.get(root);
    if (names === undefined) {
      names = new Set();
      this.used.set(root, names);
    }
    return names;
  }

  private idOf(root: SessionId, name: string): SessionId | null {
    if (name === MAIN_AGENT) return root;
    return this.descendants(root).find((ref) => ref.name === name)?.sessionId ?? null;
  }

  private team(root: SessionId): Team {
    let team = this.teams.get(root);
    if (team !== undefined) return team;
    const session = this.nodes.get(root)?.session;
    if (session === undefined) throw violation('this session has no team');
    team = new Team({
      append: (draft) => session.log.append(draft),
      members: () => this.members(root),
      within: (name, ancestor) => {
        const id = this.idOf(root, name);
        const top = this.idOf(root, ancestor);
        return id !== null && top !== null && (id === top || this.isUnder(id, top));
      },
      deliver: (name, text) => {
        const id = this.idOf(root, name);
        const target = id === null ? undefined : this.nodes.get(id)?.session;
        if (target !== undefined && target.state !== 'closed') void target.submit(text, 'peer').catch(() => undefined);
      },
    }, session.log.events);
    this.teams.set(root, team);
    return team;
  }

  private members(root: SessionId): TeamMember[] {
    const state = (id: SessionId): 'idle' | 'running' => (this.nodes.get(id)?.session.state === 'running' ? 'running' : 'idle');
    return [
      { name: MAIN_AGENT, kind: 'main', launcher: null, state: state(root) },
      ...this.descendants(root).map((ref) => ({
        name: ref.name, kind: ref.kind ?? 'subagent', ...(ref.label === undefined ? {} : { label: ref.label }), launcher: this.nameOf(ref.parentId), state: state(ref.sessionId),
      })),
    ];
  }

  /** Holds a team slot until the agent is registered (or fails to start); slots and names are taken before any await. */
  private reserveSlot(parent: Session): { root: SessionId; release: () => void } {
    const root = this.rootOf(parent.id);
    const starting = this.starting.get(root) ?? 0;
    if (this.descendants(root).length + starting >= MAX_TEAM_AGENTS) throw violation(`a team may have at most ${MAX_TEAM_AGENTS} agents open; close one with agent_close first`);
    this.starting.set(root, starting + 1);
    let released = false;
    return {
      root,
      release: () => {
        if (released) return;
        released = true;
        this.starting.set(root, Math.max(0, (this.starting.get(root) ?? 1) - 1));
      },
    };
  }

  /** A subagent: the launcher's model, capabilities and role, and a subset of its tools. */
  private async spawn(parent: Session, callId: CallId, spec: SubagentSpec, signal: AbortSignal): Promise<ChildSession> {
    if ((spec as { profile?: unknown }).profile !== undefined) throw violation('a subagent inherits its launcher; use start_agent to run another composition');
    const slot = this.reserveSlot(parent);
    try {
      const names = this.usedNames(slot.root);
      const plan = await planChild(parent, spec, names, this.deps.compositionOf(parent.id), parent.toolNames(), 'subagent', (name) => names.add(name));
      return await this.launch(parent, callId, plan, signal, slot.release);
    } finally {
      slot.release();
    }
  }

  /** An agent composed from the catalog; widening was approved for this call's input, so the spec must match it. */
  private async start(parent: Session, callId: CallId, spec: AgentSpec, signal: AbortSignal, args: JsonValue): Promise<ChildSession> {
    const approved = (args as { profile?: unknown } | null)?.profile;
    if (spec.profile === undefined || !same(spec.profile, approved)) throw violation('start_agent must run the profile its call was approved for');
    const catalog = parent.catalog;
    const composition = catalog.resolve(spec.profile);
    const slot = this.reserveSlot(parent);
    try {
      const names = this.usedNames(slot.root);
      const plan = await planChild(parent, spec, names, composition, this.agentTools(parent, composition), 'agent', (name) => names.add(name));
      return await this.launch(parent, callId, plan, signal, slot.release);
    } finally {
      slot.release();
    }
  }

  /** What a composed agent may pick from: the default profile's tools plus its composition's, without those its launcher runs without. */
  private agentTools(parent: Session, composition: Composition): string[] {
    const disabled = new Set(this.deps.disabledToolsOf(parent.id));
    return [...this.deps.baseTools(), ...parent.catalog.toolsOf(composition)].filter((name) => !disabled.has(name));
  }

  private async launch(parent: Session, callId: CallId, plan: ChildPlan, signal: AbortSignal, registered: () => void): Promise<ChildSession> {
    const { child, first } = await this.launchRun(parent, callId, plan, signal, registered);
    const handle = this.wrap(child, signal, parent);
    return { ...handle, result: () => first };
  }

  /** Opens the child and starts its first task; the caller owns the returned promise and signal. */
  private async launchRun(
    parent: Session, callId: CallId, plan: ChildPlan, signal: AbortSignal, registered: () => void,
  ): Promise<{ child: Session; first: Promise<string> }> {
    const child = await this.deps.openChild(parent, callId, plan);
    // Registered now: it counts as open, so its slot is no longer a reservation.
    registered();
    // A task from a launcher in a workflow turn runs as a workflow too.
    const first = runTask(child, plan.task, signal, modeOf(parent));
    first.catch(() => undefined);
    return { child, first };
  }

  private list(parentId: SessionId): ChildInfo[] {
    return [...(this.nodes.get(parentId)?.children.values() ?? [])].map((node) => ({
      sessionId: node.session.id,
      name: node.ref?.name ?? '',
      kind: node.ref?.kind ?? 'subagent',
      ...(node.ref?.label === undefined ? {} : { label: node.ref.label }),
      state: node.session.state === 'running' ? 'running' : 'idle',
    }));
  }

  private child(parentId: SessionId, nameOrId: string, signal: AbortSignal): ChildSession {
    const children = [...(this.nodes.get(parentId)?.children.values() ?? [])];
    const node = children.find((entry) => entry.ref?.name === nameOrId || entry.session.id === nameOrId);
    if (node === undefined) {
      const open = children.map((entry) => entry.ref?.name).filter((name) => name !== undefined);
      throw violation(`you have no open agent "${nameOrId}"${open.length === 0 ? '' : `; yours: ${open.join(', ')}`}`);
    }
    return this.wrap(node.session, signal, this.nodes.get(parentId)?.session);
  }

  private wrap(child: Session, signal: AbortSignal, parent: Session | undefined): ChildSession {
    const name = child.subagentName() ?? child.id;
    return {
      sessionId: child.id,
      name,
      result: () => Promise.reject(violation(`agent ${name} has no pending first answer; use agent_send`)),
      send: (task) => runTask(child, task, signal, parent === undefined ? undefined : modeOf(parent)),
      close: (reason = 'closed by its launcher') => this.close(child.id, 'parent', reason),
    };
  }

  private emit(change: TreeChange): void {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch {
        // A broken observer must not break starting or closing.
      }
    }
  }
}
