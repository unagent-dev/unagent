import type { CallId, JsonSchema, JsonValue, SessionId, TurnId } from './ids.ts';
import type { ImageMediaType } from './attachments.ts';
import type { ToolImageRef, ToolResult } from './messages.ts';
import type { MountHandle } from './mount.ts';
import type { SpawnHandle } from './multiagent.ts';
import type { AskHumanRequest, UserInputAnswer } from './user-input.ts';

export interface DirEntry {
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  /** Bytes, for files. */
  size?: number;
}

/** One content match returned by a native (ripgrep-backed) search. */
export interface FsGrepMatch {
  /** Workspace-relative path, or absolute for an unconfined full-access fs. */
  path: string;
  /** 1-based line number. */
  line: number;
  /** Raw line text without its line terminator. */
  text: string;
}

export interface FsGrepOptions {
  /** JavaScript regex source (the tool validates/compiles it with `new RegExp`). */
  pattern: string;
  /** Optional custom glob filter, same syntax as {@link FsCapability.glob}. */
  glob?: string;
  /** Maximum matches to return; the caller caps output itself too. */
  maxMatches?: number;
  /** Abort signal from the turn; the native child is killed on abort. */
  signal?: AbortSignal;
}

export interface FsCapability {
  /** Resolves a path against the workspace; throws WorkspaceEscapeError when it leaves the workspace. */
  resolve(path: string): Promise<string>;
  /**
   * Read-only resolution that also permits host-granted additional read roots
   * (e.g. attachment cache dirs). Optional; falls back to {@link resolve}.
   */
  resolveRead?(path: string): Promise<string>;
  readText(path: string): Promise<string>;
  /** Reads raw bytes (e.g. an image). Optional so minimal workspaces need not provide binary reads. */
  readBytes?(path: string): Promise<Uint8Array>;
  /** File size and up to `length` initial bytes, through the same read boundary and without a full read. */
  readFileHead?(path: string, length: number): Promise<{ size: number; bytes: Uint8Array }>;
  writeText(path: string, text: string): Promise<void>;
  /** Lists files (relative to the workspace root) whose path matches a glob pattern. */
  glob(pattern: string): Promise<string[]>;
  /**
   * Native fast content search (ripgrep when bundled/available). Resolves to
   * `null` when no native engine can run or the pattern cannot be evaluated, so
   * the caller can fall back to its own JS scan. Returns an empty array when
   * the engine ran but found nothing.
   */
  grep?(options: FsGrepOptions): Promise<FsGrepMatch[] | null>;
  /** One directory level inside the workspace; optional, so simple workspaces need not provide it. */
  list?(path: string): Promise<DirEntry[]>;
}

export interface ShellResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Present when a timed-out foreground command was promoted to a tracked background task. */
  backgroundTask?: ProcessTaskInfo;
}

export type ProcessTaskStatus = 'running' | 'completed' | 'failed' | 'killed';

/** Live or recently finished shell/process task; process tasks do not require a model. */
export interface ProcessTaskInfo {
  /** Unified id, e.g. `shell:bg1`; agent runs use `agent:bg-1`. */
  id: string;
  kind: 'process';
  command: string;
  status: ProcessTaskStatus;
  exitCode: number | null;
  startedAt: number;
  finishedAt: number | null;
  /** OS process id when the backend can identify the live process tree. */
  pid?: number | null;
  /** Append-only log file for this process when durable logging is enabled. */
  logPath?: string | null;
  /** True for a process started by a previous daemon generation and not adopted in memory. */
  orphaned?: boolean;
}

/** A command running in the background; output is kept up to a cap, newest kept. */
export interface BackgroundProcess {
  readonly id: string;
  readonly command: string;
  readonly startedAt: number;
  /** Output since the last read (stdout and stderr interleaved), and whether bytes were dropped. */
  read(): { output: string; dropped: number };
  /** Non-destructive tail for UI viewers; newer bytes remain available to shell_output. */
  peek?(): string;
  /** null while running. */
  exitCode(): number | null | undefined;
  readonly running: boolean;
  kill(): void;
}

