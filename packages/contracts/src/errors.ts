export type HarnessErrorCode =
  | 'config_invalid'
  | 'setup_required'
  | 'plugin_cycle'
  | 'plugin_missing_dependency'
  | 'plugin_duplicate_service'
  | 'service_missing'
  | 'log_corrupt'
  | 'log_version_unsupported'
  | 'session_not_found'
  | 'session_closed'
  | 'workspace_escape'
  | 'unauthorized'
  | 'approval_not_pending'
  | 'user_input_not_pending'
  | 'command_not_found'
  /** `/model <name>` named a model the daemon does not have. */
  | 'model_unknown'
  /** A plugin used a kernel handle against its contract, e.g. ran a tool call twice. */
  | 'contract_violation'
  /** A background-task id did not belong to the calling session or was never registered. */
  | 'background_task_not_found'
  /** A handle was used after its turn or command ended. */
  | 'handle_revoked';

/** Expected, coded failure that callers may branch on. */
export class HarnessError extends Error {
  readonly code: HarnessErrorCode;

  constructor(code: HarnessErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'HarnessError';
    this.code = code;
  }
}

export const isHarnessError = (error: unknown, code?: HarnessErrorCode): error is HarnessError =>
  error instanceof HarnessError && (code === undefined || error.code === code);
