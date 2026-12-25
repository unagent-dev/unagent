import type { ToolDefinition } from '@unagent/contracts';

const WORD = /[A-Za-z0-9]+/g;

/** Lower-cased words: `read_file`, `readFile` and `ReadFile2` all give `read`, `file`. */
const tokenize = (text: string): string[] =>
  text.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/).flatMap((part) => part.split(/(?<=[A-Za-z])(?=[0-9])/))
    .filter((part) => part !== '').map((part) => part.toLowerCase());

const wordsOf = (text: string): string[] => (text.match(WORD) ?? []).map((word) => word.toLowerCase());

/** Lower-cased words of a tool's parameter names and their descriptions. */
const parameterWords = (input: ToolDefinition['input']): string[] => {
  const properties = input.properties;
  if (properties === undefined || typeof properties !== 'object' || properties === null) return [];
  return Object.entries(properties as Record<string, unknown>).flatMap(([key, schema]) => {
    const description = typeof schema === 'object' && schema !== null ? (schema as { description?: unknown }).description : undefined;
    return [...tokenize(key), ...(typeof description === 'string' ? wordsOf(description) : [])];
  });
};

interface Scored {
  tool: ToolDefinition;
  score: number;
}

/**
 * What one query word is worth in each field of a tool; 0 when it is not there.
 * A word may be a prefix of a name or parameter word only from three letters
 * on, and a substring of the description only from four. Words shorter than
 * three letters ("a", "cp") only count as a whole word of the name, so a
 * description containing "a" does not match every search.
 */
const weightOf = (word: string, tool: ToolDefinition, name: readonly string[], parameters: readonly string[], description: readonly string[]): number => {
  const prefix = (words: readonly string[]): boolean => words.some((part) => part.startsWith(word));
  if (name.includes(word)) return 8;
  if (word.length < 3) return 0;
  if (prefix(name)) return 5;
  if (parameters.includes(word) || (word.length >= 3 && prefix(parameters))) return 3;
  if (description.includes(word)) return 2;
  if (word.length >= 4 && tool.description.toLowerCase().includes(word)) return 1;
  return 0;
};

/**
 * A match worth less than this share of the best one is not returned: a search
 * for "list directory" should load `list_dir` and not every `*_list` tool,
 * because each loaded schema stays in the session's requests from then on.
 */
const MATCH_CUTOFF = 0.7;

/**
 * Keyword ranking over the name, the parameter names and the description. Every
 * query word counts once per field it matches, the name weighing most, and a
 * tool matching more of the query outranks one matching less of it. Tools that
 * match no query word, or distinctly less than the best match, are left out.
 */
export const rankTools = (tools: readonly ToolDefinition[], query: string): ToolDefinition[] => {
  const words = [...new Set(wordsOf(query))];
  if (words.length === 0) return [];
  const scored: Scored[] = [];
  for (const tool of tools) {
    // Like Codex's search text: the whole name as well as its parts, so `readPage` matches whether or not it is split.
    const name = [tool.name.toLowerCase(), ...tokenize(tool.name)];
    const parameters = parameterWords(tool.input);
    const description = wordsOf(tool.description);
    let weight = 0;
    let matched = 0;
    for (const word of words) {
      const points = weightOf(word, tool, name, parameters, description);
      if (points === 0) continue;
      matched += 1;
      weight += points;
    }
    if (matched > 0) scored.push({ tool, score: weight * (0.5 + (0.5 * matched) / words.length) });
  }
  const ranked = scored.sort((left, right) => right.score - left.score || left.tool.name.localeCompare(right.tool.name));
  return ranked.filter(({ score }) => score >= (ranked[0]?.score ?? 0) * MATCH_CUTOFF).map(({ tool }) => tool);
};
