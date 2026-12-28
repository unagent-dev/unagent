import type { ApprovalGuard, CallId, ExecContext, ShellCapability, Risk, SessionApprovalPolicy, SessionId, SpawnHandle, ToolCall, ToolDefinition, ToolResult, TurnId, Workspace } from '@unagent/contracts';
import { runWaterfall } from '../host/hooks.ts';
import type { Scope } from '../host/scope.ts';
import type { EventLog } from '../log/event-log.ts';
import type { MountTable } from '../mounts/table.ts';
import { PLUGIN_CALL, PLUGIN_LOAD } from '../mounts/tools.ts';
import { RUN_SCRIPT } from '../scripts/tool.ts';
import { requestApproval } from './approval.ts';
import { criticalGuardForCommand } from './critical-command.ts';
import { isolationForMode } from './session-policy.ts';
import { requestUserInput } from './user-input.ts';
import { readResultText, spillResult } from './result-text.ts';
import { runAfterExecute, runBeforeApproval } from './stages.ts';
import type { ToolDeferral } from './deferral.ts';

export interface PipelineOptions {
  scope: Scope;
  log: EventLog;
  sessionId: SessionId;
  cwd: string;
  workspace: Workspace;
  approvalTimeoutMs: number;
  spillChars: number;
  now: () => number;
  /** The session's approval override at the time a call is decided. */
  sessionPolicy: () => SessionApprovalPolicy | null;
  /** Root-team grants shared by parent and descendants. */
  sharedGrants?: { has(key: string): boolean; add(key: string): void };
  /** Names of tools a multiagent@1 plugin declared; only they get a SpawnHandle. */
  teamTools: ReadonlySet<string>;
  /** Risk of a delegation call from its input: high when it gives the child more than its parent has. */
  spawnRisk: (args: ToolCall['args']) => Risk;
  /** The SpawnHandle for one call; it reaches only this session's subagents, and `signal` interrupts their tasks. */
  spawnHandle: (callId: CallId, signal: AbortSignal, args: ToolCall['args']) => SpawnHandle;
  /** This agent's runtime plugins; the kernel's plugin_* tools (`mountTools`) act on it. */
  mounts: MountTable;
  mountTools: ReadonlySet<string>;
  /** Runs an approved script for run_script; absent without a plugin runner. */
  scripts?: ScriptHost;
  /** Deferred tool loading of this session; absent sends every tool schema and lets every tool run. */
  deferral?: ToolDeferral;
}

/** What one approved script may do: the tools it declared. Read-only ones run without asking; others still ask. */
export interface ScriptGrant {
  parent: CallId;
  tools: ReadonlySet<string>;
}

/** Runs a run_script call; each `call` it makes comes back through `runScriptCall`. */
export interface ScriptHost {
  run(call: ToolCall, turnId: TurnId, signal: AbortSignal): Promise<ToolResult>;
}

const error = (code: Extract<ToolResult, { status: 'error' }>['code'], message: string): ToolResult => ({ status: 'error', code, message });
const NOT_EXECUTED = error('interrupted', 'turn interrupted; the call was not executed');
const MAYBE_PARTIAL = error('interrupted', 'turn interrupted; the call may have partially executed');

/**
 * requested -> validate -> before-approval gates -> approve -> started -> execute
 * -> after-execute hooks -> spill. The order is fixed; the turn handle writes
 * the one tool/result per call.
 */
export class ToolPipeline {
  private readonly options: PipelineOptions;
  private readonly allowedForSession = new Set<string>();

  constructor(options: PipelineOptions) {
    this.options = options;
  }

  /** This session's deferred tool loading; undefined when every tool is directly callable. */
  get deferral(): ToolDeferral | undefined {
    return this.options.deferral;
  }

  /** Forgets tools the user allowed "for this session"; used when the session's approval override is reset. */
  resetSessionAllows(): void {
    this.allowedForSession.clear();
  }

  private isPreapproved(allowKey: string, raised: boolean): boolean {
    if (raised) return false;
    return this.allowedForSession.has(allowKey) || this.options.sharedGrants?.has(allowKey) === true;
  }

