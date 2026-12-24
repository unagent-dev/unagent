import { deriveMessages, estimateRequestTokens, type ChatMessage, type SessionEvent } from '@unagent/contracts';
import { capToolMessages, eventsAfter, projectFrom, type CompactionAnchor } from './project.ts';

export interface CompactPlan {
  /** Last seq covered by the new summary: a `turn/completed`, or the event before a `step/started` of the running turn. */
  throughSeq: number;
  /** Completed turns kept verbatim after the boundary. */
  keepRecentTurns: number;
  /** Events fed to the summarizer: the previous summary (if any) plus covered events. */
  sourceMessages: ChatMessage[];
  /** Whole oldest groups dropped to fit `maxSourceChars`. */
  omittedGroups: number;
}

/**
 * Successfully completed turn boundaries after the previous anchor, oldest first.
 * Failed/interrupted turns are excluded: their tail may hold partial tool state,
 * and counting them would also shift the "keep the last N turns" arithmetic.
 */
const completedTurnSeqs = (events: readonly SessionEvent[], afterSeq: number): number[] =>
  events
    .filter(
      (event): event is Extract<SessionEvent, { type: 'turn/completed' }> =>
        event.type === 'turn/completed' && event.seq > afterSeq && event.outcome.status === 'completed',
    )
    .map((event) => event.seq);

/**
 * Splits messages into groups starting at a user message (not an automated notice), so trimming never
 * separates an assistant toolCalls message from its tool results. Leading
 * non-user messages form the first group.
 */
export const groupMessages = (messages: readonly ChatMessage[]): ChatMessage[][] => {
  const groups: ChatMessage[][] = [];
  for (const message of messages) {
    if (message.role === 'user' || groups.length === 0) groups.push([message]);
    else groups[groups.length - 1]?.push(message);
  }
  return groups;
};

const jsonChars = (messages: readonly ChatMessage[]): number => JSON.stringify(messages).length;

/** Tool results are cut to this many chars when the source is over budget; whole groups are dropped only after that. */
const SOURCE_TOOL_CHARS = 2_000;

/** Splits off a group at every user or assistant message; a call still stays with its results. */
const groupSteps = (messages: readonly ChatMessage[]): ChatMessage[][] => {
  const groups: ChatMessage[][] = [];
  for (const message of messages) {
    if (message.role !== 'tool' || groups.length === 0) groups.push([message]);
    else groups[groups.length - 1]?.push(message);
  }
  return groups;
};

/** Shrinks tool results, then drops whole oldest groups, until the source fits the character budget. */
const fitSource = (messages: ChatMessage[], maxSourceChars: number): { messages: ChatMessage[]; omittedGroups: number } => {
  if (maxSourceChars <= 0 || jsonChars(messages) <= maxSourceChars) return { messages, omittedGroups: 0 };
  const capped = capToolMessages(messages, SOURCE_TOOL_CHARS);
  const turns = groupMessages(capped);
  // One long turn is a single group, so it is trimmed step by step instead.
  const groups = turns.length > 1 ? turns : groupSteps(capped);
  let size = jsonChars(capped);
  let omittedGroups = 0;
  while (groups.length > 1 && size > maxSourceChars) {
    size -= jsonChars(groups.shift() ?? []);
    omittedGroups += 1;
  }
  // Never drop the final group; if it alone exceeds the budget the summarizer still gets it.
  return { messages: groups.flat(), omittedGroups };
};

export interface PlanOptions {
  keepRecentTurns: number;
  maxSourceChars: number;
}

