/** Tunables for `/model` provider discovery, overridable via environment. */

export const DEFAULT_MODEL_RETRIES = 3;
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 5_000;
export const DEFAULT_MODEL_POLL_MS = 900;

const clampInt = (value: number, min: number, max: number, fallback: number): number => {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
};

const intEnv = (name: string, fallback: number, env: NodeJS.ProcessEnv): number => {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/** Retries after the first discovery attempt (0 disables retries). */
export const modelRetryCount = (env: NodeJS.ProcessEnv = process.env): number =>
  clampInt(intEnv('UNAGENT_MODEL_RETRIES', DEFAULT_MODEL_RETRIES, env), 0, 10, DEFAULT_MODEL_RETRIES);

/** Per-request discovery timeout in ms. */
export const discoveryTimeoutMs = (env: NodeJS.ProcessEnv = process.env): number =>
  clampInt(intEnv('UNAGENT_MODEL_DISCOVERY_TIMEOUT_MS', DEFAULT_DISCOVERY_TIMEOUT_MS, env), 500, 120_000, DEFAULT_DISCOVERY_TIMEOUT_MS);

/** Live `/model` menu poll interval in ms. */
export const modelPollMs = (env: NodeJS.ProcessEnv = process.env): number =>
  clampInt(intEnv('UNAGENT_MODEL_POLL_MS', DEFAULT_MODEL_POLL_MS, env), 200, 10_000, DEFAULT_MODEL_POLL_MS);
