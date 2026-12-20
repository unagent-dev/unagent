import type { ApprovalResponse, Approver, ToolDefinition } from '@unagent/contracts';
import { describe, expect, it, vi } from 'vitest';
import { requestApproval } from '../src/tools/approval.ts';
import type { EventLog } from '../src/log/event-log.ts';

const tool: ToolDefinition = { name: 'shell', description: '', input: { type: 'object' }, annotations: {}, execute: async () => ({ status: 'ok', output: null }) };
const call = { id: 'call-1' as never, name: 'shell', args: {} };
const log = { append: vi.fn(async () => undefined) } as unknown as EventLog;
const signal = new AbortController().signal;

const run = (timeoutMs: number, approver: Approver) =>
  requestApproval({
    log, sessionId: 's-1' as never, call, tool, signal, timeoutMs,
    now: () => 1_000, risk: 'high', approver, session: null,
  });

describe('approval timeout (Claude Code parity)', () => {
  it('does not expire when timeoutMs is 0 and honors the answer', async () => {
    let respond: ((r: ApprovalResponse) => void) | undefined;
    const approver: Approver = {
      request: vi.fn((_req, sig) => new Promise<ApprovalResponse>((resolve) => { respond = resolve; void sig; })),
    };
    const pending = run(0, approver);
    await new Promise((r) => setTimeout(r, 20));
    let settled = false;
    void pending.then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    respond?.({ decision: 'allow', scope: 'once', by: 'tester' });
    await expect(pending).resolves.toMatchObject({ decision: 'allow' });
  });

  it('auto-denies as expired after a positive timeout', async () => {
    const approver: Approver = { request: vi.fn(() => new Promise<ApprovalResponse>(() => undefined)) };
    const outcome = await run(10, approver);
    expect(outcome).toMatchObject({ decision: 'expired', by: 'kernel:timeout' });
  });
});
