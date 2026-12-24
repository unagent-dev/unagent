import {
  HarnessError,
  type AgentKind,
  type AgentSpec,
  type BackgroundTaskInfo,
  type CallId,
  type JsonValue,
  type SessionId,
  type SubagentSpec,
} from '@unagent/contracts';
import type { Composition } from './catalog.ts';
import { planChild, restrictBackgroundTools, type ChildPlan } from './child-plan.ts';
import type { Session } from './session.ts';
import type { BackgroundTaskRegistry } from './background-tasks.ts';

const violation = (message: string): HarnessError => new HarnessError('contract_violation', message);
const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The narrow slice of AgentTree background orchestration needs; keeps the runner out of tree internals. */
export interface BackgroundTreePort {
  /** Reserves one team slot (MAX_TEAM_AGENTS), synchronously before any await. */
  reserveTeamSlot(parent: Session): { root: SessionId; release: () => void };
  /** Names already used in the team; the set is mutated by `reserveName` during planning. */
  usedTeamNames(root: SessionId): Set<string>;
  /** Tools a composed agent of `parent` may pick from. */
  agentTools(parent: Session, composition: Composition): string[];
  /** The composition a session runs with; a subagent inherits its launcher's. */
  compositionOf(id: SessionId): Composition | null;
  /** Opens the child and starts its first task with the detached signal. */
  launchBackground(
    parent: Session, callId: CallId, plan: ChildPlan, signal: AbortSignal, registered: () => void,
  ): Promise<{ child: Session; first: Promise<string> }>;
  /** Runs the normal tree close path for a child session. */
  closeChild(id: SessionId, by: string, reason: string): Promise<void>;
  sessionOf(id: SessionId): Session | undefined;
  isClosing(id: SessionId): boolean;
}

/**
 * Owns detached background-task orchestration for one AgentTree: starts runs,
 * settles the registry and injects completion/kill peer messages. The registry
 * is the persistence seam; this class is process-local supervision.
 */
export class BackgroundTaskRunner {
  private readonly registry: BackgroundTaskRegistry;
  private readonly port: BackgroundTreePort;

  constructor(registry: BackgroundTaskRegistry, port: BackgroundTreePort) {
    this.registry = registry;
    this.port = port;
  }

  start(
    parent: Session, callId: CallId, spec: SubagentSpec | AgentSpec, args: JsonValue, kind: AgentKind,
  ): Promise<BackgroundTaskInfo> {
    return this.startRun(parent, callId, spec, args, kind);
  }

  private async startRun(
    parent: Session, callId: CallId, spec: SubagentSpec | AgentSpec, args: JsonValue, kind: AgentKind,
  ): Promise<BackgroundTaskInfo> {
    // Both caps are reserved synchronously before any await so parallel launches cannot oversubscribe.
    const slot = this.port.reserveTeamSlot(parent);
    const backgroundSlot = this.registry.reserve(parent.id);
    let plan: ChildPlan;
    try {
      const names = this.port.usedTeamNames(slot.root);
      plan = {
        ...(await this.plan(parent, kind, spec, args, names, (name) => names.add(name))),
        background: true,
      };
      plan.tools = restrictBackgroundTools(plan.tools);
      const controller = new AbortController();
      const { child, first } = await this.port.launchBackground(parent, callId, plan, controller.signal, slot.release);
      const record = this.registry.begin(parent.id, child.id, plan.name, controller);
      await parent.log.append({
        type: 'background/task', taskId: record.id, childSessionId: record.childSessionId, agentName: record.agentName,
        status: record.status, startedAt: record.startedAt, finishedAt: record.finishedAt,
      });
      void first.then(
        (answer) => this.settle(record.id, 'completed', answer),
        (error: unknown) => this.settle(record.id, 'failed', error instanceof Error ? error.message : String(error)),
      );
      return this.registry.view(record);
    } finally {
      backgroundSlot.release();
      slot.release();
    }
  }

