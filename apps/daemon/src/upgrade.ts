import type { DaemonControl } from './connection.ts';

export interface BeginUpgradeResult {
  accepted: true;
  mode: 'force' | 'wait';
  restartInMs?: number;
}

export const beginUpgrade = (peer: { notify(method: string, params: unknown): void }, control: DaemonControl, raw: unknown): BeginUpgradeResult => {
  const record = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const mode = record.mode === 'wait' ? 'wait' : 'force';
  const to = typeof record.to === 'string' ? record.to : 'unknown';
  peer.notify('server.upgrading', { from: control.info.version, to, mode });
  return { accepted: true, mode, ...(mode === 'force' ? { restartInMs: 2500 } : {}) };
};
