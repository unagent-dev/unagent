import { configObject, configString, definePlugin } from '@unagent/contracts';
import { createPromptBuilder, defaultUnagentHome } from './prompt.ts';

export { BASE_PROMPT, buildBasePrompt, createPromptBuilder, defaultPromptBuilder } from './prompt.ts';
export {
  AGENTS_FILE,
  DEFAULT_AGENTS_MAX_CHARS,
  defaultCrossAgentHome,
  defaultUnagentHome,
  displayAgentsPath,
  discoverAgentsFiles,
  findProjectChain,
  loadAgentsPrompt,
  type AgentsFileReport,
  type AgentsFileStatus,
  type AgentsPromptOptions,
  type AgentsPromptResult,
} from './agents-files.ts';

export interface PromptDefaultConfig {
  /** unAgent state directory used to locate user-level AGENTS.md. */
  home: string;
}

/** Base instructions plus vendor-neutral and workspace AGENTS.md files. */
export const promptDefault = definePlugin<PromptDefaultConfig>({
  name: 'prompt-default',
  provides: ['prompt'],
  resolveConfig(raw) {
    const config = configObject('prompt-default', raw);
    return {
      home: configString('prompt-default', config, 'home', defaultUnagentHome()),
    };
  },
  apply(ctx, config) {
    ctx.provide('prompt', createPromptBuilder({ unagentHome: config.home }));
  },
});
