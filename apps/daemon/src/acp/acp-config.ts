import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import type { AcpBackend } from './acp-backend.ts';
import type { AcpSessionState } from './acp-server.ts';

export const MODEL_CONFIG_ID = 'model';
export const EFFORT_CONFIG_ID = 'effort';
const DEFAULT_MODEL_VALUES = new Set(['', 'default', 'Default']);

type ModelInfo = {
  models?: { value: string; name: string; description?: string }[];
  currentModel?: string;
  effortLevels?: string[];
  currentEffort?: string | null;
};

export const modelConfigOption = (
  models: ModelInfo['models'],
  currentModel: string | undefined,
): SessionConfigOption | undefined => {
  if (models === undefined || models.length === 0) return undefined;
  const current = models.some((model) => model.value === currentModel) ? currentModel : models[0]?.value;
  if (current === undefined) return undefined;
  return {
    id: MODEL_CONFIG_ID,
    name: 'Model',
    description: 'Model used for this ACP session.',
    category: 'model',
    type: 'select',
    currentValue: current,
    options: models.slice(0, 64).map((model) => ({
      value: model.value,
      name: model.name,
      ...(model.description ? { description: model.description } : {}),
    })),
  };
};

export const effortConfigOption = (
  levels: string[] | undefined,
  currentEffort: string | null | undefined,
): SessionConfigOption | undefined => {
  if (levels === undefined || levels.length === 0) return undefined;
  const options = [
    { value: 'default', name: 'Default' },
    ...levels.map((level) => ({ value: level, name: level })),
  ];
  const current = currentEffort ?? 'default';
  const currentValue = options.some((option) => option.value === current) ? current : 'default';
  return {
    id: EFFORT_CONFIG_ID,
    name: 'Reasoning Effort',
    description: 'Model reasoning effort for this session.',
    category: 'thought_level',
    type: 'select',
    currentValue,
    options,
  };
};

export const configOptionsFromInfo = (info: ModelInfo): SessionConfigOption[] => {
  const model = modelConfigOption(info.models, info.currentModel);
  const effort = effortConfigOption(info.effortLevels, info.currentEffort);
  return [model, effort].filter((option): option is SessionConfigOption => option !== undefined);
};

const replaceModelOption = (state: AcpSessionState, model: string): void => {
  state.configOptions = state.configOptions.map((option) =>
    option.id === MODEL_CONFIG_ID && option.type === 'select'
      ? { ...option, currentValue: model }
      : option,
  );
};

const replaceEffortOption = (state: AcpSessionState, effort: string): void => {
  state.configOptions = state.configOptions.map((option) =>
    option.id === EFFORT_CONFIG_ID && option.type === 'select'
      ? { ...option, currentValue: effort }
      : option,
  );
};

const removeEffortOption = (state: AcpSessionState): void => {
  state.configOptions = state.configOptions.filter((option) => option.id !== EFFORT_CONFIG_ID);
};

const applyModel = async (
  backend: AcpBackend,
  state: AcpSessionState,
  model: string,
): Promise<void> => {
  const result = await backend.setModel?.(state.id, model);
  state.currentModel = model;
  replaceModelOption(state, model);
  const effort = effortConfigOption(result?.effortLevels, null);
  removeEffortOption(state);
  if (effort !== undefined) state.configOptions.push(effort);
};

const applyEffort = async (
  backend: AcpBackend,
  state: AcpSessionState,
  effortValue: string,
): Promise<void> => {
  const modelOption = state.configOptions.find((option) => option.id === MODEL_CONFIG_ID);
  const model = state.currentModel
    ?? (modelOption?.type === 'select' ? modelOption.currentValue : undefined);
  if (model === undefined) return;
  const effort = DEFAULT_MODEL_VALUES.has(effortValue) ? null : effortValue;
  await backend.setModel?.(state.id, model, effort);
  replaceEffortOption(state, effort ?? 'default');
};

export const applyConfigOption = async (
  backend: AcpBackend,
  state: AcpSessionState,
  configId: string,
  value: string,
): Promise<void> => {
  if (configId === MODEL_CONFIG_ID) {
    if (!DEFAULT_MODEL_VALUES.has(value)) await applyModel(backend, state, value);
    return;
  }
  if (configId === EFFORT_CONFIG_ID) {
    await applyEffort(backend, state, value);
  }
};

export const applyInitialConfig = async (
  backend: AcpBackend,
  state: AcpSessionState,
  raw: unknown,
): Promise<void> => {
  if (!Array.isArray(raw)) return;
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue;
    const configId = (entry as { configId?: unknown }).configId;
    const value = (entry as { value?: unknown }).value;
    if (typeof configId !== 'string' || typeof value !== 'string') continue;
    try {
      await applyConfigOption(backend, state, configId, value);
    } catch {
      // ACP ignores unknown or currently unavailable config values.
    }
  }
};
