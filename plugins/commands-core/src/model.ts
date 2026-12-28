import { modelChoiceLabel, modelNameFor, modelPollMs, type CommandContext, type CommandDefinition, type CommandResult, type MenuItem, type ModelChoice, type ModelProviderStatus } from '@unagent/contracts';

const DEFAULT_EFFORT = '--default';
const USAGE = `usage: /model [<name> [<effort>] [contextWindow]]`;
const TAB = '#';
const NONE = 'no models are configured; add a [providers.<name>] table to settings.toml';

const print = (text: string): CommandResult => ({ actions: [{ type: 'print', text }] });

/** "128k" / "1M", so a long list stays readable. */
const window = (tokens: number): string => (tokens >= 1_000_000 ? `${Math.round(tokens / 100_000) / 10}M` : `${Math.round(tokens / 1_000)}k`);

/** Accepts tokens as a bare integer, `200k`, or `1M`. */
const parseContextWindow = (arg: string | undefined): number | undefined => {
  if (arg === undefined) return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*(k|m)?$/i.exec(arg.trim());
  if (match === null) return undefined;
  const amount = Number(match[1]);
  const multiplier = match[2]?.toLowerCase() === 'k'
    ? 1_000
    : match[2]?.toLowerCase() === 'm'
      ? 1_000_000
      : 1;
  const tokens = Math.round(amount * multiplier);
  return Number.isInteger(tokens) && tokens >= 1_000 ? tokens : undefined;
};

/** What the endpoint said, in one dim line after the name: window, output limit, inputs, effort ladder. */
const summary = (choice: ModelChoice): string => {
  const info = choice.info;
  const parts = [window(choice.contextWindow)];
  if (info?.maxOutputTokens !== undefined) parts.push(`out ${window(info.maxOutputTokens)}`);
  if (info?.inputModalities !== undefined && info.inputModalities.length > 0) parts.push(info.inputModalities.join('/'));
  if (info?.effortLevels !== undefined && info.effortLevels.length > 0) parts.push(info.effortLevels.join('/'));
  return parts.join(' · ');
};

/** Everything known about a model, shown under the list while it is selected. */
const preview = (choice: ModelChoice, current: string | null | undefined): string[] => {
  const info = choice.info;
  const rows = choice.description === '' ? [] : [choice.description];
  if (info?.displayName !== undefined) rows.push(`name: ${info.displayName}`);
  if (info?.ownedBy !== undefined) rows.push(`from: ${info.ownedBy} (${choice.provider})`);
  else rows.push(`provider: ${choice.provider}`);
  if (info?.id !== undefined) rows.push(`id: ${info.id}`);
  rows.push(`context window: ${window(choice.contextWindow)}`);
  if (info?.maxOutputTokens !== undefined) rows.push(`max output: ${window(info.maxOutputTokens)}`);
  if (info?.effortLevels !== undefined && info.effortLevels.length > 0) {
    rows.push(`effort levels: ${info.effortLevels.join('/')}`);
    if (current !== undefined) rows.push(`current effort: ${current ?? 'default'}`);
  }
  return rows;
};

const item = (choice: ModelChoice, current: string, effort: string | null | undefined): MenuItem => {
  const hasEffort = (choice.info?.effortLevels?.length ?? 0) > 0;
  return {
    label: `${modelChoiceLabel(choice)}${choice.name === current ? '  ✓' : ''}`,
    detail: summary(choice),
    preview: preview(choice, choice.name === current ? effort : undefined),
    command: hasEffort ? `model ${choice.name}` : `tui:form ${choice.name} default`,
  };
};

/** Provider names in the order the directory lists them, so the tabs follow the settings file. */
const providersOf = (models: readonly ModelChoice[]): string[] => [...new Set(models.map((choice) => choice.provider))];

/** Tabs include providers that are still loading or failed, even before their models arrive. */
const tabProviders = (models: readonly ModelChoice[], statuses: readonly { name: string }[]): string[] =>
  [...new Set([...statuses.map((status) => status.name), ...providersOf(models)])];

const statusItems = (
  provider: string,
  status: { state: string; error?: string; stale?: boolean } | undefined,
): MenuItem[] => {
  const rows: MenuItem[] = [];
  if (status?.state === 'loading') {
    rows.push({ label: `Loading models from ${provider}…`, tone: 'muted', loading: true });
  } else if (status?.state === 'error') {
    rows.push({ label: `Failed to load ${provider}: ${status.error ?? 'unknown error'}`, tone: 'error' });
    if (status.stale) rows.push({ label: 'Showing the last cached models.', tone: 'warn' });
  } else if (status?.stale) {
    rows.push({ label: `Live fetch failed; showing cached models: ${status.error ?? 'error'}`, tone: 'warn' });
  }
  rows.push({ label: `↻ Reload ${provider}`, tone: 'muted', command: `model reload ${provider}` });
  return rows;
};