/** Summarizer input for everything the model currently sees up to `throughSeq`. */
const planThrough = (
  events: readonly SessionEvent[],
  anchor: CompactionAnchor | null,
  throughSeq: number,
  options: PlanOptions,
): CompactPlan => {
  const covered = eventsAfter(events, anchor?.throughSeq ?? 0).filter((event) => event.type === 'input/accepted' || event.seq <= throughSeq);
  const fitted = fitSource(deriveMessages(covered), options.maxSourceChars);
  // The previous summary is the only record of what it covers, so it is never trimmed.
  const head = anchor === null ? [] : [summarySourceMessage(anchor.summary)];
  // Some endpoints reject a conversation that does not open with a user message.
  const opening: ChatMessage[] = head.length === 0 && fitted.messages[0]?.role !== 'user'
    ? [{ role: 'user', content: `[${fitted.omittedGroups} earlier message group(s) omitted]` }]
    : head;
  return {
    throughSeq,
    keepRecentTurns: options.keepRecentTurns,
    sourceMessages: [...opening, ...fitted.messages],
    omittedGroups: fitted.omittedGroups,
  };
};

/**
 * Decides what /compact summarizes. Only completed turns are covered, so a
 * running turn's tool calls are never cut. Returns null when there are not
 * enough completed turns older than the kept tail.
 */
export const planCompaction = (
  events: readonly SessionEvent[],
  anchor: CompactionAnchor | null,
  options: PlanOptions,
): CompactPlan | null => {
  const boundaries = completedTurnSeqs(events, anchor?.throughSeq ?? 0);
  const cutIndex = boundaries.length - options.keepRecentTurns;
  if (cutIndex <= 0) return null;
  const throughSeq = boundaries[cutIndex - 1];
  return throughSeq === undefined ? null : planThrough(events, anchor, throughSeq, options);
};

/**
 * Every place history can be cut without separating a tool call from its
 * result, oldest first: the end of any turn (a failed or interrupted turn has
 * all its calls closed by then), and each finished step of the running turn.
 * The latest finished step always stays, so the model sees what it just did.
 */
const safeCuts = (events: readonly SessionEvent[], afterSeq: number): number[] => {
  const ends = events.filter((event) => event.type === 'turn/completed').map((event) => event.seq);
  const lastEnd = ends.at(-1) ?? 0;
  const steps = events.filter((event) => event.type === 'step/started' && event.seq > lastEnd).map((event) => event.seq);
  // steps[0] opens the turn and the last one is the request being built.
  return [...ends, ...steps.slice(1, -1).map((seq) => seq - 1)].filter((seq) => seq > afterSeq);
};

export interface SalvagePlanOptions extends PlanOptions {
  /** History left after the cut should be at most this many estimated tokens. */
  targetTokens: number;
  /** The projection's tool-result cap, so the size check sees what the model will. */
  maxToolResultChars: number;
}

/**
 * Decides what automatic compaction summarizes. The turn-based plan wins when
 * it frees enough room. Otherwise this cuts deeper, into the running turn if
 * needed, at the earliest safe point whose remaining history fits the target.
 */
export const planSalvage = (
  events: readonly SessionEvent[],
  anchor: CompactionAnchor | null,
  options: SalvagePlanOptions,
): CompactPlan | null => {
  const fits = (throughSeq: number): boolean =>
    estimateRequestTokens({ system: '', messages: projectFrom(events, throughSeq, options.maxToolResultChars), tools: [] }) <= options.targetTokens;
  const byTurn = planCompaction(events, anchor, options);
  if (byTurn !== null && fits(byTurn.throughSeq)) return byTurn;

  const cuts = safeCuts(events, Math.max(anchor?.throughSeq ?? 0, byTurn?.throughSeq ?? 0));
  if (cuts.length === 0) return byTurn;
  // A later cut always leaves less, so the earliest one that fits can be bisected.
  let low = 0;
  let high = cuts.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (fits(cuts[middle] as number)) high = middle;
    else low = middle + 1;
  }
  return planThrough(events, anchor, cuts[low] as number, { ...options, keepRecentTurns: 0 });
};

/** Previous summary handed to the summarizer for chain compaction. */
const summarySourceMessage = (summary: string): ChatMessage => ({
  role: 'user',
  content: `<previous-summary>\n${summary}\n</previous-summary>\nMerge it with the new conversation segment into one updated summary.`,
});
