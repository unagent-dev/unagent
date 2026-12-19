import { PROMPT_CONTRACTS, type PromptBuilder, type SessionHostOptions, type SessionSystemPrompt } from '@unagent/contracts';
import { requireContract } from '../host/contracts.ts';
import type { SessionConfig } from './config.ts';

/** Appends a subagent's role instructions to the system prompt it would otherwise get. */
export const withRole = (base: PromptBuilder | undefined, role: string): PromptBuilder => ({
  contract: 'prompt@1',
  build: async (cwd, options) => {
    const prompt = base === undefined ? '' : await requireContract('prompt', base, PROMPT_CONTRACTS, ['build'], '').build(cwd, options);
    return prompt === '' ? role : `${prompt}\n\n# Your role\n\n${role}`;
  },
});

/** Applies an embedding host's ephemeral system prompt replacement or appended sections. */
export const withSystemPrompt = (base: PromptBuilder | undefined, override: SessionSystemPrompt): PromptBuilder => ({
  contract: 'prompt@1',
  build: async (cwd, options) => {
    let prompt = override.replace !== undefined
      ? override.replace
      : base === undefined
        ? ''
        : await requireContract('prompt', base, PROMPT_CONTRACTS, ['build'], '').build(cwd, options);
    for (const extra of override.append ?? []) {
      if (extra === '') continue;
      prompt = prompt === '' ? extra : `${prompt}\n\n${extra}`;
    }
    return prompt;
  },
});

/** Merges ephemeral host skill directories into in-memory session pluginSettings without mutating persisted config. */
export const withHostPluginSettings = (config: SessionConfig, host?: SessionHostOptions): SessionConfig => {
  const skillDirs = host?.skillDirs;
  if (skillDirs === undefined || skillDirs.length === 0) return config;
  const existing = config.pluginSettings?.['packages-local'];
  const existingSlice = typeof existing === 'object' && existing !== null && !Array.isArray(existing)
    ? existing as Record<string, unknown>
    : {};
  return {
    ...config,
    pluginSettings: {
      ...(config.pluginSettings ?? {}),
      'packages-local': { ...existingSlice, extraSkillDirs: [...skillDirs] },
    },
  };
};

/**
 * Applies a host-supplied approval policy wholesale (decision: "传什么用什么"):
 * it replaces the settings-derived baseline for this ephemeral session; omitted
 * lists normalize to empty. Returns config unchanged when the host sends none.
 */
export const withHostApproval = (config: SessionConfig, host?: SessionHostOptions): SessionConfig => {
  if (host?.approval === undefined) return config;
  return {
    ...config,
    approvalBaseline: {
      mode: host.approval.mode,
      allowTools: [...(host.approval.allowTools ?? [])],
      denyTools: [...(host.approval.denyTools ?? [])],
    },
  };
};
