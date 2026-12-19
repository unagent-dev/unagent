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
  },
  ...(settings.selectedEffort === undefined ? {} : { initialEffort: settings.selectedEffort }),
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
