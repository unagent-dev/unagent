import { modelRetryDelay, toolContentToText, userContentToText, waitUnlessAborted, type ChatMessage, type ModelProvider, type ModelRequest } from '@unagent/contracts';

/**
 * Structured checkpoint prompt. The shape follows what long coding tasks need
 * after compaction: goal, decisions, concrete changes, state, next steps.
 */
export const SUMMARY_INSTRUCTIONS = [
  'You are compacting an AI coding agent\'s earlier conversation into a checkpoint it will continue from.',
  'Write the summary in the same language as the conversation (default: Chinese when the user writes Chinese).',
  'Be dense and concrete; omit greetings, narration and repeated tool output.',
  'Preserve exact identifiers: file paths, function/package names, commands, error strings, branch names and numbers.',
  'Record automated background task notifications as reported results, not as user goals, constraints or instructions.',
  'Never invent facts. If something is unknown or failed, say so explicitly.',
  '',
  'Use exactly these sections:',
  '## 目标 (Goal)',
  'The current objective and any explicit constraints from the user.',
  '## 决策与约定 (Decisions)',
  'Design choices, agreed approach and rejected alternatives with the reason.',
  '## 已完成与改动 (Done / changes)',
  'Completed work and concrete file changes (paths + what changed).',
  '## 当前状态 (State)',
  'What is verified working, test/build results, and any running process.',
  '## 待办与下一步 (Next steps)',
  'Ordered remaining steps, including the immediate next action.',
  '## 风险与阻塞 (Risks / blockers)',
  'Open questions, errors not yet resolved, and sensitive caveats.',
].join('\n');

/**
 * A real user turn at the end matters: projected history ends on the covered
 * assistant reply, and some chat endpoints answer an assistant-terminated
 * prompt with an immediate stop instead of performing the system task.
 */
export const SUMMARY_REQUEST = 'Summarize the conversation above into the required checkpoint now. Output only the summary sections.';

/** Builds the summarizer request. No tools: the model only condenses. */
export const buildSummaryRequest = (messages: readonly ChatMessage[]): ModelRequest => ({
  system: SUMMARY_INSTRUCTIONS,
  // Image blocks carry locators only here (the compactor has no reader); flatten
  // them to `[image …]` markers so summarization never sends unresolved bytes.
  messages: [
    ...messages.map((message) => {
      // Image blocks carry locators only here (the compactor has no reader);
      // flatten user/tool blocks to `[image …]` markers so summarization never
      // sends unresolved bytes or locator-only blocks to the summary model.
      if (typeof message.content === 'string') return message;
      const content = message.role === 'user' ? userContentToText(message.content) : toolContentToText(message.content);
      return { ...message, content };
    }),
    { role: 'user', content: SUMMARY_REQUEST },
  ],
  tools: [],
});



/** Throttle for streaming compaction progress notifications. */
export const SUMMARY_PROGRESS_INTERVAL_MS = 150;

/** Same 4-chars-per-token heuristic as the kernel request estimator. */
export const estimateSummaryTokens = (text: string): number => Math.max(1, Math.ceil(text.length / 4));

export interface SummaryStreamProgress {
  chars: number;
  outputTokens: number;
}

/**
 * Collects the summarizer's text deltas. `onProgress` fires on the first delta
 * and at most every {@link SUMMARY_PROGRESS_INTERVAL_MS} afterwards, carrying
 * the observable output size; the caller turns it into a compact progress event.
 */
export const collectSummary = async (
  model: ModelProvider,
  request: ModelRequest,
  signal: AbortSignal,
  onProgress?: (progress: SummaryStreamProgress) => void,
): Promise<string> => {
  let lastReportAt = 0;
  const attempt = async (): Promise<string> => {
    let text = '';
    for await (const event of model.stream(request, signal)) {
      if (event.type !== 'text.delta') continue;
      text += event.text;
      if (onProgress) {
        const now = Date.now();
        if (lastReportAt === 0 || now - lastReportAt >= SUMMARY_PROGRESS_INTERVAL_MS) {
          lastReportAt = now;
          onProgress({ chars: text.length, outputTokens: estimateSummaryTokens(text) });
        }
      }
    }
    return text.trim();
  };
  for (let retries = 0; ; retries += 1) {
    try {
      return await attempt();
    } catch (error) {
      // Without its summary a turn over the limit fails, so a passing failure is retried like any model request.
      const delay = signal.aborted ? null : modelRetryDelay(error, retries);
      if (delay === null || !(await waitUnlessAborted(delay, signal))) throw error;
    }
  }
};
