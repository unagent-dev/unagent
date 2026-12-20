import type { ModelRequest } from '@unagent/contracts';
import { describe, expect, it, vi } from 'vitest';
import { OpenAiCompatProvider } from '../src/provider.ts';

const sse = 'data: {"choices":[{"delta":{"content":"{}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n';

describe('OpenAiCompatProvider structured-output fallback', () => {
  it('retries once without response_format after a 400 about the field', async () => {
    const bodies: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body));
      if (bodies.length === 1) return new Response('response_format is not supported by this endpoint', { status: 400 });
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const provider = new OpenAiCompatProvider({ baseUrl: 'http://x/v1', model: 'm', apiKey: 'k', headers: {}, includeUsage: true, fetch: fetchMock as unknown as typeof fetch });
    const request = { system: '', messages: [{ role: 'user', content: 'go' }], tools: [], outputSchema: { type: 'object' } } as unknown as ModelRequest;
    const events = [];
    for await (const event of provider.stream(request, new AbortController().signal)) events.push(event);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies[0]).toContain('response_format');
    expect(bodies[1]).not.toContain('response_format');
    expect(events.some((e) => e.type === 'text.delta')).toBe(true);
  });
});
