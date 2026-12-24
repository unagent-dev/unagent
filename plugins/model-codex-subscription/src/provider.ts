import { asModelNetwork, httpErrorOptions, ModelRequestError, type ModelEvent, type ModelProvider, type ModelRequest } from '@unagent/contracts';
import { buildCodexBody } from './codex-messages.ts';
import {
  CODEX_DEFAULT_BASE_URL,
  refreshCodexToken,
  resolveCodexAuth,
} from './codex-auth.ts';
import { closingEvents, createCodexStreamState, mapCodexEvent, readSseData } from './codex-sse.ts';

export interface CodexProviderOptions {
  model: string;
  baseUrl?: string;
  authFile?: string;
  reasoningEffort?: string | null;
  originator?: string;
  fetch?: typeof fetch;
  /** Allow tests to disable writing refreshed tokens back to auth.json. */
  persistAuth?: boolean;
}

export class CodexSubscriptionProvider implements ModelProvider {
  readonly id: string;
  readonly displayName: string;
  private readonly options: Required<Pick<CodexProviderOptions, 'model'>> & CodexProviderOptions;

  constructor(options: CodexProviderOptions) {
    if (!options.model || options.model.trim() === '') throw new Error('model-codex-subscription: model is required');
    this.options = { baseUrl: CODEX_DEFAULT_BASE_URL, originator: 'codex_cli_rs', persistAuth: true, ...options };
    this.id = 'codex-subscription:' + options.model;
    this.displayName = options.model;
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncGenerator<ModelEvent> {
    const auth = await resolveCodexAuth({
      authFile: this.options.authFile,
      fetchImpl: this.options.fetch,
      persist: this.options.persistAuth,
    });
    const body = buildCodexBody(request, { model: this.options.model, reasoningEffort: this.options.reasoningEffort ?? null });
    const url = this.options.baseUrl!.replace(/\/+$/, '') + '/codex/responses';
    const cacheKey = request.sessionId?.trim();
    const sessionHeader = cacheKey !== undefined && /^[!-~]+$/.test(cacheKey) ? cacheKey : undefined;
    let accessToken = auth.accessToken;
    let response = await this.send(url, body, accessToken, auth.accountId, signal, sessionHeader);
    if (response.status === 401 && auth.refreshToken) {
      const refreshed = await refreshCodexToken(auth.refreshToken, this.options.fetch);
      accessToken = refreshed.accessToken;
      response = await this.send(url, body, accessToken, auth.accountId, signal, sessionHeader);
    }
    if (!response.ok || response.body === null) {
      const detail = await response.text().catch(() => '');
      throw new ModelRequestError('model-codex-subscription: Codex backend ' + response.status + ' ' + detail.slice(0, 500), httpErrorOptions(response, detail));
    }
    const state = createCodexStreamState();
    for await (const data of readSseData(response.body, signal)) {
      if (data.trim() === '[DONE]') break;
      let event: unknown;
      try { event = JSON.parse(data); } catch { continue; }
      yield* mapCodexEvent(event, state);
    }
    yield* closingEvents(state);
  }

  private async send(url: string, body: Record<string, unknown>, accessToken: string, accountId: string, signal: AbortSignal, sessionId?: string): Promise<Response> {
    const fetchImpl = this.options.fetch ?? fetch;
    return asModelNetwork(fetchImpl(url, {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        authorization: 'Bearer ' + accessToken,
        'chatgpt-account-id': accountId,
        'openai-beta': 'responses=experimental',
        originator: this.options.originator ?? 'codex_cli_rs',
        ...(sessionId === undefined ? {} : {
          'session-id': sessionId,
          'thread-id': sessionId,
        }),
      },
      body: JSON.stringify(body),
    }));
  }
};
