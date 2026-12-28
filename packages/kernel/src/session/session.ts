import { HarnessError, type BackgroundTaskNotification, type CallId, type ImageAttachment, type InputId, type JsonSchema, type JsonValue, type InputMode, type InputSource, type ModelChoice, type ModelDirectory, type ProcessTaskInfo, type SessionApprovalPolicy, type SessionHostOptions, type SpawnHandle, type SessionId, type SessionInfo, type Workspace } from '@unagent/contracts';
import { runEmit } from '../host/hooks.ts';
import type { PluginEventRegistry } from '../host/profile-check.ts';
import type { Scope } from '../host/scope.ts';
import { newInputId } from '../ids.ts';
import type { EventLog } from '../log/event-log.ts';
import { EMPTY_MOUNTS, type MountRegistry } from '../mounts/registry.ts';
import { MountTable, type MountRef } from '../mounts/table.ts';
import { ToolPipeline, type ScriptHost } from '../tools/pipeline.ts';
import type { ToolDeferral } from '../tools/deferral.ts';
import { createScriptHost } from '../scripts/host.ts';
import { latestPolicy, normalizePolicy, sessionApprovalInfo } from '../tools/session-policy.ts';
import { isWorkflowTurn } from '../scripts/workflow.ts';
import { runTurn } from './turn.ts';
import { resolveTurnOutputSchema } from './structured-output.ts';
import type { SessionGrantBroker } from '../tools/session-grants.ts';
import { createModelSwitcher, createSharedGrants } from './session-init.ts';
import type { ModelSwitcher } from './model-switch.ts';
import { initialPresentation } from './directory.ts';
import type { PreparedCatalog } from './catalog.ts';
import { DEFAULT_SESSION_CONFIG, type SessionConfig } from './config.ts';
import { SteerQueue, acceptSteer, acceptTaskNotification, type SteerResult } from './steer-inbox.ts';

export { DEFAULT_SESSION_CONFIG };
export type { SessionConfig };

import type { SessionState, SessionUpdate } from './session-update.ts';

export interface SessionInit {
  id: SessionId;
  scope: Scope;
  log: EventLog;
  cwd: string;
  workspace: Workspace;
  config: SessionConfig;
  now?: () => number;
  /** 0 for a top-level session; a subagent's child is its parent's depth + 1. */
  depth?: number;
  /** Tools this session may use; undefined means every registered tool. */
  tools?: readonly string[];
  /** Set for subagent sessions: the name the parent gave it. */
  name?: string;
  teamTools?: ReadonlySet<string>;
  /** Risk of a delegation call from its input; see PipelineOptions.spawnRisk. */
  spawnRisk?: (args: JsonValue) => 'low' | 'high';
  /** The SpawnHandle for one call of a delegation tool. */
  spawnHandle?: (callId: CallId, signal: AbortSignal, args: JsonValue) => SpawnHandle;
  /** Plugins this agent may load at runtime, and the kernel tools that load them. */
  mountable?: MountRegistry;
  mountTools?: ReadonlySet<string>;
  /** `[agent] max_script_calls`; null or absent means no limit. */
  maxScriptCalls?: number | null;
  /** The models this session may switch to; absent means it runs the profile's model only. */
  models?: ModelDirectory;
  /** The subagent catalog this session's delegation tools resolve against. */
  catalog: PreparedCatalog;
  /** Shared root-team approval grants. */
  grantBroker?: SessionGrantBroker;
  /** Root session id used to scope shared grants. */
  grantScope?: SessionId;
  /** Name of the profile's model, for `/model` to mark: what the session runs until it switches. */
  defaultModel?: string;
  /** Persisted `[selected_model].reasoning_effort`, adopted only before the session's own switch. */
  initialEffort?: string;
  /** Told after a switch is logged, so the daemon can write model/effort back to settings.toml. */
  onModelChange?: (choice: ModelChoice, effort: string | null | undefined, contextWindow: number) => void; onCompactionRatioChange?: (ratio: number) => void;
  /** Plugin event registry, passed to model steps for compaction salvage writes. */
  pluginEvents?: PluginEventRegistry;
  /** Deferred tool loading, shared with the session's tool_search; absent when every tool is directly visible. */
  deferral?: ToolDeferral;
}

