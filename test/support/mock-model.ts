import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** What the endpoint answers to one model request. */
export type MockReply =
  | { text: string }
  | { tool: string; args: Record<string, unknown> }
  | { status: number; error: string; headers?: Record<string, string> };

export interface MockMessage {
  role: string;
  content: unknown;
}

export interface MockRequest {
  path: string;
  messages: MockMessage[];
  tools: string[];
}

export interface MockModel {
  baseUrl: string;
  /** Every request that reached an endpoint, in order. */
  requests: MockRequest[];
  stop(): Promise<void>;
}

interface WireBody {
  messages?: MockMessage[];
  tools?: { function?: { name?: string } }[];
}

const readBody = async (request: IncomingMessage): Promise<WireBody> => {
  let text = '';
  for await (const chunk of request) text += String(chunk);
  return text === '' ? {} : (JSON.parse(text) as WireBody);
};

const sendError = (response: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void => {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify({ error: { message } }));
};

const sendStream = (response: ServerResponse, reply: { text: string } | { tool: string; args: Record<string, unknown> }, index: number): void => {
  const delta = 'text' in reply
    ? { content: reply.text }
    : { tool_calls: [{ index: 0, id: `call_${index}`, type: 'function', function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }] };
  const chunks = [
    { choices: [{ index: 0, delta, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'text' in reply ? 'stop' : 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } } },
  ];
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end('data: [DONE]\n\n');
};

/**
 * A local Chat Completions endpoint. `answer` picks the reply for each request
 * from its zero-based index and body. Other routes, `/responses` included,
 * return 404, which is what an endpoint without that protocol does.
 */
export const startMockModel = async (answer: (index: number, request: MockRequest) => MockReply): Promise<MockModel> => {
  const requests: MockRequest[] = [];
  let answered = 0;
  const server = createServer((request, response) => {
    void (async () => {
      const body = await readBody(request);
      const seen: MockRequest = {
        path: request.url ?? '',
        messages: body.messages ?? [],
        tools: (body.tools ?? []).flatMap((tool) => (tool.function?.name === undefined ? [] : [tool.function.name])),
      };
      requests.push(seen);
      if (seen.path !== '/v1/chat/completions') return sendError(response, 404, 'not found');
      const index = answered;
      answered += 1;
      const reply = answer(index, seen);
      if ('status' in reply) return sendError(response, reply.status, reply.error, reply.headers);
      return sendStream(response, reply, index);
    })().catch((error: unknown) => sendError(response, 500, String(error)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    stop: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
};
