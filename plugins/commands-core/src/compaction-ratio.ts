import type { CommandDefinition } from '@unagent/contracts';

const USAGE = 'usage: /compaction-ratio <ratio>  (0 to 1, for example 0.6 or 0.85)';

const parseRatio = (arg: string | undefined): number | undefined => {
  if (arg === undefined) return undefined;
  const ratio = Number(arg);
  return Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? ratio : undefined;
};

/** Sets the session auto-compaction high-water ratio. */
export const compactionRatioCommand: CommandDefinition = {
  name: 'compaction-ratio',
  description: 'Set the auto-compaction trigger ratio (0..1; default 0.85)',
  argumentHint: '<ratio>',
  selection: 'run',
  async run(ctx) {
    const ratio = parseRatio(ctx.args.split(/\s+/).filter(Boolean)[0]);
    if (ratio === undefined) {
      return { actions: [{ type: 'print', text: USAGE }] };
    }
    await ctx.session.setCompactionTriggerRatio(ratio);
    return {
      actions: [{
        type: 'print',
        text: `auto-compaction trigger ratio set to ${ratio}; it starts at ${Math.round(ratio * 100)}% of the context window`,
      }],
    };
  },
};