const NO_SPAWN = (): SpawnHandle => {
  throw new HarnessError('contract_violation', 'subagents are not available in this session');
};

/**
 * Session actor. Inputs queue in the inbox; while idle the next turn takes all
 * queued inputs. Interrupt is cooperative through one AbortController per turn.
 */
export class Session {
  readonly id: SessionId;
  readonly cwd: string;
  readonly log: EventLog;
  readonly depth: number;
  /** Subagent catalog resolved for this session (fresh config for new sessions). */
  readonly catalog: PreparedCatalog;
  /** Tools this session may use, or null for every registered tool. */
  readonly allowedTools: readonly string[] | null;
  private readonly init: SessionInit;
  private readonly pipeline: ToolPipeline;
  private readonly mounts: MountTable;
  /** Next-turn inputs, claimed wholesale when a turn starts (historical queue). */
  private readonly inbox: InputId[] = [];
  /** Next-step steers for the active turn, claimed at safe boundaries. */
  readonly steers = new SteerQueue();
  private readonly listeners = new Set<(update: SessionUpdate) => void>();
  private stateValue: SessionState = 'idle';
  private turnAbort: AbortController | undefined;
  private loop: Promise<void> = Promise.resolve();
  private failure: unknown = undefined;
  private approvalPolicyValue: SessionApprovalPolicy | null;
  /** Whether the running turn took an input with mode "workflow". */
  private workflowTurn = false;
  /** Sticky tool presentation; restored from the latest `presentation/changed`. */
  private presentationValue: 'native' | 'code' | 'auto';
  /** The model this session runs and the switch to another one; see model-switch.ts. */
  readonly modelSwitch: ModelSwitcher; /** Session-default output schema, re-supplied by the host on resume. */ private hostOutputSchema?: JsonSchema; private compactionTriggerRatio?: number;

  constructor(init: SessionInit) {
    this.init = init;
    const sharedGrants = createSharedGrants(init);
    this.id = init.id;
    this.cwd = init.cwd;
    this.log = init.log;
    this.depth = init.depth ?? 0;
    this.catalog = init.catalog;
    this.allowedTools = init.tools ?? null;
    // Only a logged user policy is a real override (replayed on resume). The
    // settings-derived mode seed stays separate so info().sessionApproval does
    // not present a fresh baseline as a user change.
    this.approvalPolicyValue = latestPolicy(init.log.events);
    this.presentationValue = initialPresentation(init.log.events, init.config.defaultPresentation); this.compactionTriggerRatio = init.config.compactionTriggerRatio;
    this.modelSwitch = createModelSwitcher(init);
    const store = init.scope.tryGet('pluginStore');
    this.mounts = new MountTable(init.scope, init.mountable ?? EMPTY_MOUNTS, init.log,
      store === undefined ? undefined : { store, createdBy: { sessionId: init.id, agent: init.name ?? 'main' } });
    this.pipeline = new ToolPipeline({
      ...(init.deferral === undefined ? {} : { deferral: init.deferral }),
      scope: init.scope, log: init.log, sessionId: init.id, cwd: init.cwd, workspace: init.workspace,
      approvalTimeoutMs: init.config.approvalTimeoutMs, spillChars: init.config.spillChars, now: init.now ?? Date.now,
      sessionPolicy: () => this.approvalPolicyValue, ...(sharedGrants === undefined ? {} : { sharedGrants }),
      teamTools: init.teamTools ?? new Set(), spawnHandle: init.spawnHandle ?? NO_SPAWN,
      spawnRisk: init.spawnRisk ?? (() => 'low'), mounts: this.mounts, mountTools: init.mountTools ?? new Set(),
      ...this.scriptHost(init),
    });
    init.log.subscribe((event) => {
      runEmit(init.scope, 'session/event', event, () => undefined);
      this.publish({ kind: 'event', event });
    });
    init.workspace.shell.subscribeTasks?.(() => this.publish({ kind: 'processTasks', tasks: this.processTasks() }));
  }

  /** run_script support when the profile has a runner that can run scripts. */
  private scriptHost(init: SessionInit): { scripts?: ScriptHost } {
    const runner = init.scope.tryGet('pluginRunner');
    if (runner?.runScript === undefined) return {};
    return { scripts: createScriptHost({ runner, log: init.log, pipeline: () => this.pipeline, maxCalls: init.maxScriptCalls ?? null }) };
  }

