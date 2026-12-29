import {
  RequestError,
  type AgentApp,
  type AgentContext,
  type SessionConfigOption,
  type SessionUpdate,
} from '@agentclientprotocol/sdk';
import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { applyConfigOption } from './acp-config.ts';
import type { AcpBackend } from './acp-backend.ts';
import type { AcpTitleStore } from './acp-titles.ts';
import type { AcpSessionState } from './acp-server.ts';
import {
  approvalFromAcp,
  mcpServersFromAcp,
  normalizeTitle,
  readApprovalMeta,
  sessionInfoUpdate,
} from './acp-mapper.ts';

const sameCwd = (left: string, right: string): boolean => {
  if (resolve(left) === resolve(right)) return true;
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
};

export const MODEL_CONFIG_ID = 'model';
export const EFFORT_CONFIG_ID = 'effort';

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

export const modelConfigOption = (
  models: { value: string; name: string; description?: string }[] | undefined,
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

const additionalReadRoots = (value: unknown): string[] | undefined => {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry === '' || !isAbsolute(entry))) {
    throw RequestError.invalidParams(undefined, '"additionalDirectories" must be an array of absolute paths');
  }
  return value.slice(0, 32);
};

const hostFromSessionParams = (params: unknown) => {
  const raw = params as {
    mcpServers?: unknown;
    additionalDirectories?: unknown;
    _meta?: unknown;
    approval?: unknown;
  };
  const allowedReadRoots = additionalReadRoots(raw.additionalDirectories);
  return {
    mcpServers: mcpServersFromAcp(raw.mcpServers),
    ...(allowedReadRoots === undefined ? {} : { allowedReadRoots }),
    ...(approvalFromAcp(raw.approval) ?? readApprovalMeta(raw._meta) ?? {}),
  };
};

export interface SessionHandlerDeps {
  backend: AcpBackend;
  titleStore: AcpTitleStore;
  sessions: Map<string, AcpSessionState>;
  getClient: () => AgentContext | undefined;
  setClientCapabilities: (capabilities: unknown) => void;
  notify: (state: AcpSessionState, update: SessionUpdate) => void;
  attachSession: (
    id: string,
    cwd: string,
    contextLimit?: number,
    configOptions?: SessionConfigOption[],
  ) => AcpSessionState;
  requireAbsoluteCwd: (cwd: unknown) => string;
  requireSession: (sessionId: unknown) => AcpSessionState;
  agentInfo: { name: string; version?: string };
  configOptionsFromInfo: (info: {
    models?: { value: string; name: string; description?: string }[];
    currentModel?: string;
  }) => SessionConfigOption[];
  applyInitialConfig: (state: AcpSessionState, raw: unknown) => Promise<void>;
}

