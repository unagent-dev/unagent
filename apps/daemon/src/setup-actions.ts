import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { HarnessError, renameWithRetry } from '@unagent/contracts';
import type { SetupDraft, SetupSaveResult, SetupTestResult } from '@unagent/protocol';
import { stringify } from 'smol-toml';
import { parseSettings } from './settings.ts';
import { SETTINGS_REFERENCE_TEMPLATE } from './settings-reference.ts';
import {
  quoteTomlString,
  removeTable,
  removeTableKey,
  setSelectedModelInline,
  setTableKey,
} from './toml-edit.ts';
import { renderSelectedModel } from './settings-write.ts';
import { applyFirstRunFeatureConfig } from './first-run-defaults.ts';
import { PLACEHOLDER_KEY } from './model-settings.ts';
import {
  asRecord,
  configError,
  parseSetupDraft,
  parseTomlRoot,
  validateEndpoint,
  validateEnvName,
} from './setup-draft.ts';
import { readExistingInlineKey, readSettingsText } from './setup-fs.ts';

const redactSecret = (value: string, secret?: string): string => {
  if (secret === undefined || secret === '') return value;
  return value.split(secret).join('[REDACTED]');
};

/** Marker heading for the commented manual appended after wizard-written config. */
const SETUP_MANUAL_HEADING = '# FULL SETTINGS REFERENCE';

/**
 * The wizard persists only the one endpoint/model it collects, while the saved
 * file should still act as the settings manual. Append the canonical, fully
 * commented reference after the live TOML. `stringify(root)` emits no comments,
 * so every save regenerates exactly one appendix: re-saving cannot stack copies.
 */
const withReferenceManual = (liveToml: string): string =>
  [
    liveToml.trimEnd(),
    '',
    '# -----------------------------------------------------------------------------',
    `${SETUP_MANUAL_HEADING} — every option below is documented but commented out.`,
    '# The uncommented lines above are the active settings. Copy a block out,',
    '# uncomment it and change its values to configure the rest of unAgent.',
    '# -----------------------------------------------------------------------------',
    '',
    SETTINGS_REFERENCE_TEMPLATE,
    '',
  ].join('\n');

export interface SetupTestOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

const resolveTestCredential = async (
  draft: ReturnType<typeof parseSetupDraft>,
  file: string,
  env: NodeJS.ProcessEnv,
): Promise<string> => {
  if (draft.credentialMode === 'env') {
    validateEnvName(draft.apiKeyEnv);
    const apiKey = env[draft.apiKeyEnv];
    if (apiKey === undefined || apiKey === '') {
      throw configError(`environment variable ${draft.apiKeyEnv} is not set in the daemon process`);
    }
    return apiKey;
  }
  const apiKey = draft.apiKey.trim() || (await readExistingInlineKey(file));
  if (apiKey === undefined || apiKey === '') throw configError('enter an API key before testing the connection');
  return apiKey;
};

const readProbeResponse = async (response: Response, model: string, apiKey: string): Promise<SetupTestResult> => {
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw configError(redactSecret(`model endpoint returned HTTP ${response.status}: ${body.slice(0, 300)}`, apiKey));
  }
  await response.json().catch(() => undefined);
  return { ok: true, message: `Connection OK · ${model}`, model };
};

