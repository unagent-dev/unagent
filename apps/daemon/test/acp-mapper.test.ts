import { describe, expect, it } from 'vitest';
import {
  approvalOptions,
  decisionFromOptionId,
  mcpServersFromAcp,
  normalizeTitle,
  promptFromAcpBlocks,
  toolKindForName,
  toolTitle,
  usageUpdate,
} from '../src/acp/acp-mapper.ts';

describe('ACP mappers', () => {
  it('converts stdio env arrays and HTTP headers into unAgent records', () => {
    const servers = mcpServersFromAcp([
      {
        name: 'stdio',
        type: 'stdio',
        command: '/bin/echo',
        args: ['hello'],
        env: [{ name: 'FOO', value: 'bar' }],
      },
      {
        name: 'http',
        type: 'http',
        url: 'https://example.test/mcp',
        headers: [{ name: 'X-Token', value: 'secret' }],
      },
    ]);
    expect(servers).toEqual([
      { name: 'stdio', config: { type: 'stdio', command: '/bin/echo', args: ['hello'], env: { FOO: 'bar' } } },
      { name: 'http', config: { type: 'http', url: 'https://example.test/mcp', headers: { 'X-Token': 'secret' } } },
    ]);
  });

  it('infers stdio/http when ACP omits the optional type and env/header fields', () => {
    expect(mcpServersFromAcp([
      { name: 't3', command: '/bin/echo', args: ['hi'] },
      { name: 'remote', url: 'https://example.test/mcp' },
    ])).toEqual([
      { name: 't3', config: { type: 'stdio', command: '/bin/echo', args: ['hi'], env: {} } },
      { name: 'remote', config: { type: 'http', url: 'https://example.test/mcp', headers: {} } },
    ]);
  });

  it('rejects SSE because unAgent only supports stdio and HTTP', () => {
    expect(() => mcpServersFromAcp([{ name: 'sse', type: 'sse', url: 'https://example.test', headers: [] }]))
      .toThrow(/SSE/);
  });

  it('extracts text and supported image blocks', () => {
    const input = promptFromAcpBlocks([
      { type: 'text', text: 'look' },
      { type: 'image', mimeType: 'image/png', data: 'AAAA' },
    ]);
    expect(input).toEqual({
      text: 'look',
      images: [{ mediaType: 'image/png', data: 'AAAA' }],
    });
  });

  it('maps tool names to ACP kinds and readable titles', () => {
    expect(toolKindForName('read_file')).toBe('read');
    expect(toolKindForName('write_file')).toBe('edit');
    expect(toolKindForName('run_shell')).toBe('execute');
    expect(toolTitle('read_file', { path: '/tmp/a.txt' })).toBe('Read /tmp/a.txt');
    expect(toolTitle('run_shell', { command: 'ls -la' })).toBe('Run ls -la');
  });

  it('maps all four permission choices to kernel decision/scope', () => {
    expect(decisionFromOptionId('allow_once')).toEqual({ decision: 'allow', scope: 'once' });
    expect(decisionFromOptionId('allow_always')).toEqual({ decision: 'allow', scope: 'session' });
    expect(decisionFromOptionId('reject_once')).toEqual({ decision: 'deny', scope: 'once' });
    expect(decisionFromOptionId('reject_always')).toEqual({ decision: 'deny', scope: 'session' });
    expect(decisionFromOptionId('unknown')).toBeUndefined();
    expect(approvalOptions().map((option) => option.optionId)).toEqual([
      'allow_once', 'allow_always', 'reject_once', 'reject_always',
    ]);
  });

  it('normalizes titles and maps usage updates', () => {
    expect(normalizeTitle('  hello\n world  ')).toBe('hello world');
    expect(() => normalizeTitle('   ')).toThrow(/empty/);
    expect(usageUpdate({ input: 10, output: 5 }, 100)).toEqual({
      sessionUpdate: 'usage_update',
      used: 15,
      size: 100,
    });
  });
});