export interface ShellCapability {
  /**
   * `sandbox: 'off'` runs with the user's full access; the kernel sets it only
   * when the approval mode is allow-all ("full access"). Default: sandboxed.
   */
  exec(command: string, options: { timeoutMs: number; signal: AbortSignal; sandbox?: 'on' | 'off' }): Promise<ShellResult>;
  /**
   * Starts a command and returns at once; optional. It keeps running across
   * tool calls and turns until it exits, is killed, or the session closes.
   */
  spawn?(command: string, options: { sandbox?: 'on' | 'off' }): BackgroundProcess;
  /** Processes started with spawn that have not been removed; for the shell tools of one session. */
  background?(): BackgroundProcess[];
  /** Safe UI-facing process task records; ids are namespaced by the workspace implementation. */
  tasks?(): ProcessTaskInfo[];
  /** Subscribes to process start/exit changes. */
  subscribeTasks?(listener: () => void): () => void;
  /** Non-destructive recent output for a task id returned by {@link tasks}. */
  peekTask?(id: string): string;
  /** Reads a bounded tail, preferably from the durable task log. */
  readTaskOutput?(id: string): { output: string; logPath: string | null };
  /** Kills a task id returned by {@link tasks}. */
  killTask?(id: string): void;
  /** Kills every background process; the kernel calls it when the session closes. */
  killAll?(): void;
}

/** Capability view handed to a tool; tools never touch the OS directly. */
export interface ExecContext {
  sessionId: SessionId;
  turnId: TurnId;
  callId: CallId;
  cwd: string;
  signal: AbortSignal;
  /** Kernel-backed interactive user question; null when the user cancels. */
  askHuman?(request: AskHumanRequest): Promise<UserInputAnswer | null>;
  fs: FsCapability;
  shell: ShellCapability;
  /**
   * Stores binary image bytes in the session blob store and returns a
   * JSON-safe locator ref for a tool result. Provided by the kernel pipeline;
   * tools use it to attach images without ever handling base64 themselves.
   */
  storeImage?(input: { mediaType: ImageMediaType; bytes: Uint8Array }): Promise<ToolImageRef>;
  /**
   * Full text of a tool result of this session, as the model would have seen it
   * uncut, by the seq of the event that logged it; null when there is none.
   */
  readResult?(seq: number): Promise<string | null>;
  /** Present only for tools declared by a multiagent@1 plugin. */
  spawn?: SpawnHandle;
  /** Present only for the kernel's plugin_* tools; acts on the calling agent. */
  mounts?: MountHandle;
}

export interface ToolAnnotations {
  readOnly?: boolean;
  destructive?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  input: JsonSchema;
  annotations: ToolAnnotations;
  /** `input` has already passed schema validation when this runs. */
  execute(input: JsonValue, ctx: ExecContext): Promise<ToolResult>;
  /**
   * What "allow for this session" remembers for a call, e.g. `web_fetch example.com` so
   * one approved domain does not allow every domain. Default: the tool name.
   */
  sessionAllowKey?(input: JsonValue): string;
}

/**
 * Deferred tool loading: most tool schemas are withheld from model requests
 * until the model loads them with `tool_search`.
 */
export interface ToolDeferralConfig {
  /**
   * Tool names that stay in every request on top of the kernel's built-in core
   * set (file edits, search, shell, `skill`, `ask_human`). Meant for tools a
   * host requires the model to call without looking for them first.
   */
  alwaysLoaded?: readonly string[];
}

export interface Workspace {
  readonly root: string;
  fs: FsCapability;
  shell: ShellCapability;
  /**
   * Full-access filesystem without root containment, used when the approval
   * mode is allow-all. Optional so minimal/test workspaces keep working; the
   * kernel falls back to {@link fs} when absent.
   */
  fullFs?: FsCapability;
}

export const WORKSPACE_CONTRACTS = ['workspace@1'] as const;

/** Opens a session's workspace: the file and shell capabilities tools receive. */
export interface WorkspaceOpenOptions {
  /** Absolute, trusted directories the session may read outside the workspace (read-only). */
  readonly additionalReadRoots?: readonly string[];
}

export interface WorkspaceProvider {
  readonly contract: (typeof WORKSPACE_CONTRACTS)[number];
  open(cwd: string, options?: WorkspaceOpenOptions): Promise<Workspace>;
}

export interface SchemaValidator {
  /** Returns null when valid, otherwise a human-readable error. */
  validate(schema: JsonSchema, value: JsonValue): string | null;
}
