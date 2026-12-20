import { userContentToText, toolContentToText, type ChatMessage, type ModelRequest } from '@unagent/contracts';

/**
 * Structured checkpoint prompt. The shape follows what long coding tasks need
 * after compaction: goal, decisions, concrete changes, state, next steps.
 */
export const SUMMARY_INSTRUCTIONS = [
  'You are compacting an AI coding agent\'s earlier conversation into a checkpoint it will continue from.',
  'Write the summary in the same language as the conversation (default: Chinese when the user writes Chinese).',
  'Be dense and concrete; omit greetings, narration and repeated tool output.',
  'Preserve exact identifiers: file paths, function/package names, commands, error strings, branch names and numbers.',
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