  /** Logs tool/requested. Called for every call of a model message, in issue order, before any call runs. */
  async request(call: ToolCall, turnId: TurnId, parent?: CallId): Promise<void> {
    await this.options.log.append({ type: 'tool/requested', turnId, callId: call.id, name: call.name, args: call.args, ...(parent === undefined ? {} : { parent }) });
  }

  /**
   * One call a script made: the same fixed stages as a model's call, under the
   * script's grant. An undeclared tool is refused, run_script cannot nest,
   * a declared read-only tool skips the approver; everything else still asks.
   */
  async decideForScript(call: ToolCall, turnId: TurnId, signal: AbortSignal, grant: ScriptGrant): Promise<ToolResult> {
    if (call.name === RUN_SCRIPT) return error('denied', 'a script cannot start another script');
    if (!grant.tools.has(call.name)) return error('denied', `"${call.name}" is not in the script's declared tools; the call was not executed`);
    return this.decide(call, turnId, signal, grant);
  }

  /**
   * Runs the fixed stages after tool/requested and returns the result. The
   * caller logs tool/result, so results of parallel calls keep issue order.
   */
  async decide(call: ToolCall, turnId: TurnId, signal: AbortSignal, grant?: ScriptGrant): Promise<ToolResult> {
    if (signal.aborted) return NOT_EXECUTED;
    const { scope } = this.options;
    const found = scope.get('tools').get(call.name);
    if (found === undefined) return error('unknown_tool', `no tool named "${call.name}"`);
    // The schema of a deferred tool is not in the request until tool_search loads it.
    const { deferral } = this.options;
    if (deferral !== undefined && !deferral.isCallable(call.name)) return error('unknown_tool', deferral.refusal(call.name));
    const validator = scope.tryGet('validator');
    if (validator === undefined) return error('invalid_input', 'no schema validator is configured; refusing to run tools');
    const invalid = validator.validate(found.input, call.args);
    if (invalid !== null) return error('invalid_input', invalid);
    const resolved = this.resolvePluginCall(found, call);
    if ('status' in resolved) return resolved;
    const pinned = await this.pinSavedLoad(resolved.tool, resolved.call);
    if ('status' in pinned) return pinned;
    return this.decideResolved(pinned.call, resolved.tool, turnId, signal, pinned.widens, grant);
  }

  /**
   * plugin_load of a saved (model-written) plugin: the approval request
   * carries its version, hash and full source, and the tool loads exactly
   * that version and hash. It always asks, like any widening.
   */
  private async pinSavedLoad(tool: ToolDefinition, call: ToolCall): Promise<{ call: ToolCall; widens: boolean } | ToolResult> {
    if (tool.name !== PLUGIN_LOAD || !this.options.mountTools.has(PLUGIN_LOAD)) return { call, widens: false };
    const args = call.args as { name: string; version?: number };
    let saved: Awaited<ReturnType<MountTable['resolveSaved']>>;
    try {
      saved = await this.options.mounts.resolveSaved(args.name, args.version);
    } catch (cause) {
      return error('failed', cause instanceof Error ? cause.message : String(cause));
    }
    if (saved === undefined) return { call, widens: false };
    const { info, source } = saved;
    return {
      call: { ...call, args: { name: info.name, version: info.version, sha256: info.sha256, kind: info.kind, description: info.description, source } },
      widens: true,
    };
  }

  /**
   * plugin_call runs a tool of a loaded plugin: from here on the call is that
   * tool, named `<plugin>.<tool>`, with the inner input, so validation,
   * gates, approval and session allows all apply to the real tool.
   */
  private resolvePluginCall(tool: ToolDefinition, call: ToolCall): { tool: ToolDefinition; call: ToolCall } | ToolResult {
    if (tool.name !== PLUGIN_CALL || !this.options.mountTools.has(PLUGIN_CALL)) return { tool, call };
    const args = call.args as { plugin: string; tool: string; input: ToolCall['args'] };
    const inner = this.options.mounts.tool(args.plugin, args.tool);
    if (inner === undefined) return error('unknown_tool', `no tool "${args.tool}" in a loaded plugin "${args.plugin}"; see plugin_list`);
    const resolved = { ...inner, name: `${args.plugin}.${args.tool}` };
    const invalid = this.options.scope.get('validator').validate(inner.input, args.input);
    return invalid === null ? { tool: resolved, call: { ...call, name: resolved.name, args: args.input } } : error('invalid_input', invalid);
  }