export const registerSessionHandlers = (app: AgentApp, deps: SessionHandlerDeps): void => {
  const {
    backend, titleStore, sessions, getClient, setClientCapabilities, attachSession,
    requireAbsoluteCwd, requireSession,
    agentInfo, configOptionsFromInfo, applyInitialConfig,
  } = deps;
app.onRequest('initialize', async (context) => {
    // Some clients (notably T3 Code) send the ACP v2 version number during
    // negotiation while retaining the v1 initialize request fields. Accept
    // that hybrid handshake and answer with the stable v1 response shape; the
    // client then detects agentInfo and uses v1 session methods.
    if (context.params.protocolVersion !== 1 && context.params.protocolVersion !== 2) {
      throw RequestError.unsupportedProtocolVersion(context.params.protocolVersion, [1, 2]);
    }
    setClientCapabilities(context.params.clientCapabilities);
    return {
      protocolVersion: 1,
      agentInfo: { name: agentInfo.name, version: agentInfo.version ?? 'dev' },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true },
        mcpCapabilities: { http: true },
        sessionCapabilities: {
          list: {},
          title: {},
          close: {},
          options: {},
          additionalDirectories: {},
        },
      },
    };
  });

  app.onRequest('session/new', async (context) => {
    const cwd = requireAbsoluteCwd(context.params.cwd);
    const info = await backend.createSession(cwd, hostFromSessionParams(context.params as unknown));
    const state = attachSession(info.sessionId, cwd, info.contextLimit, configOptionsFromInfo(info));
    state.currentModel = info.currentModel;
    await applyInitialConfig(state, (context.params as { configOptions?: unknown }).configOptions);
    return { sessionId: info.sessionId, configOptions: state.configOptions };
  });

  app.onRequest('session/load', async (context) => {
    const cwd = requireAbsoluteCwd(context.params.cwd);
    if (!Array.isArray(context.params.mcpServers)) {
      throw RequestError.invalidParams(undefined, '"mcpServers" must be an array');
    }
    const summary = (await backend.listSessions()).find((item) => item.id === context.params.sessionId);
    if (summary === undefined) throw RequestError.sessionNotFound(context.params.sessionId);
    if (typeof summary.cwd !== 'string' || !sameCwd(summary.cwd, cwd)) {
      throw RequestError.invalidParams(undefined, '"cwd" does not match the stored session directory');
    }
    const info = await backend.resumeSession(
      context.params.sessionId,
      cwd,
      hostFromSessionParams(context.params as unknown),
    );
    const state = attachSession(info.sessionId, cwd, info.contextLimit, configOptionsFromInfo(info));
    state.currentModel = info.currentModel;
    await applyInitialConfig(state, (context.params as { configOptions?: unknown }).configOptions);
    await state.projector.replay(info.events);
    return {
      configOptions: state.configOptions,
      _meta: { sessionId: info.sessionId },
    };
  });

  app.onRequest('session/list', async (context) => {
    const cwd = context.params.cwd === undefined || context.params.cwd === null ? undefined : context.params.cwd;
    const summaries = await backend.listSessions();
    const titles = await titleStore.getMany(summaries.map((summary) => summary.id));
    const sessions = summaries
      .filter((summary) =>
        typeof summary.cwd === 'string'
        && isAbsolute(summary.cwd)
        && (cwd === undefined || sameCwd(summary.cwd, cwd)))
      .map((summary) => ({
        sessionId: summary.id,
        cwd: summary.cwd as string,
        title: titles.get(summary.id) ?? summary.preview ?? null,
        updatedAt: new Date(summary.updatedAt).toISOString(),
      }));
    return { sessions };
  });

  app.onRequest('session/set_title', async (context) => {
    const sessionId = context.params.sessionId;
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw RequestError.invalidParams(undefined, '"sessionId" must be a non-empty string');
    }
    const title = normalizeTitle(context.params.title);
    if (!(await backend.sessionExists(sessionId))) throw RequestError.sessionNotFound(sessionId);
    const state = sessions.get(sessionId);
    await titleStore.set(sessionId, title);
    if (state !== undefined) {
      void getClient()?.notify('session/update', {
        sessionId: state.id,
        update: sessionInfoUpdate(state.id, title),
      });
    }
    return { title };
  });

  app.onRequest('session/options', async (context) => {
    const state = requireSession(context.params.sessionId);
    return { configOptions: state.configOptions };
  });

  app.onRequest('session/set_config_option', async (context) => {
    const state = requireSession(context.params.sessionId);
    const { configId, value } = context.params;
    if (typeof configId !== 'string' || typeof value !== 'string') {
      throw RequestError.invalidParams(undefined, 'config option values must be strings');
    }
    await applyConfigOption(backend, state, configId, value);
    return { configOptions: state.configOptions };
  });

  app.onRequest('session/close', async (context) => {
    const state = sessions.get(context.params.sessionId);
    if (state !== undefined) {
      try {
        await backend.interrupt(state.id);
      } catch {
        // The turn may already be finished or the session may be gone.
      }
      state.unsubscribe();
      state.unsubscribeAgents();
      sessions.delete(state.id);
    }
  });

  app.onRequest('session/delete', async () => {
    throw RequestError.methodNotFound('session/delete is not supported: unAgent has no safe session-store deletion API');
  });
};
