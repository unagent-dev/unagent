import type { SessionConfig } from '@unagent/kernel';
import type { Settings } from './settings.ts';
import { selectedModel } from './model-settings.ts';

/**
 * Operator settings that are re-read for every new session and captured in
 * that session's `runtimeConfig` (the Codex-style fresh-config-per-thread
 * semantics). The returned partial is merged over the daemon startup config.
 *
 * Keys absent here are consumed while constructing process-level plugins
 * (models directory, MCP, memory store, ...) and still require a daemon
 * restart; see `settings-policy.ts` for the restart hash.
 */
export const sessionConfigFromSettings = (settings: Settings): Partial<SessionConfig> => ({
  ...(settings.maxSteps === undefined ? {} : { maxSteps: settings.maxSteps }),
  // Fresh selected model window so a changed context_window reaches new sessions.
  maxContextTokens: selectedModel(settings).contextWindow,
  // The full approval baseline (mode + allow/deny lists) is re-resolved per
  // session and shadows the process-level approver via the approval hub.
  approvalBaseline: {
    mode: settings.approval.mode,
    allowTools: [...settings.approval.allowTools],
    denyTools: [...settings.approval.denyTools],
    allowCriticalRemoval: settings.approval.allowCriticalRemoval ?? false,
    ...(settings.approval.sandbox === undefined ? {} : { sandbox: settings.approval.sandbox }),
    ...(settings.approval.fsScope === undefined ? {} : { fsScope: settings.approval.fsScope }),
  },
  ...(settings.selectedEffort === undefined ? {} : { initialEffort: settings.selectedEffort }),
  ...(settings.selectedTriggerRatio === undefined ? {} : { compactionTriggerRatio: settings.selectedTriggerRatio }),
  ...(settings.defaultPresentation === undefined ? {} : { defaultPresentation: settings.defaultPresentation }),
  ...(settings.disabledTools === undefined ? {} : { disabledTools: [...settings.disabledTools] }),
  // On unless the operator writes defer_tools = false. Off is written out as null, not left absent: a resumed session
  // merges its snapshot over the current defaults, and an absent field would let the default turn it back on.
  toolDeferral: settings.deferTools === false
    ? null
    : { ...(settings.alwaysLoadedTools === undefined ? {} : { alwaysLoaded: [...settings.alwaysLoadedTools] }) },
  // A global operator setting rather than a per-session snapshot: the kernel lets the current
  // value win on resume and pushes a `/autocompact` change to every live session.
  ...(settings.autoCompactTokens === undefined ? {} : { autoCompactTokens: settings.autoCompactTokens }),
  ...(settings.steer?.envelope === undefined ? {} : { steerEnvelope: settings.steer.envelope }),
  // Session-scoped slice consumed by the memory-local prompt section and the
  // per-session tool hook. The store and scheduler stay process-level.
  pluginSettings: {
    'memory-local': {
      mode: settings.memory.mode,
      useMemories: settings.memory.useMemories,
      maxSectionChars: settings.memory.maxSectionChars,
      registerTools: settings.memory.registerTools,
    },
  },
});