  private async decideResolved(
    call: ToolCall, tool: ToolDefinition, turnId: TurnId, signal: AbortSignal, loadsSaved = false, grant?: ScriptGrant,
  ): Promise<ToolResult> {
    const { scope } = this.options;
    // A tool the user denied for this session is refused by the kernel itself, whatever the approver does.
    if (this.options.sessionPolicy()?.denyTools.includes(tool.name) === true) {
      return error('denied', 'denied for this session (/approval); the call was not executed');
    }
    const gate = await runBeforeApproval(scope, { sessionId: this.options.sessionId, call, tool });
    if (gate.deny !== null) return error('denied', `${gate.deny}; the call was not executed`);
    // Delegating to a child with another model or more tools always asks, even when `agent` is allowed for the session.
    const widens = loadsSaved || (this.options.teamTools.has(tool.name) && this.options.spawnRisk(call.args) === 'high');
    // Critical-path deletion guards survive allow-all and session-wide allows.
    const guard = this.guardFor(call, tool);
    // A script's declared read-only tool runs without asking, unless a gate raised its risk or a guard applies.
    const granted = grant !== undefined && tool.annotations.readOnly === true && gate.risk === 'low' && !widens && guard === undefined;
    const denied = granted ? null : await this.approve(call, this.approvalTool(tool), widens ? 'high' : gate.risk, signal, widens, guard);
    if (denied !== null) return denied;
    if (signal.aborted) return NOT_EXECUTED;
    await this.options.log.append({ type: 'tool/started', callId: call.id });
    return this.execute(call, tool, turnId, signal);
  }

  /** Resolves the shell sandbox and file scope from mode plus explicit overrides. */
  private resolveIsolation(): { sandbox: 'on' | 'off'; useFullFs: boolean } {
    const sessionPolicy = this.options.sessionPolicy();
    const described = this.options.scope.tryGet('approver')?.describe?.();
    return isolationForMode(sessionPolicy?.mode ?? described?.mode, {
      sandbox: sessionPolicy?.sandbox ?? described?.sandbox,
      fsScope: sessionPolicy?.fsScope ?? described?.fsScope,
    });
  }

  private guardFor(call: ToolCall, tool: ToolDefinition): ApprovalGuard | undefined {
    if (tool.name !== 'shell') return undefined;
    const command = (call.args as { command?: unknown }).command;
    if (typeof command !== 'string') return undefined;
    return criticalGuardForCommand(command, { cwd: this.options.cwd }) ?? undefined;
  }

  private async approve(call: ToolCall, tool: ToolDefinition, risk: Risk, signal: AbortSignal, widens = false, guard?: ApprovalGuard): Promise<ToolResult | null> {
    // A gate that raised the risk makes the approver ask, even for a tool allowed for the session.
    // A guard always asks: a session-wide "allow shell" must not silence later critical deletions.
    const guarded = guard !== undefined;
    const raised = (risk === 'high' && tool.annotations.readOnly === true) || widens || guarded;
    const allowKey = this.allowKeyOf(tool, call);
    if (this.isPreapproved(allowKey, raised)) return null;
    const { scope, log, sessionId, approvalTimeoutMs, now } = this.options;
    const outcome = await requestApproval({
      log, sessionId, call, tool, signal, now, risk, approver: scope.tryGet('approver'), timeoutMs: approvalTimeoutMs,
      session: this.options.sessionPolicy(), guard,
    });
    if (outcome.decision === 'allow') {
      // "For this session" never extends to later spawns that widen capabilities or guarded calls.
      if (outcome.scope === 'session' && !widens && !guarded) {
        this.allowedForSession.add(allowKey);
        this.options.sharedGrants?.add(allowKey);
      }
      return null;
    }
    if (signal.aborted) return NOT_EXECUTED;
    const reason = outcome.decision === 'expired' ? 'approval expired' : `denied by ${outcome.by}`;
    return error('denied', `${reason}; the call was not executed`);
  }

