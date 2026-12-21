import { readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { HarnessError } from '@unagent/contracts';

export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const CODEX_AUTH_BASE_URL = 'https://auth.openai.com';
export const CODEX_DEFAULT_BASE_URL = 'https://chatgpt.com/backend-api';

const ACCOUNT_CLAIM = 'https://api.openai.com/auth';

export interface CodexTokens {
  accessToken: string;
  refreshToken: string;
  accountId: string;
}

export interface CodexAuthFile {
  authMode?: string;
  tokens?: { access_token?: string; refresh_token?: string; account_id?: string };
  [key: string]: unknown;
}

export interface ResolveCodexAuthOptions {
  authFile?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  nowMs?: number;
  skewSeconds?: number;
  fetchImpl?: typeof fetch;
  persist?: boolean;
}

export const defaultCodexAuthPath = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string => {
  const codexHome = env.CODEX_HOME && env.CODEX_HOME.trim() !== '' ? env.CODEX_HOME : join(home, '.codex');
  return join(codexHome, 'auth.json');
};

export const decodeJwtPayload = (token: string): Record<string, unknown> | null => {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
};

export const accountIdFromToken = (accessToken: string): string | undefined => {
  const payload = decodeJwtPayload(accessToken);
  const claim = payload?.[ACCOUNT_CLAIM] as { chatgpt_account_id?: string } | undefined;
  return claim?.chatgpt_account_id;
};

export const tokenExpiryMs = (accessToken: string): number | undefined => {
  const payload = decodeJwtPayload(accessToken);
  const exp = typeof payload?.exp === 'number' ? payload.exp : undefined;
  return exp === undefined ? undefined : exp * 1000;
};

const isFresh = (accessToken: string, nowMs: number, skewSeconds: number): boolean => {
  const exp = tokenExpiryMs(accessToken);
  if (exp === undefined) return true;
  return exp - nowMs > skewSeconds * 1000;
};

export const readCodexAuthFile = async (file: string): Promise<CodexAuthFile> => {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    throw new HarnessError('config_invalid', 'model-codex-subscription: cannot read Codex auth file ' + file + '; run `codex login` first (' + (error as Error).message + ')');
  }
  try {
    return JSON.parse(raw) as CodexAuthFile;
  } catch {
    throw new HarnessError('config_invalid', 'model-codex-subscription: ' + file + ' is not valid JSON; run `codex login` again');
  }
};

export const refreshCodexToken = async (refreshToken: string, fetchImpl: typeof fetch = fetch): Promise<{ accessToken: string; refreshToken?: string }> => {
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CODEX_CLIENT_ID });
  const response = await fetchImpl(CODEX_AUTH_BASE_URL + '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
  const text = await response.text();
  if (!response.ok) throw new HarnessError('unauthorized', 'model-codex-subscription: Codex token refresh failed (' + response.status + '); run `codex login` again. ' + text.slice(0, 200));
  const parsed = JSON.parse(text) as { access_token?: string; refresh_token?: string };
  if (typeof parsed.access_token !== 'string' || parsed.access_token === '') throw new HarnessError('unauthorized', 'model-codex-subscription: refresh response missing access_token');
  return { accessToken: parsed.access_token, refreshToken: parsed.refresh_token };
};

const persistTokens = async (file: string, auth: CodexAuthFile, tokens: { accessToken: string; refreshToken?: string }): Promise<void> => {
  const next: CodexAuthFile = { ...auth, tokens: { ...(auth.tokens ?? {}), access_token: tokens.accessToken }, last_refresh: new Date().toISOString() };
  if (tokens.refreshToken) next.tokens!.refresh_token = tokens.refreshToken;
  const tmp = file + '.tmp-' + process.pid;
  await writeFile(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, file);
};

export const resolveCodexAuth = async (options: ResolveCodexAuthOptions = {}): Promise<CodexTokens & { authFile: string }> => {
  const authFile = options.authFile ?? defaultCodexAuthPath(options.env, options.home);
  const auth = await readCodexAuthFile(authFile);
  const stored = auth.tokens;
  const refreshToken = stored?.refresh_token;
  let accessToken = stored?.access_token;
  if (!accessToken) throw new HarnessError('config_invalid', 'model-codex-subscription: no access token in ' + authFile + '; run `codex login` first');
  const nowMs = options.nowMs ?? Date.now();
  const skew = options.skewSeconds ?? 120;
  if (!isFresh(accessToken, nowMs, skew)) {
    if (!refreshToken) throw new HarnessError('unauthorized', 'model-codex-subscription: Codex access token expired and no refresh token; run `codex login` again');
    const refreshed = await refreshCodexToken(refreshToken, options.fetchImpl);
    accessToken = refreshed.accessToken;
    if (options.persist !== false) await persistTokens(authFile, auth, refreshed).catch(() => undefined);
  }
  const accountId = stored?.account_id ?? accountIdFromToken(accessToken);
  if (!accountId) throw new HarnessError('config_invalid', 'model-codex-subscription: could not determine ChatGPT account id; run `codex login` again');
  return { accessToken, refreshToken: refreshToken ?? '', accountId, authFile };
};