  get state(): SessionState { return this.stateValue; }

  /** A copy of the runtime limits captured when this session was created. */
  get runtimeConfig(): SessionConfig { return { ...this.init.config }; }

  get scope(): Scope {
    return this.init.scope;
  }

  /** Model, approval policy and context limit this session runs with. */
  info(): SessionInfo {
    const model = this.init.scope.tryGet('model');
    const effort = this.modelSwitch.effort();
    return {
      model: model?.displayName ?? model?.id ?? 'none', modelProvider: this.modelSwitch.provider() ?? undefined,
      reasoning: typeof effort === 'string' ? effort : (model?.reasoning ?? null),
      approval: sessionApprovalInfo(this.init.scope.tryGet('approver'), this.approvalPolicyValue?.mode),
      sessionApproval: this.approvalPolicyValue,
      contextLimit: this.modelSwitch.contextLimit(),
      compactionTriggerRatio: this.compactionTriggerRatio,
      presentation: this.presentationValue,
    };
  }

  /** The name its parent gave this subagent session; null for a top-level session. */
  subagentName(): string | null {
    return this.init.name ?? null;
  }

  /** Logs session/closed and closes the session; used when a parent closes its subagent. */
  async closeAsSubagent(by: string, reason: string): Promise<void> {
    if (this.stateValue === 'closed') return;
    this.interrupt();
    await this.loop;
    await this.log.append({ type: 'session/closed', by, reason });
    await this.close();
  }

  /** Names of the tools this session may use. */
  toolNames(): string[] {
    return this.init.scope.get('tools').list().map((tool) => tool.name);
  }

  /** Plugins this agent loaded at runtime, in load order; an agent it starts gets the same. */
  mountedPlugins(): string[] {
    return this.mounts.names();
  }

  /** What this agent loaded, with the approved version of saved plugins. */
  mountRefs(): MountRef[] {
    return this.mounts.refs();
  }

  /** Loads plugins into a new child agent before its first turn; logged as done by the kernel. */
  async inheritMounts(refs: readonly MountRef[]): Promise<void> {
    for (const ref of refs) await this.mounts.load(ref.name, 'kernel:launcher', ref.stored);
  }

  /** The table the kernel's plugin_* tools act on. */
  get mountTable(): MountTable {
    return this.mounts;
  }

  /** Reloads what the log leaves loaded; used on resume, before any turn runs. */
  restoreMounts(): Promise<void> {
    return this.mounts.restore(this.log.events);
  }

  /** Resolves a path inside this session's workspace; rejects paths outside it. */
  resolvePath(path: string): Promise<string> {
    return this.init.workspace.fs.resolve(path);
  }

  /** Starts a child session with the parent's approval override; used by the kernel when a subagent is spawned. */
  async inheritApprovalPolicy(policy: SessionApprovalPolicy | null): Promise<void> {
    if (policy === null) return;
    await this.log.append({ type: 'approval/policy-changed', policy, by: 'kernel:parent' });
    this.approvalPolicyValue = policy;
  }

  /** True while the running turn took a workflow input; agents started now work the same way. */
  workflowMode(): boolean {
    return this.workflowTurn;
  }

  /** Current sticky tool presentation. */
  presentation(): 'native' | 'code' | 'auto' {
    return this.presentationValue;
  }

  /** Logs and applies the tool presentation for subsequent model steps. */
  async setPresentation(presentation: 'native' | 'code' | 'auto', by: string): Promise<void> {
    this.assertOpen();
    if (this.presentationValue === presentation) return;
    await this.log.append({ type: 'presentation/changed', presentation, by });
    this.presentationValue = presentation;
  }