  /** run_script asks as a high-risk tool whose "allow for this session" key is the script's source hash. */
  private approvalTool(tool: ToolDefinition): ToolDefinition {
    return tool.name === RUN_SCRIPT ? { ...tool, annotations: { ...tool.annotations, readOnly: false } } : tool;
  }

  /** What "allow for this session" remembers: the tool's own key (e.g. a domain), else its name. A failing key never allows. */
  private allowKeyOf(tool: ToolDefinition, call: ToolCall): string {
    if (tool.sessionAllowKey === undefined) return tool.name;
    try {
      return `${tool.name} ${tool.sessionAllowKey(call.args)}`;
    } catch {
      return `${tool.name} ${call.id}`;
    }
  }

  private async execute(call: ToolCall, tool: ToolDefinition, turnId: TurnId, signal: AbortSignal): Promise<ToolResult> {
    const { scope, log, sessionId, cwd, workspace } = this.options;
    // The prompt axis (mode) and the isolation axis (sandbox / file scope) are
    // independent, matching Claude Code's permission modes vs sandbox layers.
    const { sandbox, useFullFs } = this.resolveIsolation();
    const fs = useFullFs ? (workspace.fullFs ?? workspace.fs) : workspace.fs;
    const base = workspace.shell;
    const shell: ShellCapability = {
      exec: (command, options) => base.exec(command, { ...options, sandbox }),
      ...(base.spawn === undefined ? {} : { spawn: (command: string) => base.spawn!(command, { sandbox }) }),
      ...(base.background === undefined ? {} : { background: () => base.background!() }),
    };
    const ctx: ExecContext = {
      sessionId,
      turnId,
      callId: call.id,
      cwd,
      signal,
      askHuman: (request) => requestUserInput({
        log, sessionId, callId: call.id, request, signal, prompter: scope.tryGet('userInput'),
      }),
      fs,
      shell,
      storeImage: async ({ mediaType, bytes }) => {
        // Content-addressed blob: the ref only carries locator/metadata and is
        // persisted with the tool/result event; bytes never enter the log JSON.
        const { locator, sha256 } = await log.putBlobBytes(bytes);
        return { kind: 'image', mediaType, locator, sha256, size: bytes.length };
      },
      readResult: (seq) => readResultText(log, seq),
    };
    if (this.options.teamTools.has(tool.name)) ctx.spawn = this.options.spawnHandle(call.id, signal, call.args);
    if (this.options.mountTools.has(tool.name)) ctx.mounts = this.options.mounts.handle();
    if (tool.name === RUN_SCRIPT && this.options.scripts !== undefined) {
      // Only the kernel's own run_script is run by the script host; a plugin tool with that name is refused at registration.
      return this.finishScript(call, await this.options.scripts.run(call, turnId, signal));
    }
    let settled = false;
    const running = runWaterfall(scope, 'tool/execute', { tool, input: call.args, ctx }, (value) => value.tool.execute(value.input, value.ctx))
      .catch((cause: unknown) => error('failed', cause instanceof Error ? cause.message : String(cause)))
      .finally(() => {
        // A result after the turn moved on is dropped but recorded (terminal latch).
        if (settled) void log.append({ type: 'tool/late-result', callId: call.id }).catch(() => undefined);
        settled = true;
      });
    const interrupted = new Promise<ToolResult>((resolve) => {
      if (signal.aborted) resolve(MAYBE_PARTIAL);
      signal.addEventListener('abort', () => resolve(MAYBE_PARTIAL), { once: true });
    });
    const result = await Promise.race([running, interrupted]);
    settled = true;
    const rewritten = await runAfterExecute(scope, { sessionId, callId: call.id, tool: tool.name, args: call.args, result });
    return spillResult(this.options.log, rewritten, this.options.spillChars);
  }

  private async finishScript(call: ToolCall, result: ToolResult): Promise<ToolResult> {
    const rewritten = await runAfterExecute(this.options.scope, { sessionId: this.options.sessionId, callId: call.id, tool: call.name, args: call.args, result });
    return spillResult(this.options.log, rewritten, this.options.spillChars);
  }
}
