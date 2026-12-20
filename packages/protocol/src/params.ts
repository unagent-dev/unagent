import { isAbsolute } from 'node:path';
import { type McpServerConfig, type SessionApprovalMode, type SessionHostApproval, type SessionHostModel, type SessionHostOptions, type SessionMcpServer, type SessionSystemPrompt, type UserInputAnswer, type UserInputDecision } from '@unagent/contracts';
import { RpcError } from './errors.ts';
import { readOutputSchema } from './output-schema.ts';
import { readEnum, readString } from './readers.ts';

export { paramsObject, readEnum, readInteger, readRequestId, readSessionId, readString } from './readers.ts';
export { readSteerParams, readTurnSubmitParams } from './turn-params.ts';

const MCP_SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const APPROVAL_MODES: readonly SessionApprovalMode[] = ['ask', 'read-only', 'allow-all'];
const MAX_HOST_TOOL_NAMES = 200;

const answerFrom = (value: unknown): UserInputAnswer => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RpcError('invalid_params', '"decision.answer" must be an object');
  }
  const answer = value as Record<string, unknown>;
  if (typeof answer.text !== 'string') throw new RpcError('invalid_params', '"decision.answer.text" must be a string');
  const selectedIndex = answer.selectedIndex === null
    ? null
    : typeof answer.selectedIndex === 'number' && Number.isInteger(answer.selectedIndex) && answer.selectedIndex >= 0
      ? answer.selectedIndex
      : undefined;
  if (selectedIndex === undefined && answer.selectedIndex !== undefined) {
    throw new RpcError('invalid_params', '"decision.answer.selectedIndex" must be a non-negative integer or null');
  }
  return {
    text: answer.text,
    selectedIndex: selectedIndex ?? null,
    custom: answer.custom === true,
  };
};

/** Validates the userInput.respond decision at the RPC boundary. */
export const readUserInputDecision = (params: Record<string, unknown>, key = 'decision'): UserInputDecision => {
  const value = params[key];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RpcError('invalid_params', `"${key}" must be an object`);
  }
  const decision = value as Record<string, unknown>;
  const outcome = readEnum(decision, 'outcome', ['answered', 'cancelled'] as const);
  if (outcome === 'answered') return { outcome, answer: answerFrom(decision.answer) };
  if (decision.reason === undefined) return { outcome };
  return { outcome, reason: readEnum(decision, 'reason', ['user', 'interrupted', 'resumed', 'unavailable'] as const) };
};

const readStringMap = (value: unknown, label: string): Record<string, string> => {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RpcError('invalid_params', `"${label}" must be an object of strings`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== 'string') throw new RpcError('invalid_params', `"${label}.${k}" must be a string`);
    out[k] = v;
  }
  return out;
};

const readSystemPrompt = (value: unknown): SessionSystemPrompt => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RpcError('invalid_params', '"systemPrompt" must be an object');
  }
  const obj = value as Record<string, unknown>;
  let replace: string | undefined;
  if (obj.replace !== undefined) {
    if (typeof obj.replace !== 'string') throw new RpcError('invalid_params', '"systemPrompt.replace" must be a string');
    replace = obj.replace;
  }
  let append: string[] | undefined;
  if (obj.append !== undefined) {
    if (!Array.isArray(obj.append) || !obj.append.every((item): item is string => typeof item === 'string')) {
      throw new RpcError('invalid_params', '"systemPrompt.append" must be an array of strings');
    }
    append = [...obj.append];
  }
  return {
    ...(replace === undefined ? {} : { replace }),
    ...(append === undefined ? {} : { append }),
  };
};

const readOptionalAbsolutePath = (obj: Record<string, unknown>, key: string, label: string): string | undefined => {
  if (obj[key] === undefined) return undefined;
  const value = readString(obj, key);
  if (!isAbsolute(value)) throw new RpcError('invalid_params', `"${label}.${key}" must be an absolute path`);
  return value;
};