  /** Sets the session's auto-compaction high-water ratio; must be in (0, 1]. */
  async setCompactionTriggerRatio(ratio: number): Promise<void> { this.assertOpen(); if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) throw new HarnessError('contract_violation', 'compaction trigger ratio must be between 0 and 1'); this.compactionTriggerRatio = ratio; this.init.onCompactionRatioChange?.(ratio); }

  /** The user's approval override for this session, or null when the profile policy applies unchanged. */
  approvalPolicy(): SessionApprovalPolicy | null {
    return this.approvalPolicyValue;
  }

  /**
   * Logs and applies an approval override; it takes effect for the next tool
   * call and survives resume. `null` resets it and forgets session-wide allows.
   */
  async setApprovalPolicy(policy: SessionApprovalPolicy | null, by: string): Promise<void> {
    this.assertOpen();
    // A child may never be looser than its parent, so its approval is fixed at spawn.
    if (this.depth > 0) throw new HarnessError('contract_violation', 'approval of a subagent session follows its parent and cannot be changed');
    const next = policy === null ? null : normalizePolicy(policy);
    await this.log.append({ type: 'approval/policy-changed', policy: next, by });
    this.approvalPolicyValue = next;
    if (next === null) this.pipeline.resetSessionAllows();
  }

  /** The models this session may switch to; empty when the daemon configured none. */
  models(): readonly ModelChoice[] {
    return this.modelSwitch.list();
  }

  /** Refreshes the shared model directory before `/model` opens. */
  async refreshModels(): Promise<void> { await this.modelSwitch.refresh(); }

  /** The model this session runs now; after resume, what its log says it last switched to. */
  modelName(): string {
    return this.modelSwitch.name();
  }

  /** The thinking-effort override chosen for the current model, if any. */
  reasoningEffort(): string | null | undefined {
    return this.modelSwitch.effort();
  }

  /**
   * Switches the model (and optionally its thinking effort), logging
   * `model/changed`; during a turn it waits for the next boundary so one
   * assistant message never mixes two providers.
   */
  async setModel(name: string, by: string, effort?: string | null, contextWindow?: number): Promise<'now' | 'next-turn'> {
    this.assertOpen();
    // A subagent runs the model its launcher composed for it, and may own `model` already.
    if (this.depth > 0) throw new HarnessError('contract_violation', 'the model of a subagent session follows its launcher and cannot be changed');
    return this.modelSwitch.set(name, by, this.stateValue === 'running', effort, contextWindow);
  }

  /** Restores the model from the log on resume; the manager closes the session when it is gone. */
  async restoreModel(): Promise<void> {
    await this.modelSwitch.restore();
  }

  /** Applies ephemeral host model/effort/schema at launch; logged models win on resume. */
  applyHostControls(host?: SessionHostOptions): Promise<void> { this.hostOutputSchema = host?.outputSchema; return this.modelSwitch.applyHostOptions(host, this.depth); }

  subscribe(listener: (update: SessionUpdate) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async submit(text: string, source: InputSource, mode?: InputMode, options: { outputSchema?: JsonSchema; attachments?: readonly ImageAttachment[] } = {}): Promise<InputId> {
    this.assertOpen(); const inputId = newInputId();
    await this.log.append({ type: 'input/accepted', inputId, text, source, ...(mode === undefined ? {} : { mode }), ...(options.outputSchema === undefined ? {} : { outputSchema: options.outputSchema }), ...(options.attachments === undefined || options.attachments.length === 0 ? {} : { attachments: options.attachments }) });
    this.enqueue([inputId]); return inputId;
  }

  /** Mid-turn steer; routing and durable idempotency live in {@link acceptSteer}. */
  steer(text: string, source: InputSource, options: { clientMessageId?: string; attachments?: readonly ImageAttachment[] } = {}): Promise<SteerResult> {
    return acceptSteer(this, text, source, options);
  }

  /** Internal only: clients cannot submit runtime notification metadata. */
  notifyTask(notification: BackgroundTaskNotification, text: string): Promise<void> { return acceptTaskNotification(this, notification, text); }

  processTasks = (): ProcessTaskInfo[] => this.init.workspace.shell.tasks?.() ?? [];
  peekProcessTask = (id: string): string => this.init.workspace.shell.peekTask?.(id) ?? '';
  readProcessTaskOutput = (id: string): { output: string; logPath: string | null } =>
    this.init.workspace.shell.readTaskOutput?.(id) ?? { output: this.peekProcessTask(id), logPath: null };
  killProcessTask = (id: string): void => this.init.workspace.shell.killTask?.(id);

  /** True while a turn is active and its abort controller has not fired. */
  isTurnActive(): boolean { return this.stateValue === 'running' && this.turnAbort !== undefined && !this.turnAbort.signal.aborted; }

  /** Re-queues inputs recovered from the log (accepted but never consumed). */
  enqueue(inputIds: InputId[]): void {
    this.assertOpen();
    this.inbox.push(...inputIds);
    if (this.stateValue === 'idle' && this.inbox.length > 0) this.startLoop();
  }

  /** Returns false when there is no running turn. */
  interrupt(): boolean {
    if (this.turnAbort === undefined || this.turnAbort.signal.aborted) return false;
    this.turnAbort.abort();
    return true;
  }

  /** Resolves when the inbox is drained and no turn is running. */
  whenIdle(): Promise<void> {
    return this.loop;
  }

  async close(): Promise<void> {
    if (this.stateValue === 'closed') return;
    this.interrupt();
    await this.loop;
    this.stateValue = 'closed';
    // Background commands belong to the session; none outlive it.
    this.init.workspace.shell.killAll?.();
    await this.log.close();
    await this.init.scope.dispose();
  }

  private startLoop(): void {
    this.stateValue = 'running';
    this.loop = this.drain().catch((error: unknown) => {
      // The log is no longer trustworthy; stop accepting work and surface it.
      this.failure = error; this.stateValue = 'closed';
    });
  }

  private async drain(): Promise<void> {
    while (this.inbox.length > 0) {
      const inputIds = this.inbox.splice(0);
      // A loop or context chosen during the previous turn takes over now, never mid-turn.
      await this.mounts.applyPending();
      // The mode comes from the logged inputs, so a resumed turn gets the same guidance.
      this.workflowTurn = isWorkflowTurn(this.log.events, inputIds);
      this.turnAbort = new AbortController();
      await runTurn({
        scope: this.init.scope, log: this.log, pipeline: this.pipeline, cwd: this.cwd,
        maxContextTokens: this.modelSwitch.contextLimit(),
        signal: this.turnAbort.signal, onDelta: (turnId, text) => this.publish({ kind: 'delta', turnId, text }),
        onReasoning: (turnId, text) => this.publish({ kind: 'reasoning', turnId, text }),
        sessionPolicy: () => this.approvalPolicyValue,
        reasoningEffort: () => this.modelSwitch.effort(),
        workflowMode: () => this.workflowTurn,
        collaborativeAgents: () =>
          this.catalog.view.models.length + this.catalog.view.capabilities.length + this.catalog.view.presets.length > 0,
        presentation: () => this.presentationValue,
        deferral: this.pipeline.deferral,
        pluginSettings: () => this.init.config.pluginSettings ?? {},
        scriptHintEvery: this.init.config.scriptHintEvery,
        ...(this.init.config.maxSteps === undefined ? {} : { maxSteps: this.init.config.maxSteps }),
        compactionTriggerRatio: () => this.compactionTriggerRatio,
        ...(this.init.pluginEvents === undefined ? {} : { pluginEvents: this.init.pluginEvents }),
        onCompactProgress: (turnId, progress) => this.publish({ kind: 'compact', turnId, progress }),
        claimSteerBatch: () => this.steers.claim(),
        steerEnvelope: () => this.init.config.steerEnvelope !== false,
        outputSchema: resolveTurnOutputSchema(this.log.events, inputIds, this.hostOutputSchema),
      }, inputIds);
      this.turnAbort = undefined; this.workflowTurn = false;
      // Steers too late for this turn are parked in the next-turn inbox; the
      // drain loop continues with them (D1: never silently drop a steer).
      this.steers.flushInto(this.inbox);
      // A model chosen during the turn takes over at its boundary, before the next one starts.
      await this.modelSwitch.applyPending();
    }
    // The last inbox check and idle transition are synchronous; a completion
    // arriving during the preceding await is already visible to the loop check.
    this.stateValue = 'idle';
  }

  publish(update: SessionUpdate): void {
    for (const listener of this.listeners) {
      try {
        listener(update);
      } catch {
        // A broken subscriber must not stop the session; transports handle their own errors.
      }
    }
  }

  assertOpen(): void {
    if (this.stateValue === 'closed') {
      throw new HarnessError('session_closed', `session ${this.id} is closed`, { cause: this.failure });
    }
  }
}