const tabbed = (
  models: readonly ModelChoice[],
  current: string,
  provider: string,
  effort: string | null | undefined,
  statuses: readonly ModelProviderStatus[] = [],
): CommandResult => {
  const providers = tabProviders(models, statuses);
  const here = models.filter((choice) => choice.provider === provider);
  const status = statuses.find((item) => item.name === provider);
  const items: MenuItem[] = [
    ...here.map((choice) => item(choice, current, effort)),
    ...statusItems(provider, status),
  ];
  const lines = [`${here.length} model${here.length === 1 ? '' : 's'} on ${provider} · Enter switches · type to filter · r reloads this provider`];
  if (status?.state === 'loading') lines.push(`Loading ${provider}…`);
  if (status?.state === 'error' && status.error !== undefined) lines.push(`${provider} error: ${status.error}`);
  return {
    actions: [{
      type: 'menu',
      menu: {
        title: `Models · now ${current}`,
        highlight: current,
        ...(providers.length < 2 ? {} : { tabs: providers.map((name) => ({ label: name, command: `model ${TAB}${name}`, active: name === provider })) }),
        lines,
        items,
        empty: NONE,
        // Keep the TUI polling the active tab while its provider is in flight.
        ...(status?.state === 'loading' ? { live: { pollMs: modelPollMs() } } : {}),
      },
    }],
  };
};

const levelsOf = (choice: ModelChoice): readonly string[] => choice.info?.effortLevels ?? [];

/** Second step after choosing a model that declares an effort ladder. */
const effortMenu = (choice: ModelChoice, current: string | null | undefined): CommandResult => {
  const currentLabel = current ?? 'default';
  const items: MenuItem[] = [
    {
      label: 'default',
      detail: current === undefined || current === null ? 'current' : '',
      preview: ["Use this model entry's configured effort, or the provider default when none is set."],
      command: `tui:form ${choice.name} ${DEFAULT_EFFORT}`,
    },
    ...levelsOf(choice).map((level) => ({
      label: level,
      detail: level === current ? 'current' : '',
      preview: [`Send "${level}" as this model's thinking effort.`],
      command: `tui:form ${choice.name} ${level}`,
    })),
  ];
  return {
    actions: [{
      type: 'menu',
      menu: {
        title: `Thinking effort · ${modelChoiceLabel(choice)} · ${currentLabel}`,
        highlight: currentLabel,
        lines: [`Levels come from the model endpoint (or the provider plugin). The field sent is provider-specific.`],
        items,
        back: 'model',
      },
    }],
  };
};

/** Applies a model/effort choice and reports what changed. */
const switchTo = async (
  ctx: CommandContext,
  choice: ModelChoice,
  effort: string | null | undefined,
  contextWindow?: number,
): Promise<CommandResult> => {
  const currentModel = ctx.session.model();
  const currentEffort = ctx.session.reasoningEffort();
  const label = modelChoiceLabel(choice);
  if (
    contextWindow === undefined
    && choice.name === currentModel
    && (effort ?? null) === (currentEffort ?? null)
  ) {
    const suffix = effort === undefined ? '' : ` with effort ${effort ?? 'default'}`;
    return print(`already running ${label}${suffix} (${window(choice.contextWindow)})`);
  }
  const when = await ctx.session.setModel(choice.name, effort, contextWindow);
  const effortLabel = effort === undefined ? '' : ` · effort: ${effort ?? 'default'}`;
  const windowLabel = contextWindow === undefined ? '' : ` · context: ${window(contextWindow)}`;
  return print(`model: ${label} (${window(choice.contextWindow)})${windowLabel}${effortLabel} · ${when === 'now' ? 'switched' : 'switches at the next turn'}`);
};

const initialList = (models: readonly ModelChoice[], current: string, effort: string | null | undefined, statuses: readonly ModelProviderStatus[]): CommandResult => {
  const providers = tabProviders(models, statuses);
  if (providers.length === 0) return print(NONE);
  const provider = models.find((choice) => choice.name === current)?.provider ?? (providers[0] as string);
  return tabbed(models, current, provider, effort, statuses);
};