  /** Validates and plans the child, mirroring the synchronous spawn/start paths. */
  private async plan(
    parent: Session, kind: AgentKind, spec: SubagentSpec | AgentSpec, args: JsonValue,
    names: ReadonlySet<string>, reserveName: (name: string) => void,
  ): Promise<ChildPlan> {
    if (kind === 'agent') {
      const agentSpec = spec as AgentSpec;
      const approved = (args as { profile?: unknown } | null)?.profile;
      if (agentSpec.profile === undefined || !sameJson(agentSpec.profile, approved)) {
        throw violation('start_agent must run the profile its call was approved for');
      }
      const composition = parent.catalog.resolve(agentSpec.profile);
      return planChild(
        parent, agentSpec, names, composition,
        this.port.agentTools(parent, composition), 'agent', reserveName,
      );
    }
    if ((spec as { profile?: unknown }).profile !== undefined) {
      throw violation('a subagent inherits its launcher; use start_agent to run another composition');
    }
    return planChild(
      parent, spec as SubagentSpec, names, this.port.compositionOf(parent.id), parent.toolNames(), 'subagent', reserveName,
    );
  }

  private settle(id: string, status: 'completed' | 'failed', outcome: string): void {
    const record = this.registry.finish(id, status, status === 'completed' ? { result: outcome } : { error: outcome });
    if (record === undefined) return;
    const parent = this.port.sessionOf(record.parentSessionId);
    void parent?.log.append({
      type: 'background/task', taskId: record.id, childSessionId: record.childSessionId, agentName: record.agentName,
      status: record.status, startedAt: record.startedAt, finishedAt: record.finishedAt,
      ...(record.result === null ? {} : { result: record.result }),
      ...(record.error === null ? {} : { error: record.error }),
    }).catch(() => undefined);
    // A parent that is closed or closing (manager shutdown / agent_close) must not start a fresh turn.
    if (parent === undefined || parent.state === 'closed' || this.port.isClosing(record.parentSessionId)) return;
    void parent.notifyTask({ taskId: id, agentName: record.agentName, status }, outcome).catch(() => undefined);
  }

  async reconcileInterrupted(parent: Session): Promise<void> {
    for (const task of this.registry.listFor(parent.id)) {
      if (task.status !== 'running') continue;
      const error = 'daemon restarted before this background task finished; the run was interrupted';
      const record = this.registry.markInterrupted(task.id, error);
      if (record === undefined) continue;
      await parent.log.append({
        type: 'background/task', taskId: record.id, childSessionId: record.childSessionId, agentName: record.agentName,
        status: 'failed', startedAt: record.startedAt, finishedAt: record.finishedAt, error,
      });
      await parent.notifyTask({ taskId: record.id, agentName: record.agentName, status: 'failed' }, error);
    }
  }

  async kill(parent: Session, id: string, reason?: string): Promise<BackgroundTaskInfo> {
    const record = this.registry.getForParent(id, parent.id);
    const detail = reason?.trim() === '' || reason === undefined ? 'killed by background_task_kill' : `killed by background_task_kill: ${reason}`;
    if (record.status === 'running') {
      this.registry.markKilled(id, detail);
      // Abort the detached run (interrupts the child turn) and run the normal close path.
      record.controller?.abort();
      await this.port.closeChild(record.childSessionId, 'background-kill', detail);
      await parent.log.append({
        type: 'background/task', taskId: record.id, childSessionId: record.childSessionId, agentName: record.agentName,
        status: record.status, startedAt: record.startedAt, finishedAt: record.finishedAt, error: record.error ?? detail,
      });
      if (parent.state !== 'closed' && !this.port.isClosing(parent.id)) {
        void parent.notifyTask({ taskId: id, agentName: record.agentName, status: 'killed' }, detail).catch(() => undefined);
      }
    } else {
      // Already finished: release the open child agent if it is still around.
      await this.port.closeChild(record.childSessionId, 'background-kill', detail);
    }
    return this.registry.view(this.registry.getForParent(id, parent.id));
  }
}