const readHttpMcpConfig = (obj: Record<string, unknown>, label: string): McpServerConfig => {
  const url = readString(obj, 'url');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new RpcError('invalid_params', `"${label}.url" must be a valid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RpcError('invalid_params', `"${label}.url" must use http or https`);
  }
  return { type: 'http', url, headers: readStringMap(obj.headers, `${label}.headers`) };
};

const readStdioMcpConfig = (obj: Record<string, unknown>, label: string): McpServerConfig => {
  const command = readString(obj, 'command');
  const rawArgs = obj.args ?? [];
  if (!Array.isArray(rawArgs) || !rawArgs.every((item): item is string => typeof item === 'string')) {
    throw new RpcError('invalid_params', `"${label}.args" must be an array of strings`);
  }
  const env = readStringMap(obj.env, `${label}.env`);
  const cwd = readOptionalAbsolutePath(obj, 'cwd', label);
  const dataDir = readOptionalAbsolutePath(obj, 'dataDir', label);
  return {
    type: 'stdio',
    command,
    args: [...rawArgs],
    env,
    ...(cwd === undefined ? {} : { cwd }),
    ...(dataDir === undefined ? {} : { dataDir }),
  };
};

const readMcpServerConfig = (value: unknown, label: string): McpServerConfig => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RpcError('invalid_params', `"${label}" must be an object`);
  }
  const obj = value as Record<string, unknown>;
  const type = readEnum(obj, 'type', ['stdio', 'http'] as const);
  return type === 'http' ? readHttpMcpConfig(obj, label) : readStdioMcpConfig(obj, label);
};

const readMcpServers = (value: unknown): SessionMcpServer[] => {
  if (!Array.isArray(value)) {
    throw new RpcError('invalid_params', '"mcpServers" must be an array');
  }
  const seen = new Set<string>();
  const servers: SessionMcpServer[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new RpcError('invalid_params', `"mcpServers[${i}]" must be an object`);
    }
    const entry = item as Record<string, unknown>;
    const name = readString(entry, 'name');
    if (!MCP_SERVER_NAME.test(name)) {
      throw new RpcError('invalid_params', `"mcpServers[${i}].name" must match ${MCP_SERVER_NAME.source}`);
    }
    if (seen.has(name)) {
      throw new RpcError('invalid_params', `duplicate MCP server name "${name}" in "mcpServers"`);
    }
    seen.add(name);
    servers.push({ name, config: readMcpServerConfig(entry.config, `mcpServers[${i}].config`) });
  }
  return servers;
};

const readSkillDirs = (value: unknown): string[] => {
  if (!Array.isArray(value)) {
    throw new RpcError('invalid_params', '"skillDirs" must be an array of absolute paths');
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (typeof entry !== 'string' || entry === '' || !isAbsolute(entry)) {
      throw new RpcError('invalid_params', `"skillDirs[${i}]" must be an absolute path`);
    }
    out.push(entry);
  }
  return out;
};

const readToolNameList = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value)) {
    throw new RpcError('invalid_params', `"${label}" must be an array of tool name strings`);
  }
  if (value.length > MAX_HOST_TOOL_NAMES) {
    throw new RpcError('invalid_params', `"${label}" may contain at most ${MAX_HOST_TOOL_NAMES} entries`);
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry === '' || entry.length > 128) {
      throw new RpcError('invalid_params', `"${label}" entries must be non-empty tool name strings`);
    }
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
};

const readHostApproval = (value: unknown): SessionHostApproval => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RpcError('invalid_params', '"approval" must be an object');
  }
  const obj = value as Record<string, unknown>;
  const mode = obj.mode;
  if (typeof mode !== 'string' || !(APPROVAL_MODES as readonly string[]).includes(mode)) {
    throw new RpcError('invalid_params', `"approval.mode" must be one of ${APPROVAL_MODES.join(', ')}`);
  }
  const allowTools = obj.allowTools === undefined ? undefined : readToolNameList(obj.allowTools, 'approval.allowTools');
  const denyTools = obj.denyTools === undefined ? undefined : readToolNameList(obj.denyTools, 'approval.denyTools');
  return {
    mode: mode as SessionApprovalMode,
    ...(allowTools === undefined ? {} : { allowTools }),
    ...(denyTools === undefined ? {} : { denyTools }),
  };
};

const readHostModel = (value: unknown): SessionHostModel => {
  if (typeof value === 'string') {
    if (value === '' || value.length > 128) {
      throw new RpcError('invalid_params', '"model" must be a non-empty model name string');
    }
    return value;
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const { provider, model } = obj;
    if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
      throw new RpcError('invalid_params', '"model" object must have non-empty string provider and model');
    }
    return { provider, model };
  }
  throw new RpcError('invalid_params', '"model" must be a string or { provider, model }');
};

const readReasoningEffort = (value: unknown): string => {
  if (typeof value !== 'string' || value === '' || value.length > 64) {
    throw new RpcError('invalid_params', '"reasoningEffort" must be a non-empty string of at most 64 characters');
  }
  return value;
};

const readHostModelControls = (params: Record<string, unknown>): Pick<SessionHostOptions, 'model' | 'reasoningEffort'> => ({
  ...(params.model === undefined ? {} : { model: readHostModel(params.model) }),
  ...(params.reasoningEffort === undefined ? {} : { reasoningEffort: readReasoningEffort(params.reasoningEffort) }),
});

const MAX_ALLOWED_READ_ROOTS = 32;

/** Host-granted extra read-only roots; must be absolute paths. Undefined is omitted. */
const readAllowedReadRoots = (value: unknown): string[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new RpcError('invalid_params', '"allowedReadRoots" must be an array of absolute paths');
  }
  if (value.length > MAX_ALLOWED_READ_ROOTS) {
    throw new RpcError('invalid_params', `"allowedReadRoots" may contain at most ${MAX_ALLOWED_READ_ROOTS} entries`);
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry === '' || !isAbsolute(entry)) {
      throw new RpcError('invalid_params', '"allowedReadRoots" entries must be absolute path strings');
    }
    out.push(entry);
  }
  return out;
};

/** Validates optional ephemeral host options on session.create / session.resume. */
export const readSessionHostOptions = (params: Record<string, unknown>): SessionHostOptions | undefined => {
  const systemPrompt = params.systemPrompt === undefined ? undefined : readSystemPrompt(params.systemPrompt);
  const mcpServers = params.mcpServers === undefined ? undefined : readMcpServers(params.mcpServers);
  const skillDirs = params.skillDirs === undefined ? undefined : readSkillDirs(params.skillDirs);
  const approval = params.approval === undefined ? undefined : readHostApproval(params.approval);
  const disabledTools = params.disabledTools === undefined ? undefined : readToolNameList(params.disabledTools, 'disabledTools');
  const modelControls = readHostModelControls(params);
  const outputSchema = params.outputSchema === undefined ? undefined : readOutputSchema(params.outputSchema);
  const allowedReadRoots = readAllowedReadRoots(params.allowedReadRoots);
  const values = [systemPrompt, mcpServers, skillDirs, approval, disabledTools, modelControls.model, modelControls.reasoningEffort, outputSchema, allowedReadRoots];
  if (values.every((value) => value === undefined)) return undefined;
  return {
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    ...(skillDirs === undefined ? {} : { skillDirs }),
    ...(approval === undefined ? {} : { approval }),
    ...(disabledTools === undefined ? {} : { disabledTools }),
    ...modelControls, ...(outputSchema === undefined ? {} : { outputSchema }),
    ...(allowedReadRoots === undefined ? {} : { allowedReadRoots }),
  };
};