const providerTab = (models: readonly ModelChoice[], current: string, effort: string | null | undefined, first: string, statuses: readonly ModelProviderStatus[]): CommandResult => {
  const provider = first.slice(TAB.length);
  const providers = tabProviders(models, statuses);
  if (!providers.includes(provider)) return print(`there is no provider named "${provider}"; available: ${providers.join(', ')}`);
  return tabbed(models, current, provider, effort, statuses);
};

const findModelChoice = (models: readonly ModelChoice[], query: string): { choice?: ModelChoice; ambiguous?: ModelChoice[] } => {
  const exact = models.find((choice) => choice.name === query);
  if (exact !== undefined) return { choice: exact };
  const matches = models.filter((choice) => choice.info?.id === query
    || (choice.info?.id !== undefined && modelNameFor(choice.info.id) === query));
  if (matches.length === 1) return { choice: matches[0] };
  if (matches.length > 1) return { ambiguous: matches };
  return {};
};

const notFound = (models: readonly ModelChoice[], name: string): CommandResult => {
  const known = models.map(modelChoiceLabel).join(', ');
  return print(`there is no model named "${name}"${known === '' ? `; ${NONE}` : `; available: ${known}`}`);
};

/** Resolves the optional effort argument and switches; a ladder-bearing model without one asks first. */
const chooseModel = async (
  ctx: CommandContext,
  chosen: ModelChoice,
  effortArg: string | undefined,
  windowArg: string | undefined,
): Promise<CommandResult> => {
  const levels = levelsOf(chosen);
  const contextWindow = parseContextWindow(windowArg);
  if (windowArg !== undefined && contextWindow === undefined) {
    return print(`"${windowArg}" is not a context window; use a token count such as 200k or 1M`);
  }
  if (effortArg === undefined && contextWindow === undefined) {
    return levels.length > 0 ? effortMenu(chosen, ctx.session.reasoningEffort()) : switchTo(ctx, chosen, undefined);
  }
  if (effortArg !== undefined && effortArg !== DEFAULT_EFFORT && levels.length > 0 && !levels.includes(effortArg)) {
    return print(`"${effortArg}" is not an effort level for ${chosen.name}; available: ${levels.join(', ')}`);
  }
  const effort = effortArg === undefined
    ? (contextWindow === undefined ? undefined : ctx.session.reasoningEffort())
    : effortArg === DEFAULT_EFFORT ? null : effortArg;
  return switchTo(ctx, chosen, effort, contextWindow);
};

/** `/model`: the models of one provider, one tab each; choosing one may then ask for its effort. */
export const modelCommand: CommandDefinition = {
  name: 'model',
  description: 'List the models this session may run, or switch to one and set its effort/context window',
  argumentHint: '[name] [effort] [contextWindow]',
  selection: 'run',
  async run(ctx) {
    const current = ctx.session.model();
    const effort = ctx.session.reasoningEffort();
    const [first, second, third, extra] = ctx.args.split(/\s+/).filter((word) => word !== '');

    // Non-blocking snapshot: rebuild from whatever background discovery has
    // stored and make sure a fetch is running; never await every provider here.
    const snapshot = async (): Promise<{ models: readonly ModelChoice[]; statuses: readonly ModelProviderStatus[] }> => {
      await ctx.session.syncModels?.();
      const statuses = await ctx.session.modelProviderStatuses?.() ?? [];
      return { models: ctx.session.models(), statuses };
    };

    if (first === undefined) {
      const { models, statuses } = await snapshot();
      return initialList(models, current, effort, statuses);
    }
    // Manual reload scoped to one provider/tab (the `r` key runs this too).
    if (first === 'reload') {
      const provider = second;
      if (provider === undefined || extra !== undefined) return print(USAGE);
      await ctx.session.refreshModelProvider?.(provider);
      const { models, statuses } = await snapshot();
      return tabbed(models, current, provider, effort, statuses);
    }
    if (extra !== undefined) return print(USAGE);
    if (first.startsWith(TAB)) {
      const { models, statuses } = await snapshot();
      return providerTab(models, current, effort, first, statuses);
    }
    const models = ctx.session.models();
    const found = findModelChoice(models, first);
    if (found.ambiguous !== undefined) {
      const choices = found.ambiguous.map(modelChoiceLabel).join(', ');
      return print(`model "${first}" is ambiguous across providers; use the provider-qualified key: ${choices}`);
    }
    if (found.choice === undefined) return notFound(models, first);
    const secondIsWindow = parseContextWindow(second) !== undefined;
    return chooseModel(
      ctx,
      found.choice,
      secondIsWindow ? undefined : second,
      secondIsWindow ? second : third,
    );
  },
};
