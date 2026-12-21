/**
 * Active feature defaults written for a brand-new user when the first-run
 * setup wizard saves. These mirror the maintainer's working settings except
 * the machine-specific provider/model/credentials (the wizard collects those)
 * and approval is deliberately `ask` rather than `allow-all`: a new user gets
 * interactive approval prompts until they choose otherwise.
 *
 * The values are the non-conservative choices that make memory usable out of
 * the box (the code defaults are `mode: manual` and auto-extraction/
 * consolidation off). All keys are validated by parseSettings on write.
 */
export interface FirstRunFeatureConfig {
  approval: { mode: 'ask' };
  memory: {
    mode: 'auto';
    use_memories: true;
    register_tools: true;
    max_section_chars: number;
    extraction: {
      enabled: true;
      max_session_age_days: number;
      min_session_idle_hours: number;
      max_sessions_per_tick: number;
      redact_secrets: true;
    };
    consolidation: {
      enabled: true;
      max_records: number;
      cooldown_minutes: number;
      summary_max_chars: number;
    };
  };
}

export const FIRST_RUN_FEATURE_CONFIG: FirstRunFeatureConfig = {
  approval: { mode: 'ask' },
  memory: {
    mode: 'auto',
    use_memories: true,
    register_tools: true,
    max_section_chars: 12_000,
    extraction: {
      enabled: true,
      max_session_age_days: 30,
      min_session_idle_hours: 6,
      max_sessions_per_tick: 2,
      redact_secrets: true,
    },
    consolidation: {
      enabled: true,
      max_records: 128,
      cooldown_minutes: 60,
      summary_max_chars: 10_000,
    },
  },
};

/** Deep-merge the first-run feature defaults into the wizard root without
 *  overwriting the wizard-owned selection or any key already present. */
export const applyFirstRunFeatureConfig = (root: Record<string, unknown>): void => {
  const merge = (target: Record<string, unknown>, source: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(source)) {
      const existing = target[key];
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        if (existing === undefined || existing === null) target[key] = {};
        if (typeof target[key] === 'object' && !Array.isArray(target[key])) {
          merge(target[key] as Record<string, unknown>, value as Record<string, unknown>);
        }
      } else if (existing === undefined) {
        target[key] = value;
      }
    }
  };
  merge(root, FIRST_RUN_FEATURE_CONFIG as unknown as Record<string, unknown>);
};