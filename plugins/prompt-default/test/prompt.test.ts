import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BASE_PROMPT,
  buildBasePrompt,
  createPromptBuilder,
  discoverAgentsFiles,
  findProjectChain,
  loadAgentsPrompt,
} from '../src/index.ts';

describe('layered AGENTS.md prompt files', () => {
  let root = '';

  afterEach(async () => {
    if (root !== '') await rm(root, { recursive: true, force: true });
  });

  const setup = async (): Promise<{ crossHome: string; ownHome: string; repo: string; pkg: string }> => {
    root = await mkdtemp(join(tmpdir(), 'prompt-agents-'));
    const crossHome = join(root, 'cross-home');
    const ownHome = join(root, 'unagent-home');
    const repo = join(root, 'repo');
    const pkg = join(repo, 'packages', 'tui');
    await Promise.all([
      mkdir(crossHome, { recursive: true }),
      mkdir(ownHome, { recursive: true }),
      mkdir(join(repo, '.git'), { recursive: true }),
      mkdir(pkg, { recursive: true }),
    ]);
    return { crossHome, ownHome, repo, pkg };
  };

  it('finds the chain from the git root down to cwd', async () => {
    const { repo, pkg } = await setup();
    await expect(findProjectChain(pkg)).resolves.toEqual([repo, join(repo, 'packages'), pkg]);
  });

  it('loads global, repository and nested files in broad-to-specific order', async () => {
    const { crossHome, ownHome, repo, pkg } = await setup();
    await Promise.all([
      writeFile(join(crossHome, 'AGENTS.md'), 'CROSS_GLOBAL_RULE'),
      writeFile(join(ownHome, 'AGENTS.md'), 'OWN_GLOBAL_RULE'),
      writeFile(join(repo, 'AGENTS.md'), 'ROOT_REPO_RULE'),
      writeFile(join(pkg, 'AGENTS.md'), 'NESTED_PACKAGE_RULE'),
    ]);

    const result = await loadAgentsPrompt(pkg, { crossAgentHome: crossHome, unagentHome: ownHome });
    const section = result.section ?? '';

    expect(section).toContain('CROSS_GLOBAL_RULE');
    expect(section).toContain('OWN_GLOBAL_RULE');
    expect(section).toContain('ROOT_REPO_RULE');
    expect(section).toContain('NESTED_PACKAGE_RULE');
    expect(section.indexOf('CROSS_GLOBAL_RULE')).toBeLessThan(section.indexOf('OWN_GLOBAL_RULE'));
    expect(section.indexOf('OWN_GLOBAL_RULE')).toBeLessThan(section.indexOf('ROOT_REPO_RULE'));
    expect(section.indexOf('ROOT_REPO_RULE')).toBeLessThan(section.indexOf('NESTED_PACKAGE_RULE'));
    expect(result.files).toHaveLength(4);
  });

  it('does not walk above cwd when there is no git boundary', async () => {
    root = await mkdtemp(join(tmpdir(), 'prompt-agents-no-git-'));
    const parent = join(root, 'parent');
    const cwd = join(parent, 'project');
    const homes = join(root, 'missing-homes');
    await mkdir(cwd, { recursive: true });
    await writeFile(join(parent, 'AGENTS.md'), 'PARENT_SHOULD_NOT_LOAD');
    await writeFile(join(cwd, 'AGENTS.md'), 'CWD_SHOULD_LOAD');

    const result = await loadAgentsPrompt(cwd, {
      crossAgentHome: join(homes, 'cross'),
      unagentHome: join(homes, 'own'),
    });
    const section = result.section ?? '';

    expect(section).toContain('CWD_SHOULD_LOAD');
    expect(section).not.toContain('PARENT_SHOULD_NOT_LOAD');
  });

  it('deduplicates the same absolute candidate path', async () => {
    const { pkg, ownHome } = await setup();
    await writeFile(join(ownHome, 'AGENTS.md'), 'SAME_GLOBAL_RULE');

    const paths = await discoverAgentsFiles(pkg, {
      crossAgentHome: ownHome,
      unagentHome: ownHome,
    });
    const globalPaths = paths.filter((path) => path === join(ownHome, 'AGENTS.md'));

    expect(globalPaths).toHaveLength(1);

    const result = await loadAgentsPrompt(pkg, {
      crossAgentHome: ownHome,
      unagentHome: ownHome,
    });
    expect(result.files.filter((file) => file.path === join(ownHome, 'AGENTS.md'))).toHaveLength(1);
  });

  it('renders identical relative headers across differently rooted worktrees for prompt-cache reuse', async () => {
    const base = await mkdtemp(join(tmpdir(), 'prompt-agents-cache-'));
    const sections: string[] = [];
    try {
      for (const slug of ['team-alpha', 'team-beta']) {
        const repo = join(base, slug, 'repo');
        await mkdir(join(repo, '.git'), { recursive: true });
        await writeFile(join(repo, 'AGENTS.md'), 'SHARED_REPO_RULE');
        const result = await loadAgentsPrompt(repo, {
          crossAgentHome: join(base, 'missing-cross'),
          unagentHome: join(base, 'missing-own'),
        });
        sections.push(result.section ?? '');
      }

      expect(sections[0]).toBe(sections[1]);
      expect(sections[0]).toContain('## AGENTS.md');
      expect(sections[0]).not.toContain('team-alpha');
      expect(sections[0]).not.toContain('team-beta');
      // Reports keep the resolved absolute path for diagnostics.
      const report = await loadAgentsPrompt(join(base, 'team-alpha', 'repo'), {
        crossAgentHome: join(base, 'missing-cross'),
        unagentHome: join(base, 'missing-own'),
      });
      expect(report.files[0]?.path).toBe(join(base, 'team-alpha', 'repo', 'AGENTS.md'));
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('preserves closer files first under the character budget and reports omissions', async () => {
    const { ownHome, repo, pkg } = await setup();
    await writeFile(join(repo, 'AGENTS.md'), 'ROOT_' + 'r'.repeat(80));
    await writeFile(join(pkg, 'AGENTS.md'), 'PKG_' + 'p'.repeat(160));

    const result = await loadAgentsPrompt(pkg, {
      crossAgentHome: join(root, 'missing-cross'),
      unagentHome: ownHome,
      maxChars: 100,
    });

    const byPath = new Map(result.files.map((file) => [file.path, file]));
    const nested = byPath.get(join(pkg, 'AGENTS.md'));
    const rootFile = byPath.get(join(repo, 'AGENTS.md'));

    expect(nested?.status).toBe('truncated');
    expect(nested?.includedChars).toBe(100);
    expect(rootFile?.status).toBe('omitted');
    expect(result.section).toContain('PKG_');
    expect(result.section).toContain('[Omitted:');
    // Project headers are cwd-relative (pkg is repo/packages/tui), not absolute.
    expect(result.section).toContain('../../AGENTS.md');
    expect(result.section).not.toContain(repo);
    expect(result.section).not.toContain('ROOT_rrrrrr');
  });

  it('includes agent cleanup hygiene and visible tool narration in the base prompt', () => {
    expect(BASE_PROMPT).toContain('close each finished one with agent_close');
    expect(BASE_PROMPT).toContain('use agent_list and close leftovers');
    expect(BASE_PROMPT).toContain('Before each batch of tool calls');
    expect(BASE_PROMPT).toContain('not only in reasoning');
    expect(BASE_PROMPT).toContain('Use update_plan only for genuinely multi-step work');
    expect(BASE_PROMPT).toContain('do the work directly without creating a plan');
  });

  it('returns the base prompt when no AGENTS.md exists and appends the section through the builder', async () => {
    const { crossHome, ownHome, pkg } = await setup();
    const emptyBuilder = createPromptBuilder({ crossAgentHome: crossHome, unagentHome: ownHome });
    await expect(emptyBuilder.build(pkg)).resolves.toBe(BASE_PROMPT);

    await writeFile(join(pkg, 'AGENTS.md'), 'ALWAYS_USE_PNPM');
    const prompt = await createPromptBuilder({ crossAgentHome: crossHome, unagentHome: ownHome }).build(pkg);
    expect(prompt.startsWith(BASE_PROMPT)).toBe(true);
    expect(prompt).toContain('# AGENTS.md');
    expect(prompt).toContain('ALWAYS_USE_PNPM');
  });
});

describe('tool-gated base guidance', () => {
  const askHumanHint = 'call ask_human instead of only asking in prose';

  it('keeps the historical prompt when no tool names are supplied', () => {
    expect(buildBasePrompt(undefined)).toBe(BASE_PROMPT);
    expect(buildBasePrompt()).toBe(BASE_PROMPT);
  });

  it('keeps the ask_human hint when the tool is available', () => {
    expect(buildBasePrompt(['ask_human', 'shell'])).toContain(askHumanHint);
  });

  it('removes hints for tools that are disabled and keeps the rest', () => {
    const prompt = buildBasePrompt(['shell', 'read_file', 'update_plan', 'agent_close']);
    expect(prompt).not.toContain('ask_human');
    expect(prompt).not.toContain('agent_close');
    expect(prompt).toContain('Use update_plan only for genuinely multi-step work');
    expect(buildBasePrompt(['shell'])).not.toContain('update_plan');
    expect(buildBasePrompt(['shell'])).toContain('Before each batch of tool calls');
  });
});
