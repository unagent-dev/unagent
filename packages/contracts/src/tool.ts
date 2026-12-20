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
  writeText(path: string, text: string): Promise<void>;
  /** Lists files (relative to the workspace root) whose path matches a glob pattern. */
  glob(pattern: string): Promise<string[]>;
  /** One directory level inside the workspace; optional, so simple workspaces need not provide it. */
  list?(path: string): Promise<DirEntry[]>;
}

export interface ShellResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** A command running in the background; output is kept up to a cap, newest kept. */
export interface BackgroundProcess {
  readonly id: string;
  readonly command: string;
  /** Output since the last read (stdout and stderr interleaved), and whether bytes were dropped. */
  read(): { output: string; dropped: number };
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

export interface Workspace {
  readonly root: string;
  fs: FsCapability;
  shell: ShellCapability;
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