/** Minimal OpenAI-compatible chat/completions probe; max_tokens=1 keeps the request cheap. */
export const testSetupDraft = async (
  file: string,
  rawDraft: unknown,
  options: SetupTestOptions = {},
): Promise<SetupTestResult> => {
  const draft = parseSetupDraft(rawDraft);
  validateEndpoint(draft);
  const env = options.env ?? process.env;
  const apiKey = await resolveTestCredential(draft, file, env);

  const endpoint = `${draft.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const host = new URL(endpoint).host;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await (options.fetchImpl ?? fetch)(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: draft.model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false,
      }),
    });
    return await readProbeResponse(response, draft.model, apiKey);
  } catch (error) {
    if (error instanceof HarnessError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw configError(redactSecret(`could not reach ${host}: ${detail}`, apiKey));
  } finally {
    clearTimeout(timeout);
  }
};

const resolveSaveCredential = async (draft: ReturnType<typeof parseSetupDraft>, file: string): Promise<{ apiKey?: string; apiKeyEnv?: string }> => {
  if (draft.credentialMode === 'env') {
    validateEnvName(draft.apiKeyEnv);
    return { apiKeyEnv: draft.apiKeyEnv };
  }
  const apiKey = draft.apiKey.trim() || (await readExistingInlineKey(file)) || '';
  if (apiKey === '' || apiKey === PLACEHOLDER_KEY) {
    throw configError('enter an API key, or choose environment variable and provide its name');
  }
  return { apiKey };
};

type ResolvedCredential = { apiKey?: string; apiKeyEnv?: string };

const applyCredential = (table: Record<string, unknown>, credential: ResolvedCredential): void => {
  if (credential.apiKeyEnv !== undefined) table.api_key_env = credential.apiKeyEnv;
  if (credential.apiKey !== undefined) table.api_key = credential.apiKey;
};

/** Remove the wizard-owned "setup" table from the other shape so the two never coexist. */
const dropWizardTwin = (root: Record<string, unknown>, key: 'models' | 'providers'): void => {
  const table = asRecord(root[key]);
  if (table === undefined || !('setup' in table)) return;
  delete table.setup;
  if (Object.keys(table).length === 0) delete root[key];
};

/**
 * Write the chosen configuration shape into the parsed TOML root. "model" writes
 * [models.setup] + selected_model = "setup"; "provider" writes [providers.setup]
 * plus [selected_model] provider/model. Other tables are preserved.
 */
const applySelectionShape = (root: Record<string, unknown>, draft: SetupDraft, credential: ResolvedCredential): void => {
  if (draft.kind === 'provider') {
    const providers = asRecord(root.providers) ?? {};
    const providerTable: Record<string, unknown> = { base_url: draft.baseUrl };
    applyCredential(providerTable, credential);
    providers.setup = providerTable;
    root.providers = providers;
    dropWizardTwin(root, 'models');
    root.selected_model = { provider: 'setup', model: draft.model };
    return;
  }
  const models = asRecord(root.models) ?? {};
  const setupTable: Record<string, unknown> = { base_url: draft.baseUrl, model: draft.model };
  applyCredential(setupTable, credential);
  models.setup = setupTable;
  root.models = models;
  dropWizardTwin(root, 'providers');
  root.selected_model = 'setup';
};

const applyCredentialSurgically = (
  text: string,
  table: readonly string[],
  credential: ResolvedCredential,
): string => {
  let out = text;
  if (credential.apiKeyEnv !== undefined) {
    out = removeTableKey(out, table, 'api_key');
    out = setTableKey(out, table, 'api_key_env', quoteTomlString(credential.apiKeyEnv));
  } else if (credential.apiKey !== undefined) {
    out = removeTableKey(out, table, 'api_key_env');
    out = setTableKey(out, table, 'api_key', quoteTomlString(credential.apiKey));
  }
  return out;
};

/**
 * Comment-preserving counterpart of applySelectionShape for an existing,
 * parseable settings file: touch only the wizard-owned tables/keys and the
 * selected_model selection, leaving every operator comment and other table
 * byte-for-byte intact.
 */
const applySetupSurgically = (
  text: string,
  draft: ReturnType<typeof parseSetupDraft>,
  credential: ResolvedCredential,
): string => {
  let out = removeTable(text, ['model']);
  if (draft.kind === 'provider') {
    out = removeTable(out, ['models', 'setup']);
    out = setTableKey(out, ['providers', 'setup'], 'base_url', quoteTomlString(draft.baseUrl));
    out = applyCredentialSurgically(out, ['providers', 'setup'], credential);
    out = renderSelectedModel(out, { provider: 'setup', model: draft.model });
    return out;
  }
  out = removeTable(out, ['providers', 'setup']);
  out = setTableKey(out, ['models', 'setup'], 'base_url', quoteTomlString(draft.baseUrl));
  out = setTableKey(out, ['models', 'setup'], 'model', quoteTomlString(draft.model));
  out = applyCredentialSurgically(out, ['models', 'setup'], credential);
  return setSelectedModelInline(out, 'setup');
};

/** Structured TOML update: replaces only the wizard-owned selection and preserves other tables. */
export const saveSetupDraft = async (file: string, rawDraft: unknown): Promise<SetupSaveResult> => {
  const draft = parseSetupDraft(rawDraft);
  validateEndpoint(draft);
  const credential = await resolveSaveCredential(draft, file);

  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const text = (await readSettingsText(file)) ?? '';
  // Parse first: invalid TOML must reject before any write (the test suite
  // asserts the original bytes are untouched).
  const root = parseTomlRoot(text, file);

  let nextText: string;
  // A missing file or the pristine all-comment reference template has no active
  // configuration: generate the live selection plus first-run feature defaults
  // (memory auto/on, approval ask) and the canonical manual exactly once.
  const hasActiveConfig = Object.keys(root).length > 0;
  if (text.trim() === '' || !hasActiveConfig) {
    // Brand-new file: build the live selection and the canonical reference.
    // The wizard owns the active selection; drop the legacy [model] table so
    // its placeholder/stale credentials cannot make parseSettings reject it.
    delete root.model;
    applySelectionShape(root, draft, credential);
    applyFirstRunFeatureConfig(root);
    nextText = withReferenceManual(stringify(root));
  } else {
    // Existing file: edit only the wizard-owned lines/tables so operator
    // comments and unrelated configuration survive. Append the canonical
    // manual only when the file does not already carry one.
    nextText = applySetupSurgically(text, draft, credential);
    if (!nextText.includes(SETUP_MANUAL_HEADING)) {
      nextText = withReferenceManual(nextText);
    }
  }
  // Validate the exact bytes that will be renamed into place so an invalid
  // preserved section never leaves a half-configured file.
  parseSettings(file, nextText, process.env);

  const tempFile = join(dirname(file), `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(tempFile, nextText, { mode: 0o600 });
    await chmod(tempFile, 0o600);
    await renameWithRetry(tempFile, file);
    await chmod(file, 0o600);
  } catch (error) {
    await rm(tempFile, { force: true }).catch(() => undefined);
    throw error;
  }
  return { restartRequired: true, setupRequired: false, settingsPath: file };
};
