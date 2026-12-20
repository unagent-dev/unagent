import type { SessionApprovalMode } from './approval.ts';
import type { JsonSchema } from './ids.ts';
import type { McpServerConfig } from './mcp.ts';

/** Ephemeral system-prompt customization supplied by an embedding host for one session launch. */
export interface SessionSystemPrompt {
  /** Replace the base system prompt (plugin prompt sections still append). */
  replace?: string;
  /** Additional sections appended after the base or replaced prompt, in order. */
  append?: readonly string[];
}

/** One session-scoped MCP server supplied by an embedding host (never persisted in session logs). */
export interface SessionMcpServer {
  name: string;
  config: McpServerConfig;
}

/** An explicit provider/model pair; resolved against the daemon's configured models (no inline credentials). */
export interface SessionHostModelRef {
  provider: string;
  model: string;
}

/** Host-selected model: a configured `[models.<name>]` name or a provider/model pair. */
export type SessionHostModel = string | SessionHostModelRef;

/**
 * Ephemeral per-session approval policy supplied by an embedding host. When
 * present it replaces the settings-derived approval baseline wholesale for this
 * session (the host owns the policy it asks for). Omitted lists normalize to
 * empty.
 */
export interface SessionHostApproval {
  mode: SessionApprovalMode;
  allowTools?: readonly string[];
  denyTools?: readonly string[];
}

/**
 * Ephemeral host-supplied options applied when creating or cold-resuming a session.
 *
 * These options are intentionally not persisted into `session/created` so
 * transient host instructions, per-launch MCP credentials and headless policy
 * stay out of session logs; embedding hosts re-supply them on resume.
 */
export interface SessionHostOptions {
  systemPrompt?: SessionSystemPrompt;
  mcpServers?: readonly SessionMcpServer[];
  /** Extra absolute skill root directories exposed only to this session. */
  skillDirs?: readonly string[];
  /** Session-scoped approval policy; replaces the global settings baseline when supplied. */
  approval?: SessionHostApproval;
  /** Tool names removed from this session's schemas and execution (blacklist). */
  disabledTools?: readonly string[];
  /** Ephemeral model selection (configured name or provider/model pair); not written to settings.toml. */
  model?: SessionHostModel;
  /** Ephemeral thinking-effort override for this session. */
  reasoningEffort?: string;
  /** Session-default JSON Schema for the final assistant output; ephemeral, not written to settings. */
  outputSchema?: JsonSchema;
  /**
   * Absolute host-granted directories the session may READ outside the cwd
   * (e.g. downloaded attachment/cache dirs). Read-only; writes stay in cwd.
   * Ephemeral and re-supplied on resume.
   */
  allowedReadRoots?: readonly string[];
}
